/**
 * The /api/* routes as one Node (req, res) handler. Used by the Vercel function
 * (api/index.js) and by the local server (scripts/dev.js).
 */
import crypto from 'node:crypto';
import { config } from './config.js';
import { CAN_SEND, CAN_SKIP, CAN_REDRAFT } from './pipeline.js';

const MAX_BODY = 2 * 1024 * 1024;

function same(a, b) {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

const bearer = req => String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();

// Extensions call the API with a bearer token and no cookies, so a wildcard origin is safe.
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
};

function send(res, status, body, extra = {}) {
  if (res.writableEnded) return;
  if (status === 204 || status === 304) { res.writeHead(status, { ...CORS, ...extra }); return res.end(); }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS, ...extra });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

/** Vercel may already have parsed the body into req.body; locally we read the stream. */
async function readJson(req) {
  let pre;
  // Vercel's req.body is a getter that parses on first read and throws on bad JSON.
  try { pre = req.body; } catch { throw httpError(400, 'invalid JSON'); }
  if (pre !== undefined) {
    if (pre === null || pre === '') return {};
    if (typeof pre === 'object' && !Buffer.isBuffer(pre)) return pre;
    try { return JSON.parse(String(pre)); } catch { throw httpError(400, 'invalid JSON'); }
  }
  const chunks = []; let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw httpError(413, 'body too large');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw httpError(400, 'invalid JSON'); }
}

const httpError = (status, message) => Object.assign(new Error(message), { status });
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o?.[k] !== undefined).map(k => [k, o[k]]));

const ONLINE_MS = 90_000;

const bidSummary = b => ({
  id: b.id, slug: b.slug, account_id: b.account_id, status: b.status, detail: b.detail,
  proposal: b.proposal, amount: b.amount, days: b.days, analysis: b.analysis,
  approved_by: b.approved_by, created_at: b.created_at, updated_at: b.updated_at, finished_at: b.finished_at,
  task: { title: b.task.title, url: b.task.url, budget: b.task.budget, isHourly: b.task.isHourly,
    countryName: b.task.countryName, countryCode: b.task.countryCode, clientRating: b.task.clientRating,
    paymentVerified: b.task.paymentVerified, totalBids: b.task.totalBids },
});

/** Where the request is going. Vercel's rewrite passes the original path as ?__path=. */
function routeOf(req) {
  const url = new URL(req.url, 'http://x');
  const rewritten = url.searchParams.get('__path');
  url.searchParams.delete('__path');
  const p = rewritten != null ? `/api/${rewritten.replace(/^\/+/, '')}` : url.pathname;
  return { p: p.replace(/\/+$/, '') || '/', url };
}

export function createHandler({ db, pipeline, log = console }) {
  async function route(req, res) {
    if (req.method === 'OPTIONS') return send(res, 204);
    const { p, url } = routeOf(req);
    await db.init();

    // --- monitor: new tasks ---
    if (p === '/api/tasks' && req.method === 'POST') {
      if (!same(bearer(req), config.monitorToken)) return send(res, 401, { error: 'bad monitor token' });
      const body = await readJson(req);
      return send(res, 200, { ok: true, ...(await pipeline.intake(body.tasks ?? body)) });
    }

    // --- bidder extension ---
    if (p.startsWith('/api/bidder/')) {
      const account = await db.accountByToken(bearer(req));
      if (!account) return send(res, 401, { error: 'bad bidder token' });
      await db.touchAccount(account.id);

      if (p === '/api/bidder/hello' && req.method === 'GET') {
        return send(res, 200, { ok: true, account: { id: account.id, name: account.name, test_mode: account.test_mode, gap_sec: account.gap_sec } });
      }
      if (p === '/api/bidder/next' && req.method === 'GET') {
        // Bidders poll every few seconds, which also restarts drafting a cut-off function left behind.
        await pipeline.kickIfWaiting();
        const r = await pipeline.claim(account.id);
        if (!r.bid) return send(res, 204, null, r.waitMs ? { 'Retry-After': String(Math.ceil(r.waitMs / 1000)) } : {});
        return send(res, 200, {
          id: r.bid.id, url: r.bid.task.url, slug: r.bid.slug, title: r.bid.task.title,
          proposal: r.bid.proposal, amount: r.bid.amount, days: r.bid.days, isHourly: r.bid.task.isHourly,
          testMode: account.test_mode,
        });
      }
      if (p === '/api/bidder/result' && req.method === 'POST') {
        const r = await pipeline.report(account.id, await readJson(req));
        return send(res, r.error ? 409 : 200, r.error ? { error: r.error } : { ok: true });
      }
      return send(res, 404, { error: 'not found' });
    }

    // --- dashboard (admin) ---
    if (!same(bearer(req), config.adminToken)) return send(res, 401, { error: 'bad admin token' });

    if (p === '/api/state' && req.method === 'GET') {
      await pipeline.kickIfWaiting();
      // The dashboard sends its local midnight, so "sent today" is in your time zone.
      const dayStart = Number(url.searchParams.get('day')) || new Date().setUTCHours(0, 0, 0, 0);
      // Lists are sent only when they changed since the version the dashboard already has,
      // so a refresh is a few hundred bytes instead of every proposal again.
      const v = await db.versions();
      const live = await db.accountsLive();
      const body = JSON.stringify({
        versions: v,
        // Full accounts (with the token - only the admin can read this) only when one changed.
        accounts: url.searchParams.get('av') === v.accounts ? undefined : await db.accounts(),
        live: await Promise.all(live.map(async a => ({
          id: a.id, last_seen_at: a.last_seen_at, bidder_online: Date.now() - a.last_seen_at < ONLINE_MS,
          sent_today: await db.sentSince(a.id, dayStart),
        }))),
        bids: url.searchParams.get('bv') === v.bids ? undefined : (await db.recentBids(150)).map(bidSummary),
        counts: await db.counts(),
        claude: { configured: !!config.anthropicKey, model: config.model },
        monitor: { last_intake_at: Number(await db.getMeta('last_intake_at')) || null },
        rules: { canSend: CAN_SEND, canSkip: CAN_SKIP, canRedraft: CAN_REDRAFT },
      });
      // The dashboard refreshes every few seconds; unchanged state costs a 304, not the whole list.
      const etag = `"${crypto.createHash('sha1').update(body).digest('base64url')}"`;
      if (req.headers['if-none-match'] === etag) return send(res, 304, null, { ETag: etag, 'Cache-Control': 'private, no-cache' });
      return send(res, 200, body, { ETag: etag, 'Cache-Control': 'private, no-cache' });
    }
    if (p === '/api/accounts' && req.method === 'POST') {
      const { name } = await readJson(req);
      if (!String(name || '').trim()) return send(res, 400, { error: 'name required' });
      return send(res, 200, { account: await db.createAccount(String(name).trim()) });
    }
    let m;
    if ((m = p.match(/^\/api\/accounts\/([\w-]+)$/))) {
      if (!(await db.account(m[1]))) return send(res, 404, { error: 'no such account' });
      if (req.method === 'PATCH') return send(res, 200, { account: await db.updateAccount(m[1], await readJson(req)) });
      if (req.method === 'DELETE') { await db.deleteAccount(m[1]); return send(res, 200, { ok: true }); }
    }
    if ((m = p.match(/^\/api\/accounts\/([\w-]+)\/token$/)) && req.method === 'POST') {
      if (!(await db.account(m[1]))) return send(res, 404, { error: 'no such account' });
      return send(res, 200, { account: await db.rotateToken(m[1]) });
    }
    if ((m = p.match(/^\/api\/bids\/(\d+)\/(approve|skip|redraft)$/)) && req.method === 'POST') {
      const id = Number(m[1]);
      const body = await readJson(req);
      const r = m[2] === 'approve' ? await pipeline.approve(id, pick(body, ['proposal', 'amount', 'days']))
              : m[2] === 'skip' ? await pipeline.skip(id)
              : { bid: await pipeline.redraft(id) };
      if (r.error || !r.bid) return send(res, 409, { error: r.error || 'cannot redraft now' });
      return send(res, 200, { bid: bidSummary(await db.bid(id)) });
    }
    return send(res, 404, { error: 'not found' });
  }

  return async function handler(req, res) {
    try {
      await route(req, res);
    } catch (e) {
      if (!e.status) log.error('[http]', req.method, req.url, e.stack || e.message);
      send(res, e.status || 500, { error: e.status ? e.message : 'server error' });
    }
  };
}

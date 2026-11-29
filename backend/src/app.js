/**
 * The /api/* routes as one Node (req, res) handler. Used by the Vercel function
 * (api/index.js) and by the local server (scripts/dev.js).
 */
import crypto from 'node:crypto';
import { config } from './config.js';
import { CAN_SEND, CAN_SKIP, CAN_REDRAFT } from './pipeline.js';
import { normalizeAnalysis } from './claude.js';
import { cleanClient, isDate, STAGES } from './clients.js';
import { CREDIT_EMPTY, isCreditError } from './credit.js';
import { MAX_TEXT } from './db.js';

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

/** Refuse text that is too long, instead of cutting it off without saying so. */
function checkLength(label, text, max) {
  const n = String(text ?? '').length;
  if (n > max) throw httpError(400, `${label} is ${n.toLocaleString('en-US')} characters; the limit is ${max.toLocaleString('en-US')}`);
}
const MAX_POST = 12_000;   // as much of a description as Claude is given

/** The viewer's date, for follow-ups. */
function todayOf(url) {
  const d = url.searchParams.get('today');
  return isDate(d) ? d : new Date().toISOString().slice(0, 10);
}

const ONLINE_MS = 90_000;

const noCredit = b => b.status === 'error' && isCreditError(b.detail);
const bidSummary = b => ({
  id: b.id, slug: b.slug, account_id: b.account_id, status: b.status,
  // Also tidies up credit errors saved before this text existed.
  detail: noCredit(b) ? CREDIT_EMPTY : b.detail, no_credit: noCredit(b),
  proposal: b.proposal, amount: b.amount, days: b.days, analysis: b.analysis,
  approved_by: b.approved_by, created_at: b.created_at, updated_at: b.updated_at, finished_at: b.finished_at,
  task: { title: b.task.title, client: b.task.client, url: b.task.url, budget: b.task.budget, isHourly: b.task.isHourly,
    countryName: b.task.countryName, countryCode: b.task.countryCode, clientRating: b.task.clientRating,
    paymentVerified: b.task.paymentVerified, totalBids: b.task.totalBids, skills: b.task.skills },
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
      // Also set by the monitor's "Save & test", so the dashboard can show it is connected.
      await db.setMeta('monitor_seen_at', Date.now());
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
      const statsVersion = `${v.tasks}|${v.bids}|${dayStart}`;
      const body = JSON.stringify({
        versions: { ...v, stats: statsVersion },
        // Full accounts (with the token - only the admin can read this) only when one changed.
        accounts: url.searchParams.get('av') === v.accounts ? undefined : await db.accounts(),
        live: await Promise.all(live.map(async a => ({
          id: a.id, last_seen_at: a.last_seen_at, bidder_online: Date.now() - a.last_seen_at < ONLINE_MS,
          sent_today: await db.sentSince(a.id, dayStart),
        }))),
        bids: url.searchParams.get('bv') === v.bids ? undefined : (await db.recentBids(150)).map(bidSummary),
        tasks: url.searchParams.get('tv') === v.tasks ? undefined
          : (await db.recentTasks(100)).map(t => ({ ...t.data, received_at: t.received_at, bid_accounts: t.bid_accounts })),
        stats: url.searchParams.get('sv') === statsVersion ? undefined : await db.dailyStats(dayStart),
        counts: await db.counts(),
        clients: await db.clientCounts({ today: todayOf(url) }),
        claude: { configured: !!config.anthropicKey, model: config.model, credit_empty: await pipeline.creditEmpty() },
        failed_drafts: await pipeline.failedDrafts(),
        monitor: {
          last_intake_at: Number(await db.getMeta('last_intake_at')) || null,
          seen_at: Number(await db.getMeta('monitor_seen_at')) || null,
        },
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
      if (req.method === 'PATCH') {
        const body = await readJson(req);
        for (const [k, label] of [['profile', 'The profile'], ['samples', 'The sample proposals text'], ['prompt', 'The prompt']]) {
          checkLength(label, body[k], MAX_TEXT);
        }
        return send(res, 200, { account: await db.updateAccount(m[1], body) });
      }
      if (req.method === 'DELETE') { await db.deleteAccount(m[1]); return send(res, 200, { ok: true }); }
    }
    if ((m = p.match(/^\/api\/accounts\/([\w-]+)\/token$/)) && req.method === 'POST') {
      if (!(await db.account(m[1]))) return send(res, 404, { error: 'no such account' });
      return send(res, 200, { account: await db.rotateToken(m[1]) });
    }
    if ((m = p.match(/^\/api\/tasks\/([\w-]+)$/)) && req.method === 'GET') {
      const task = await db.task(m[1]);
      return task ? send(res, 200, { task }) : send(res, 404, { error: 'no such task' });
    }
    if ((m = p.match(/^\/api\/tasks\/([\w-]+)\/draft$/)) && req.method === 'POST') {
      const r = await pipeline.draftTask(m[1], String((await readJson(req)).account_id || ''));
      return r.error ? send(res, 409, { error: r.error }) : send(res, 200, { bid: bidSummary(await db.bid(r.id)) });
    }

    if (p === '/api/claude/check' && req.method === 'POST') {
      const r = await pipeline.resume();
      return r.error ? send(res, 409, { error: r.error }) : send(res, 200, { ok: true });
    }
    if (p === '/api/drafts/retry' && req.method === 'POST') {
      const r = await pipeline.retryFailed();
      return r.error ? send(res, 409, { error: r.error }) : send(res, 200, r);
    }

    // --- prompt: try it, then keep the result as a draft ---
    if (p === '/api/prompt/try' && req.method === 'POST') {
      const body = await readJson(req);
      const prompt = String(body.prompt ?? ''), post = String(body.post ?? '').trim();
      checkLength('The prompt', prompt, MAX_TEXT);
      checkLength("The client's post", post, MAX_POST);
      const r = await pipeline.tryPrompt({ accountId: String(body.account_id || ''), slug: String(body.slug || ''), prompt, post });
      return r.error ? send(res, 409, { error: r.error }) : send(res, 200, r);
    }
    if (p === '/api/prompt/use' && req.method === 'POST') {
      const body = await readJson(req);
      const r = await pipeline.useResult({
        accountId: String(body.account_id || ''), slug: String(body.slug || ''), result: normalizeAnalysis(body.result ?? {}),
      });
      return r.error ? send(res, 409, { error: r.error }) : send(res, 200, { bid: bidSummary(r.bid) });
    }

    // --- clients ---
    if (p === '/api/clients' && req.method === 'GET') {
      const get = k => url.searchParams.get(k) || '';
      const stage = get('stage');
      const f = { q: get('q').trim().slice(0, 200), account: get('account'), today: todayOf(url) };
      const limit = Math.min(1000, Math.max(1, Math.round(Number(get('limit')) || 100)));
      return send(res, 200, {
        rows: await db.listClients({ ...f, stage: stage === 'due' || STAGES.includes(stage) ? stage : '', limit }),
        counts: await db.clientCounts(f),
      });
    }
    if (p === '/api/clients' && req.method === 'POST') {
      const r = cleanClient(await readJson(req), { creating: true });
      return r.error ? send(res, 400, { error: r.error }) : send(res, 200, { client: await db.createClient(r.patch) });
    }
    if ((m = p.match(/^\/api\/clients\/(\d{1,9})$/))) {
      const id = Number(m[1]);
      const client = await db.client(id);
      if (!client) return send(res, 404, { error: 'no such client' });
      if (req.method === 'GET') return send(res, 200, { client });
      if (req.method === 'PATCH') {
        const r = cleanClient(await readJson(req));
        return r.error ? send(res, 400, { error: r.error }) : send(res, 200, { client: await db.updateClient(id, r.patch) });
      }
      if (req.method === 'DELETE') {
        return (await db.deleteClient(id)) ? send(res, 200, { ok: true })
          : send(res, 409, { error: 'This client comes from a sent bid, so it stays. Set its stage to Lost or Finished instead.' });
      }
    }

    if ((m = p.match(/^\/api\/bids\/(\d+)\/(approve|skip|redraft)$/)) && req.method === 'POST') {
      const id = Number(m[1]);
      const body = await readJson(req);
      const r = m[2] === 'approve' ? await pipeline.approve(id, pick(body, ['proposal', 'amount', 'days']))
              : m[2] === 'skip' ? await pipeline.skip(id)
              : await pipeline.redraft(id);
      if (r.error) return send(res, 409, { error: r.error });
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

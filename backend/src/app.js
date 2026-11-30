/**
 * The /api/* routes as one Node (req, res) handler. Used by the Vercel function
 * (api/index.js) and by the local server (scripts/dev.js).
 */
import crypto from 'node:crypto';
import { config } from './config.js';
import { cleanClient, isDate, STAGES } from './clients.js';
import { addTasks } from './tasks.js';
import { cleanSettings, handleReport, hashKey, newKey } from './watchers.js';

const MAX_BODY = 2 * 1024 * 1024;

function same(a, b) {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

const bearer = req => String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();

// The extensions call the API with a bearer token and no cookies, so a wildcard origin is safe.
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'Access-Control-Max-Age': '7200',   // fewer preflight requests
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

/** The viewer's date, for follow-ups. */
function todayOf(url) {
  const d = url.searchParams.get('today');
  return isDate(d) ? d : new Date().toISOString().slice(0, 10);
}

/** Where the request is going. Vercel's rewrite passes the original path as ?__path=. */
function routeOf(req) {
  const url = new URL(req.url, 'http://x');
  const rewritten = url.searchParams.get('__path');
  url.searchParams.delete('__path');
  const p = rewritten != null ? `/api/${rewritten.replace(/^\/+/, '')}` : url.pathname;
  return { p: p.replace(/\/+$/, '') || '/', url };
}

export function createHandler({ db, log = console }) {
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
      return send(res, 200, { ok: true, added: await addTasks(db, body.tasks ?? body) });
    }

    // --- Client Watcher: sign-ins and status in, settings out ---
    if (p === '/api/watcher' && req.method === 'POST') {
      const watcher = bearer(req) && await db.watcherByKey(hashKey(bearer(req)));
      const answer = watcher && await handleReport(db, watcher, await readJson(req));
      return answer ? send(res, 200, answer) : send(res, 401, { error: 'bad watcher key' });
    }

    // --- dashboard (admin) ---
    if (!same(bearer(req), config.adminToken)) return send(res, 401, { error: 'bad admin token' });

    if (p === '/api/state' && req.method === 'GET') {
      // The dashboard sends its local midnight, so "today" is in your time zone.
      const dayStart = Number(url.searchParams.get('day')) || new Date().setUTCHours(0, 0, 0, 0);
      // Lists are sent only when they changed since the version the dashboard already has,
      // so a refresh is a few hundred bytes instead of every task again.
      const v = await db.versions();
      const statsVersion = `${v.tasks}|${v.clients}|${dayStart}`;
      const body = JSON.stringify({
        versions: { ...v, stats: statsVersion },
        accounts: url.searchParams.get('av') === v.accounts ? undefined : await db.accounts(),
        tasks: url.searchParams.get('tv') === v.tasks ? undefined
          : (await db.recentTasks(100)).map(t => ({ ...t.data, received_at: t.received_at })),
        signins: url.searchParams.get('gv') === v.signins ? undefined : await db.recentSignins(100),
        watchers: await db.watchers(),
        stats: url.searchParams.get('sv') === statsVersion ? undefined : await db.dailyStats(dayStart),
        clients: await db.clientCounts({ today: todayOf(url) }),
        monitor: {
          last_intake_at: Number(await db.getMeta('last_intake_at')) || null,
          seen_at: Number(await db.getMeta('monitor_seen_at')) || null,
        },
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
        const name = String((await readJson(req)).name || '').trim();
        if (!name) return send(res, 400, { error: 'name required' });
        return send(res, 200, { account: await db.renameAccount(m[1], name) });
      }
      if (req.method === 'DELETE') { await db.deleteAccount(m[1]); return send(res, 200, { ok: true }); }
    }
    if ((m = p.match(/^\/api\/accounts\/([\w-]+)\/watcher(\/check)?$/))) {
      const id = m[1];
      if (!(await db.account(id))) return send(res, 404, { error: 'no such account' });
      if (m[2]) {
        if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
        const watcher = await db.requestCheck(id);
        return watcher ? send(res, 200, { watcher }) : send(res, 409, { error: 'Client Watcher is not connected yet' });
      }
      if (req.method === 'POST') {
        const key = newKey();   // shown once; only its hash is kept
        return send(res, 200, { key, watcher: await db.connectWatcher(id, hashKey(key)) });
      }
      if (req.method === 'PATCH') {
        const patch = cleanSettings(await readJson(req));
        if (!Object.keys(patch).length) return send(res, 400, { error: 'nothing valid to change' });
        const watcher = await db.changeWatcher(id, patch);
        return watcher ? send(res, 200, { watcher }) : send(res, 409, { error: 'Client Watcher is not connected yet' });
      }
      if (req.method === 'DELETE') { await db.deleteWatcher(id); return send(res, 200, { ok: true }); }
    }
    if ((m = p.match(/^\/api\/tasks\/([\w-]+)$/)) && req.method === 'GET') {
      const task = await db.task(m[1]);
      return task ? send(res, 200, { task }) : send(res, 404, { error: 'no such task' });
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
      if (req.method === 'DELETE') { await db.deleteClient(id); return send(res, 200, { ok: true }); }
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

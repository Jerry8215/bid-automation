import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.ADMIN_TOKEN = 'admin-token-0123456789';
process.env.MONITOR_TOKEN = 'monitor-token-0123456789';
process.env.DATABASE_URL = '';

const { localAdapter } = await import('../src/sql-local.js');
const { createDb } = await import('../src/db.js');
const { addTasks, normalizeTask } = await import('../src/tasks.js');
const { createHandler } = await import('../src/app.js');
const { cleanClient, isDate } = await import('../src/clients.js');

const { cleanEvents, cleanSettings, cleanStatus } = await import('../src/watchers.js');

const ADMIN = process.env.ADMIN_TOKEN, MONITOR = process.env.MONITOR_TOKEN;
const DAY = 86_400_000;

const JOB = (slug, extra = {}) => ({
  slug, title: `Task ${slug}`, description: 'Need a WordPress site', budget: 'USD 250 - 500',
  skills: ['WordPress'], client: 'Ana', countryCode: 'AR', countryName: 'Argentina',
  clientRating: 4.5, paymentVerified: true, totalBids: '3', ...extra,
});

/** Fresh in-memory Postgres per test. */
async function setup() {
  const sql = await localAdapter();
  const db = createDb(sql);
  await db.init();
  return { sql, db };
}

/** Run fn with call(path, token, method, body) against a real HTTP server. */
async function withServer(db, fn) {
  const server = http.createServer(createHandler({ db, log: { error() {} } }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const call = (path, token, method = 'GET', body, headers = {}) =>
    fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers },
      body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body),
    });
  try { await fn(call); } finally { server.close(); }
}

test('tasks: bad slugs are refused, fields cleaned, duplicates ignored', async () => {
  assert.equal(normalizeTask({ slug: '../etc' }), null);
  const t = normalizeTask(JOB('build-a-site'));
  assert.equal(t.url, 'https://www.workana.com/job/build-a-site');
  assert.equal(t.countryCode, 'ar');
  assert.equal(t.totalBids, 3);

  const { db } = await setup();
  assert.equal(await addTasks(db, [JOB('one-task'), JOB('two-task'), { slug: '!' }]), 2);
  assert.ok(Number(await db.getMeta('last_intake_at')) > 0);
  assert.equal(await addTasks(db, [JOB('one-task')]), 0);
  assert.equal(await addTasks(db, 'not a list'), 0);
  assert.equal((await db.task('one-task')).description, 'Need a WordPress site');
  assert.equal((await db.recentTasks())[0].data.description, undefined, 'the list leaves the description out');
});

test('daily stats count new tasks and new clients', async () => {
  const { sql, db } = await setup();
  const midnight = new Date().setHours(0, 0, 0, 0);
  await addTasks(db, [JOB('today-one'), JOB('today-two'), JOB('old-one')]);
  await sql.query('UPDATE tasks SET received_at = $1 WHERE slug = $2', [midnight + 5, 'today-one']);
  await sql.query('UPDATE tasks SET received_at = $1 WHERE slug = $2', [midnight + 6, 'today-two']);
  await sql.query('UPDATE tasks SET received_at = $1 WHERE slug = $2', [midnight - 2 * DAY + 5, 'old-one']);
  await db.createClient({ name: 'Ana', contacted_at: midnight + 1 });
  const stats = await db.dailyStats(midnight);
  assert.equal(stats.length, 14);
  assert.deepEqual(stats[13], { day: midnight, tasks: 2, clients: 1 });
  assert.equal(stats[11].tasks, 1);
});

test('clients: search, stages, follow-ups, edit and delete', async () => {
  const { db } = await setup();
  const today = '2026-11-29';
  const a = await db.createAccount('Me');
  const v = (await db.versions()).clients;
  const ana = await db.createClient({ name: 'Ana', account_id: a.id });
  assert.notEqual((await db.versions()).clients, v);
  const neil = await db.createClient({ name: "O'Neil 100%", notes: 'Logo work', follow_up: '2026-11-28', contacted_at: 1000 });
  const later = await db.createClient({ name: 'Later', follow_up: '2026-11-30' });
  const ids = async f => (await db.listClients({ today, ...f })).map(c => c.id);
  assert.deepEqual(await ids({ stage: 'due' }), [neil.id]);
  assert.deepEqual(await ids({ q: 'LOGO' }), [neil.id], 'search covers notes');
  assert.deepEqual(await ids({ q: "o'neil 100%" }), [neil.id]);
  assert.deepEqual(await ids({ q: '%' }), [neil.id], '% is searched as plain text');
  assert.deepEqual(await ids({ account: a.id }), [ana.id]);
  assert.equal((await ids({ limit: 1 })).length, 1);
  assert.equal((await ids({})).at(-1), neil.id, 'newest contact first');

  await db.updateClient(neil.id, { stage: 'lost', title: 'New title' });
  assert.equal((await db.client(neil.id)).title, 'New title');
  assert.equal((await db.client(neil.id)).notes, 'Logo work', 'other fields stay');
  assert.deepEqual(await db.clientCounts({ today }), { all: 3, due: 0, contacted: 2, lost: 1 });
  await db.deleteClient(later.id);
  assert.equal(await db.client(later.id), null);
  await db.deleteAccount(a.id);
  assert.equal((await db.client(ana.id)).name, 'Ana', 'deleting an account keeps its clients');
});

test('client input is checked', () => {
  assert.equal(isDate('2026-02-30'), false);
  assert.equal(isDate('2028-02-29'), true);
  assert.ok(cleanClient({}, { creating: true }).error);
  for (const bad of [{ url: 'javascript:alert(1)' }, { url: 'nope' }, { stage: 'x' }, { price: -1 }, { days: 0 },
    { follow_up: 'soon' }, { contacted_at: 'x' }, { notes: 'x'.repeat(10_001) }]) {
    assert.ok(cleanClient(bad).error, JSON.stringify(bad).slice(0, 60));
  }
  assert.deepEqual(
    cleanClient({ name: ' Ana ', price: '', days: '3', follow_up: null, id: 9, proposal: 'x', url: 'https://x.com/a' }).patch,
    { name: 'Ana', url: 'https://x.com/a', price: null, days: 3, follow_up: '' });
});

test('HTTP: tokens, Vercel rewrite path, monitor check, small refreshes and ETag', async () => {
  const { db } = await setup();
  await withServer(db, async call => {
    assert.equal((await call('/api/tasks', 'wrong', 'POST', [])).status, 401);
    assert.equal((await call('/api/tasks', MONITOR, 'POST', '{bad')).status, 400);
    for (const p of ['/api/state', '/api/clients', '/api/tasks/web-task']) {
      for (const t of ['', 'nope', MONITOR]) assert.equal((await call(p, t)).status, 401, p);
    }
    assert.deepEqual(await (await call('/api/tasks', MONITOR, 'POST', { tasks: [] })).json(), { ok: true, added: 0 });
    let s = await (await call('/api/state', ADMIN)).json();
    assert.ok(s.monitor.seen_at > 0, 'an empty test request marks the monitor as connected');
    assert.equal(s.monitor.last_intake_at, null);

    assert.deepEqual(await (await call('/api/tasks', MONITOR, 'POST', { tasks: [JOB('web-task')] })).json(), { ok: true, added: 1 });
    // The way Vercel's rewrite delivers it: /api?__path=state
    const res = await call('/api?__path=state', ADMIN);
    s = await res.json();
    assert.equal(s.tasks[0].slug, 'web-task');
    assert.equal((await call('/api/state', ADMIN, 'GET', undefined, { 'If-None-Match': res.headers.get('etag') })).status, 304);
    const q = new URLSearchParams({ av: s.versions.accounts, tv: s.versions.tasks, sv: s.versions.stats });
    // The stats version includes the day, so ask with the same one.
    const light = await (await call(`/api/state?${q}`, ADMIN)).json();
    assert.deepEqual([light.accounts, light.tasks, light.stats], [undefined, undefined, undefined]);

    assert.equal((await (await call('/api?__path=tasks/web-task', ADMIN)).json()).task.description, 'Need a WordPress site');
    assert.equal((await call('/api/tasks/missing', ADMIN)).status, 404);
  });
});

test('HTTP: accounts and clients', async () => {
  const { db } = await setup();
  await withServer(db, async call => {
    assert.equal((await call('/api/accounts', ADMIN, 'POST', { name: ' ' })).status, 400);
    const { account } = await (await call('/api/accounts', ADMIN, 'POST', { name: 'Me' })).json();
    assert.deepEqual(Object.keys(account).sort(), ['created_at', 'id', 'name', 'updated_at']);
    assert.equal((await call('/api/accounts/me', ADMIN, 'PATCH', { name: '' })).status, 400);
    assert.equal((await (await call('/api/accounts/me', ADMIN, 'PATCH', { name: 'Main' })).json()).account.name, 'Main');

    assert.equal((await call('/api/clients', ADMIN, 'POST', { name: 'Ana', url: 'javascript:alert(1)' })).status, 400);
    const { client } = await (await call('/api/clients', ADMIN, 'POST', { name: 'Ana', account_id: 'me' })).json();
    assert.equal((await (await call(`/api/clients/${client.id}`, ADMIN, 'PATCH', { stage: 'won' })).json()).client.stage, 'won');
    assert.equal((await (await call('/api/clients?stage=won', ADMIN)).json()).rows.length, 1);
    assert.equal((await call(`/api/clients/${client.id}`, MONITOR, 'DELETE')).status, 401);
    assert.equal((await call(`/api/clients/${client.id}`, ADMIN, 'DELETE')).status, 200);
    assert.equal((await call(`/api/clients/${client.id}`, ADMIN)).status, 404);
    assert.equal((await call('/api/accounts/me', ADMIN, 'DELETE')).status, 200);
  });
});

test('watcher input is checked', () => {
  assert.deepEqual(
    cleanSettings({ refreshSeconds: 1, jitterPercent: '99', inboxMaxPages: 2.6, dismissMinutes: '', enabled: 'no', browserAlerts: false,
      quietStart: '25:00', quietEnd: '07:30', alerted: {}, dashboard: 'x' }),
    { refreshSeconds: 30, jitterPercent: 50, inboxMaxPages: 3, browserAlerts: false, quietEnd: '07:30' });
  const E = { id: 'signin-1', name: 'Ana' };
  const [far, js, other, ok] = cleanEvents([{ ...E, at: Date.now() * 2 }, { ...E, url: 'javascript:alert(1)' },
    { ...E, url: 'https://www.workana.com.evil.example/x' }, { ...E, url: 'https://www.workana.com/inbox/a' }]);
  assert.ok(far.at <= Date.now());
  assert.deepEqual([js.url, other.url, ok.url], ['', '', 'https://www.workana.com/inbox/a']);
  assert.deepEqual(cleanEvents([{ id: 'x' }, { name: 'x' }, null, { id: '<b>', name: 'x' }]), []);
  assert.deepEqual(cleanEvents('no'), []);
  assert.equal(cleanStatus({ state: 'hacked' }), null);
  assert.deepEqual(cleanStatus({ state: 'on', total: -4, online: ['Ana', '', 3], checkedAt: 'x' }, '4.1.0'),
    { state: 'on', total: 0, online: ['Ana', '3'], checkedAt: 0, version: '4.1.0' });
});

test('HTTP: Client Watcher keys, settings, sign-ins and Check now', async () => {
  const { sql, db } = await setup();
  await db.createAccount('Me'); await db.createAccount('Partner');
  const local = { enabled: true, refreshSeconds: 240, quietStart: '01:00' };
  await withServer(db, async call => {
    const json = async (...a) => (await call(...a)).json();
    for (const t of ['', 'nope', ADMIN, MONITOR]) assert.equal((await call('/api/watcher', t, 'POST', {})).status, 401);
    for (const [method, p] of [['POST', 'me/watcher'], ['PATCH', 'me/watcher'], ['DELETE', 'me/watcher'], ['POST', 'me/watcher/check']]) {
      assert.equal((await call(`/api/accounts/${p}`, MONITOR, method, {})).status, 401);
    }
    assert.equal((await call('/api/accounts/none/watcher', ADMIN, 'POST')).status, 404);

    const { key } = await json('/api/accounts/me/watcher', ADMIN, 'POST');
    const { key: partner } = await json('/api/accounts/partner/watcher', ADMIN, 'POST');
    assert.ok(!JSON.stringify(await sql.query('SELECT * FROM watchers')).includes(key), 'only a hash is stored');
    assert.equal((await call('/api/accounts/me/watcher', ADMIN, 'PATCH', { enabled: false })).status, 409);
    assert.equal((await call('/api/accounts/me/watcher/check', ADMIN, 'POST')).status, 409);
    for (const p of ['/api/state', '/api/clients']) assert.equal((await call(p, key)).status, 401, 'a watcher key opens nothing else');
    assert.equal((await call('/api/watcher', key, 'POST', '{bad')).status, 400);

    // The first report keeps the browser's own settings; later ones do not overwrite the dashboard's.
    let r = await json('/api?__path=watcher', key, 'POST', { settings: local });
    assert.deepEqual(r, { account: 'Me', settings: local, check_at: 0 });
    assert.equal((await call('/api/accounts/me/watcher', ADMIN, 'PATCH', { nope: 1 })).status, 400);
    const { watcher } = await json('/api/accounts/me/watcher', ADMIN, 'PATCH', { refreshSeconds: 600, enabled: false });
    assert.equal(watcher.settings.refreshSeconds, 600);
    r = await json('/api/watcher', key, 'POST', { settings: local, edits: { quietStart: '02:00' } });
    assert.deepEqual(r.settings, { enabled: false, refreshSeconds: 600, quietStart: '02:00' });

    // Sign-ins: sent twice, stored once; the same id from another account is a different sign-in.
    const c = await db.createClient({ name: 'ana', title: 'Shop' });
    await db.createClient({ name: 'Ana', title: 'A different job', account_id: 'me' });
    const events = [{ id: 'signin-1', name: 'Ana', project: 'Shop', url: 'https://www.workana.com/inbox/shop', at: Date.now() }];
    for (const k of [key, key, partner]) await json('/api/watcher', k, 'POST', { events, status: { state: 'on', total: 45, online: ['Ana'] } });
    await json('/api/watcher', partner, 'POST', { events: [{ id: 'signin-2', name: 'Ana', project: 'Unknown job' }] });
    let s = await json('/api/state', ADMIN);
    assert.deepEqual(s.signins.map(e => [e.account_id, e.id, e.client_id]).sort(),
      [['me', 'signin-1', c.id], ['partner', 'signin-1', c.id], ['partner', 'signin-2', null]]);
    assert.deepEqual(s.watchers.map(w => [w.account_id, w.status.online]), [['me', ['Ana']], ['partner', ['Ana']]]);
    assert.ok(!JSON.stringify(s).includes('key_hash'));
    const again = async () => json(`/api/state?${new URLSearchParams({ gv: s.versions.signins })}`, ADMIN);
    assert.equal((await again()).signins, undefined, 'unchanged sign-ins are not sent again');
    await db.deleteClient(c.id);
    assert.ok((await again()).signins, 'a client change refreshes the links');

    assert.equal((await call('/api/accounts/me/watcher/check', ADMIN, 'POST')).status, 200);
    assert.ok((await json('/api/watcher', key, 'POST', {})).check_at > 0);
    assert.equal((await json('/api/watcher', partner, 'POST', {})).check_at, 0, 'only that account');
    await sql.query('UPDATE watchers SET check_at = check_at - 700000');
    assert.equal((await json('/api/watcher', key, 'POST', {})).check_at, 0, 'an old request is dropped');

    // A new code stops the old one and keeps the settings. Removing stops it too.
    const next = await json('/api/accounts/me/watcher', ADMIN, 'POST');
    assert.deepEqual([next.watcher.seen_at, next.watcher.settings.refreshSeconds], [0, 600]);
    assert.equal((await call('/api/watcher', key, 'POST', {})).status, 401);
    assert.equal((await call('/api/accounts/me/watcher', ADMIN, 'DELETE')).status, 200);
    assert.equal((await call('/api/watcher', next.key, 'POST', {})).status, 401);
    await call('/api/accounts/partner', ADMIN, 'DELETE');
    assert.equal((await call('/api/watcher', partner, 'POST', {})).status, 401, 'deleting the account ends its connection');
    assert.equal((await db.recentSignins()).length, 3, 'the history stays');
  });
});

test('a database from when this project sent bids: data is kept, and nothing can be sent', async () => {
  const sql = await localAdapter();
  await sql.exec(`
    CREATE TABLE accounts (id TEXT PRIMARY KEY, name TEXT NOT NULL, token TEXT NOT NULL UNIQUE, prompt TEXT NOT NULL DEFAULT '',
      created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL DEFAULT 0);
    CREATE TABLE tasks (slug TEXT PRIMARY KEY, data JSONB NOT NULL, received_at BIGINT NOT NULL);
    CREATE TABLE bids (id SERIAL PRIMARY KEY, slug TEXT NOT NULL REFERENCES tasks (slug), account_id TEXT NOT NULL,
      status TEXT NOT NULL, proposal TEXT);
    CREATE TABLE clients (id SERIAL PRIMARY KEY, bid_id INTEGER UNIQUE, account_id TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '',
      stage TEXT NOT NULL DEFAULT 'contacted', price DOUBLE PRECISION, days INTEGER, is_hourly BOOLEAN NOT NULL DEFAULT FALSE,
      follow_up TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '', contacted_at BIGINT NOT NULL, updated_at BIGINT NOT NULL);
    INSERT INTO accounts (id, name, token, created_at) VALUES ('me', 'Me', 'old-bidder-token', 1);
    INSERT INTO tasks VALUES ('a-task', '{"slug":"a-task","title":"A task"}', 1);
    INSERT INTO bids (slug, account_id, status, proposal) VALUES ('a-task', 'me', 'sent', 'Hola Ana'), ('a-task', 'me', 'approved', 'Waiting');
    INSERT INTO clients (bid_id, name, notes, contacted_at, updated_at) VALUES (1, 'Ana', 'Keep me', 1, 1), (NULL, 'Bea', '', 1, 1);
  `);
  const db = createDb(sql);
  await db.init();
  await createDb(sql).init();   // every new function instance runs it again

  assert.deepEqual((await sql.query('SELECT name, notes, proposal FROM clients ORDER BY id')),
    [{ name: 'Ana', notes: 'Keep me', proposal: 'Hola Ana' }, { name: 'Bea', notes: '', proposal: '' }]);
  assert.equal((await sql.query('SELECT * FROM bids')).length, 2, 'old records stay');
  assert.equal((await db.createAccount('Second')).id, 'second', 'a new account needs no bidder token');

  await withServer(db, async call => {
    const text = await (await call('/api/state', ADMIN)).text();
    assert.ok(!text.includes('old-bidder-token'), 'old bidder tokens never leave the database');
    assert.ok(!('bids' in JSON.parse(text)));
    const old = [['GET', 'bidder/hello'], ['GET', 'bidder/next'], ['POST', 'bidder/result'], ['POST', 'bids/2/approve'],
      ['POST', 'bids/2/redraft'], ['POST', 'bids/2/skip'], ['POST', 'tasks/a-task/draft'], ['POST', 'prompt/try'], ['POST', 'prompt/use'],
      ['POST', 'ai'], ['POST', 'ai/check'], ['POST', 'claude/check'], ['POST', 'drafts/retry'], ['POST', 'accounts/me/token']];
    for (const [method, p] of old) {
      const body = method === 'POST' ? {} : undefined;
      assert.equal((await call(`/api/${p}`, 'old-bidder-token', method, body)).status, 401, p);
      assert.equal((await call(`/api/${p}`, ADMIN, method, body)).status, 404, p);
      assert.equal((await call(`/api?__path=${p}`, ADMIN, method, body)).status, 404, p);
    }
    assert.equal((await sql.query('SELECT status FROM bids WHERE id = 2'))[0].status, 'approved', 'untouched');

    // A client that came from a sent bid can now be edited and deleted like any other, and stays deleted.
    assert.equal((await call('/api/clients/1', ADMIN, 'DELETE')).status, 200);
    await createDb(sql).init();
    assert.equal(await db.client(1), null);
  });
});

test('database TLS: Neon checked, other hosts encrypted, local plain', async () => {
  const { tlsFor } = await import('../src/sql.js');
  assert.deepEqual(tlsFor('postgresql://u:p@ep-x.us-east-1.aws.neon.tech/db?sslmode=require', '').ssl, { rejectUnauthorized: true });
  const supa = tlsFor('postgresql://u:p@aws-0-us-east-1.pooler.supabase.com:6543/postgres?sslmode=require&supa=base-pooler.x', '');
  assert.deepEqual(supa.ssl, { rejectUnauthorized: false });
  assert.ok(!supa.connectionString.includes('sslmode'));
  assert.equal(tlsFor('postgres://p@127.0.0.1/x?sslmode=disable', '').ssl, false);
  assert.equal(tlsFor('postgres://p@db.example.com/x', 'PEM').ssl.rejectUnauthorized, true);
});

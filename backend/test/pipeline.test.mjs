import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

process.env.ADMIN_TOKEN = 'admin-token-0123456789';
process.env.MONITOR_TOKEN = 'monitor-token-0123456789';
process.env.DATABASE_URL = '';

const { localAdapter } = await import('../src/sql-local.js');
const { createDb, DRAFT_STALE_MS } = await import('../src/db.js');
const { createPipeline, normalizeTask } = await import('../src/pipeline.js');
const { createHandler } = await import('../src/app.js');
const { normalizeAnalysis } = await import('../src/claude.js');

const cfg = { draftConcurrency: 2, sendTimeoutMs: 300_000, maxTaskAgeHours: 24 };
const quiet = { info() {}, warn() {}, error() {} };

const JOB = (slug, extra = {}) => ({
  slug, title: `Task ${slug}`, description: 'Need a WordPress site', budget: 'USD 250 - 500',
  skills: ['WordPress'], client: 'Ana', countryCode: 'AR', countryName: 'Argentina',
  clientRating: 4.5, paymentVerified: true, totalBids: '3', ...extra,
});

/** Fresh in-memory Postgres per test. `deferred` collects background drafting so tests can await it. */
async function setup({ verdict = 'bid', analyze } = {}) {
  const sql = await localAdapter();
  const db = createDb(sql);
  await db.init();
  const deferred = [];
  const calls = [];
  analyze ??= async task => {
    calls.push(task);
    return normalizeAnalysis({
      verdict, fit_score: 82, client_risk: 'low', reasons: ['fits'], language: 'es',
      proposal: verdict === 'skip' ? '' : 'Hola Ana, ...', amount: 300, delivery_days: 7,
    });
  };
  const pipeline = createPipeline({ db, analyze, config: cfg, log: quiet, defer: p => deferred.push(p) });
  const settle = async () => { while (deferred.length) await deferred.shift(); };
  const acc = async (patch = {}) => db.updateAccount((await db.createAccount('Me')).id, patch);
  return { sql, db, pipeline, settle, calls, acc };
}

test('normalizeTask rejects bad slugs and cleans fields', () => {
  assert.equal(normalizeTask({ slug: '../etc' }), null);
  const t = normalizeTask(JOB('build-a-site'));
  assert.equal(t.url, 'https://www.workana.com/job/build-a-site');
  assert.equal(t.countryCode, 'ar');
  assert.equal(t.totalBids, 3);
});

test('bid mode off: task is stored, nothing drafted', async () => {
  const { db, pipeline } = await setup();
  await db.createAccount('Me');
  assert.deepEqual(await pipeline.intake([JOB('task-one')]), { added: 1, queued: 0 });
  assert.equal((await db.recentBids()).length, 0);
  assert.equal((await pipeline.intake([JOB('task-one')])).added, 0, 'duplicate ignored');
  assert.equal((await db.task('task-one')).description, 'Need a WordPress site');
});

test('bid mode on: drafted, approved, claimed one at a time with a gap', async () => {
  const { sql, db, pipeline, settle, acc } = await setup();
  const a = await acc({ bid_mode: true, gap_sec: 60 });
  assert.deepEqual(await pipeline.intake([JOB('task-a'), JOB('task-b')]), { added: 2, queued: 2 });
  await settle();

  const bids = await db.recentBids();
  assert.equal(bids.length, 2);
  assert.ok(bids.every(b => b.status === 'review' && b.proposal && b.amount === 300 && b.days === 7));
  assert.equal(bids[0].task.description, undefined, 'list leaves out the long description');

  const [b2, b1] = bids;
  assert.ok((await pipeline.approve(b1.id)).bid);
  assert.ok((await pipeline.approve(b2.id)).bid);
  assert.match((await pipeline.approve(b1.id)).error, /Already approved/);

  const first = await pipeline.claim(a.id);
  assert.equal(first.bid.id, b1.id, 'oldest approval first');
  assert.equal(first.bid.status, 'sending');
  assert.equal((await pipeline.claim(a.id)).bid, null, 'one in the browser at a time');

  assert.ok((await pipeline.report(a.id, { id: b1.id, status: 'sent', detail: 'ok' })).bid);
  const gated = await pipeline.claim(a.id);
  assert.equal(gated.bid, null, 'gap not over yet');
  assert.ok(gated.waitMs > 55_000 && gated.waitMs <= 60_000);

  await sql.query('UPDATE accounts SET last_claim_at = $1 WHERE id = $2', [Date.now() - 61_000, a.id]);
  assert.equal((await pipeline.claim(a.id)).bid.id, b2.id, 'next one after the gap');
  assert.equal(await db.sentSince(a.id, 0), 1);
});

test('two polls at the same moment never claim two bids', async () => {
  const { db, pipeline, settle, acc } = await setup();
  const a = await acc({ bid_mode: true });
  await pipeline.intake([JOB('race-a'), JOB('race-b')]);
  await settle();
  for (const b of await db.recentBids()) await pipeline.approve(b.id);
  const results = await Promise.all([pipeline.claim(a.id), pipeline.claim(a.id), pipeline.claim(a.id)]);
  assert.equal(results.filter(r => r.bid).length, 1);
});

test('Claude skip is recorded as skipped', async () => {
  const { db, pipeline, settle, acc } = await setup({ verdict: 'skip' });
  await acc({ bid_mode: true });
  await pipeline.intake([JOB('spammy-task')]);
  await settle();
  const [b] = await db.recentBids();
  assert.equal(b.status, 'skipped');
  assert.equal(b.analysis.verdict, 'skip');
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

test('high client risk forces skip', () => {
  assert.equal(normalizeAnalysis({ verdict: 'bid', client_risk: 'high' }).verdict, 'skip');
});

test('empty proposal or zero amount cannot be sent', async () => {
  const { db, pipeline, settle, acc } = await setup();
  await acc({ bid_mode: true });
  await pipeline.intake([JOB('task-y')]);
  await settle();
  const { id } = (await db.recentBids())[0];
  assert.match((await pipeline.approve(id, { proposal: '  ' })).error, /empty/);
  assert.match((await pipeline.approve(id, { amount: 0 })).error, /above 0/);
  const ok = await pipeline.approve(id, { proposal: 'Edited', amount: 420, days: 5 });
  assert.equal(ok.bid.proposal, 'Edited');
  assert.equal(ok.bid.amount, 420);
});

test('a bid the browser never reports on times out', async () => {
  const { sql, db, pipeline, settle, acc } = await setup();
  const a = await acc({ bid_mode: true });
  await pipeline.intake([JOB('task-z')]);
  await settle();
  const { id } = (await db.recentBids())[0];
  await pipeline.approve(id);
  await pipeline.claim(a.id);
  await sql.query('UPDATE bids SET claimed_at = $1 WHERE id = $2', [Date.now() - 400_000, id]);
  const r = await pipeline.claim(a.id);
  assert.deepEqual(r.timedOut, [id]);
  assert.equal((await db.bid(id)).status, 'failed');
});

test('Claude errors are recorded; Redraft queues it again', async () => {
  let fail = true;
  const { db, pipeline, settle, acc } = await setup({
    analyze: async () => {
      if (fail) throw new Error('overloaded');
      return normalizeAnalysis({ verdict: 'maybe', client_risk: 'medium', proposal: 'Hi', amount: 50, delivery_days: 2 });
    },
  });
  await acc({ bid_mode: true });
  await pipeline.intake([JOB('flaky-task')]);
  await settle();
  const [b] = await db.recentBids();
  assert.equal(b.status, 'error');
  assert.match(b.detail, /overloaded/);
  fail = false;
  assert.equal((await pipeline.redraft(b.id)).status, 'queued');
  await settle();
  assert.equal((await db.bid(b.id)).status, 'review');
});

test('a draft cut off by a function timeout is picked up again, then given up', async () => {
  const { sql, db, pipeline, settle, acc } = await setup();
  await acc({ bid_mode: true });
  await pipeline.intake([JOB('cut-off')]);
  // Simulate the function dying mid-draft: claimed but never finished.
  await settle();
  const [b] = await db.recentBids();
  await sql.query(`UPDATE bids SET status = 'drafting', draft_started_at = $1, draft_tries = 1 WHERE id = $2`, [Date.now() - DRAFT_STALE_MS - 1000, b.id]);
  assert.equal(await db.draftsWaiting(), true);
  await pipeline.kickIfWaiting();
  await settle();
  assert.equal((await db.bid(b.id)).status, 'review', 'retried');

  await sql.query(`UPDATE bids SET status = 'drafting', draft_started_at = $1, draft_tries = 3 WHERE id = $2`, [Date.now() - DRAFT_STALE_MS - 1000, b.id]);
  assert.equal(await db.claimDraft(), null);
  assert.equal((await db.bid(b.id)).status, 'error', 'gives up after 3 tries');
});

test('HTTP: tokens, Vercel rewrite path, poll, result, ETag', async () => {
  const { db, pipeline, settle, acc } = await setup();
  const a = await acc({ bid_mode: true, test_mode: false });
  const server = http.createServer(createHandler({ db, pipeline, log: { error: (...a) => { if (process.env.DEBUG_HTTP) console.error(...a); } } }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, token, opts = {}) => fetch(base + path, {
    ...opts, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...opts.headers },
  });

  try {
    assert.equal((await call('/api/tasks', 'wrong', { method: 'POST', body: '[]' })).status, 401);
    const r = await call('/api/tasks', process.env.MONITOR_TOKEN, { method: 'POST', body: JSON.stringify({ tasks: [JOB('http-task')] }) });
    assert.deepEqual(await r.json(), { ok: true, added: 1, queued: 1 });
    await settle();

    assert.equal((await call('/api/state', 'nope')).status, 401);
    // The way Vercel's rewrite delivers it: /api?__path=state
    const s = await call('/api?__path=state', process.env.ADMIN_TOKEN);
    const state = await s.json();
    assert.equal(state.bids[0].status, 'review');
    assert.equal(state.counts.review, 1);
    const again = await call('/api/state', process.env.ADMIN_TOKEN, { headers: { 'If-None-Match': s.headers.get('etag') } });
    assert.equal(again.status, 304, 'unchanged state is not sent again');

    // A refresh that already has the current lists gets only the small live part.
    assert.equal(state.accounts[0].token, a.token);
    const light = await (await call(`/api/state?bv=${state.versions.bids}&av=${state.versions.accounts}`, process.env.ADMIN_TOKEN)).json();
    assert.equal(light.bids, undefined);
    assert.equal(light.accounts, undefined);
    assert.equal(light.live[0].id, a.id);
    assert.equal(light.counts.review, 1);

    assert.equal((await call('/api/bidder/next', a.token)).status, 204, 'nothing approved yet');
    const ok = await call(`/api/bids/${state.bids[0].id}/approve`, process.env.ADMIN_TOKEN, { method: 'POST', body: '{}' });
    assert.equal(ok.status, 200);
    const job = await (await call('/api?__path=bidder/next', a.token)).json();
    assert.equal(job.url, 'https://www.workana.com/job/http-task');
    assert.equal(job.testMode, false);

    const res = await call('/api/bidder/result', a.token, { method: 'POST', body: JSON.stringify({ id: job.id, status: 'sent', detail: 'done', fields: [{ name: 'BidContent' }] }) });
    assert.equal(res.status, 200);
    assert.equal((await db.bid(job.id)).status, 'sent');
    assert.deepEqual((await db.account(a.id)).last_fields, [{ name: 'BidContent' }]);

    const next = await call('/api/bidder/next', a.token);
    assert.equal(next.status, 204);
    assert.ok(Number(next.headers.get('retry-after')) > 50, 'tells the bidder how long the gap is');

    assert.equal((await call('/api/accounts/me', process.env.ADMIN_TOKEN, { method: 'PATCH', body: '{"bid_mode":false}' })).status, 200);
    assert.equal((await db.account(a.id)).bid_mode, false);
    assert.equal((await call('/api/nope', process.env.ADMIN_TOKEN)).status, 404);
    assert.equal((await call('/api/tasks', process.env.MONITOR_TOKEN, { method: 'POST', body: '{bad' })).status, 400);
  } finally {
    server.close();
  }
});

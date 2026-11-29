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
const { normalizeAnalysis, accountBlock, taskBlock } = await import('../src/claude.js');
const { cleanClient, isDate } = await import('../src/clients.js');

const cfg = { draftConcurrency: 2, sendTimeoutMs: 300_000, maxTaskAgeHours: 24 };
const quiet = { info() {}, warn() {}, error() {} };

const JOB = (slug, extra = {}) => ({
  slug, title: `Task ${slug}`, description: 'Need a WordPress site', budget: 'USD 250 - 500',
  skills: ['WordPress'], client: 'Ana', countryCode: 'AR', countryName: 'Argentina',
  clientRating: 4.5, paymentVerified: true, totalBids: '3', ...extra,
});

/** Fresh in-memory Postgres per test. `deferred` collects background drafting so tests can await it. */
async function setup({ verdict = 'bid', analyze, ping } = {}) {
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
  const pipeline = createPipeline({ db, analyze, ping, config: cfg, log: quiet, defer: p => deferred.push(p) });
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
  assert.equal((await pipeline.redraft(b.id)).bid.status, 'queued');
  await settle();
  assert.equal((await db.bid(b.id)).status, 'review');
});

/** Claude with no credit until `s.credit` is set, as Anthropic reports it. */
async function noCredit() {
  const s = { credit: false, analyzed: 0, pings: 0 };
  const need = () => {
    if (!s.credit) throw Object.assign(new Error('400 {"error":{"message":"Your credit balance is too low to access the Anthropic API."}}'), { status: 400 });
  };
  return Object.assign(s, await setup({
    ping: async () => { s.pings++; need(); },
    analyze: async () => {
      s.analyzed++; need();
      return normalizeAnalysis({ verdict: 'bid', client_risk: 'low', proposal: 'Hi', amount: 50, delivery_days: 2 });
    },
  }));
}

test('no credit: drafting pauses, new drafts wait, and a retry runs them all', async () => {
  const s = await noCredit();
  const { db, pipeline, settle } = s;
  await s.acc({ bid_mode: true });
  await pipeline.intake([JOB('broke-a')]);
  await settle();
  const [a] = await db.recentBids();
  assert.equal(a.status, 'error');
  assert.match(a.detail, /^Claude API credit is empty/);
  assert.equal(await pipeline.creditEmpty(), true);

  await pipeline.intake([JOB('broke-b'), JOB('broke-c')]);
  await settle();
  assert.equal(s.analyzed, 1, 'no more failing calls');
  assert.deepEqual(await db.counts(), { error: 1, queued: 2 });

  // With still no credit, nothing a person presses changes a bid.
  for (const r of [await pipeline.redraft(a.id), await pipeline.retryFailed(), await pipeline.resume()]) assert.match(r.error, /credit is empty/);
  await db.addTask(normalizeTask(JOB('by-hand')));
  assert.match((await pipeline.draftTask('by-hand', a.account_id)).error, /credit is empty/);
  assert.deepEqual(await db.counts(), { error: 1, queued: 2 });

  // A waiting draft can be skipped.
  const c = await db.bidFor('broke-c', a.account_id);
  assert.equal((await pipeline.skip(c.id)).bid.status, 'skipped');

  s.credit = true;
  assert.equal(await pipeline.failedDrafts(), 1);
  assert.deepEqual(await pipeline.retryFailed(), { count: 1 });
  await settle();
  assert.equal(await pipeline.creditEmpty(), false);
  assert.deepEqual(await db.counts(), { review: 2, skipped: 1 });
});

test('no credit: polls check at most every 10 minutes, and old tasks are not drafted', async () => {
  const s = await noCredit();
  const { db, sql, pipeline, settle } = s;
  await s.acc({ bid_mode: true });
  await pipeline.intake([JOB('first')]);
  await settle();
  await pipeline.intake([JOB('fresh'), JOB('stale')]);
  await settle();
  await sql.query('UPDATE tasks SET received_at = $1 WHERE slug = ANY($2::text[])', [Date.now() - 25 * 3600_000, ['stale', 'first']]);
  s.credit = true;

  await pipeline.kickIfWaiting();
  await settle();
  assert.equal(s.pings, 0, 'too soon to check');

  await db.setMeta('credit_checked_at', Date.now() - 11 * 60_000);
  await pipeline.kickIfWaiting();
  await settle();
  assert.equal(s.pings, 1);
  assert.equal(await pipeline.creditEmpty(), false);
  assert.equal(await pipeline.failedDrafts(), 0, 'the failed one is now too old to retry');
  assert.deepEqual(await db.counts(), { error: 1, review: 1, skipped: 1 });
  assert.equal((await db.recentBids()).find(b => b.slug === 'stale').status, 'skipped');
});

test('no credit: a prompt try pauses drafting, and one that works starts it again', async () => {
  const s = await noCredit();
  const acc = await s.acc({ bid_mode: true });
  assert.match((await s.pipeline.tryPrompt({ accountId: acc.id, post: 'x' })).error, /^Claude API credit is empty/);
  await s.pipeline.intake([JOB('waits')]);
  await s.settle();
  assert.deepEqual(await s.db.counts(), { queued: 1 });
  s.credit = true;
  assert.ok((await s.pipeline.tryPrompt({ accountId: acc.id, post: 'x' })).result);
  await s.settle();
  assert.deepEqual(await s.db.counts(), { review: 1 });
});

test('HTTP: credit state, check, retry, and old raw credit errors are tidied', async () => {
  const s = await noCredit();
  const acc = await s.acc();
  await s.db.addTask(normalizeTask(JOB('raw-error')));
  const id = await s.db.createBid('raw-error', acc.id, 'error');
  await s.db.updateBid(id, { detail: '400 {"message":"Your credit balance is too low to access the Anthropic API."}' });
  const server = http.createServer(createHandler({ db: s.db, pipeline: s.pipeline, log: quiet }));
  await new Promise(r => server.listen(0, r));
  const call = (p, method = 'GET', t = process.env.ADMIN_TOKEN) =>
    fetch(`http://127.0.0.1:${server.address().port}${p}`, { method, headers: { Authorization: `Bearer ${t}` } });
  try {
    for (const p of ['/api/claude/check', '/api/drafts/retry']) assert.equal((await call(p, 'POST', 'wrong')).status, 401);
    let st = await (await call('/api/state')).json();
    assert.equal(st.claude.credit_empty, false);
    assert.equal(st.failed_drafts, 1);
    assert.match(st.bids[0].detail, /^Claude API credit is empty/);
    assert.equal(st.bids[0].no_credit, true);

    assert.deepEqual(await (await call('/api/drafts/retry', 'POST')).json(), { count: 1 });
    await s.settle();
    st = await (await call('/api/state')).json();
    assert.equal(st.claude.credit_empty, true);
    assert.equal((await call('/api/claude/check', 'POST')).status, 409);
    s.credit = true;
    assert.equal((await call('/api/claude/check', 'POST')).status, 200);
    assert.equal((await (await call('/api/state')).json()).claude.credit_empty, false);
    await s.settle();
  } finally { server.close(); }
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

test('dashboard data: task list, daily stats and drafting a task by hand', async () => {
  const { sql, db, pipeline, settle, acc } = await setup();
  const a = await acc();   // bid mode off
  await pipeline.intake([JOB('today-one'), JOB('today-two'), JOB('old-one')]);
  const DAY = 86_400_000, midnight = new Date().setHours(0, 0, 0, 0);
  await sql.query('UPDATE tasks SET received_at = $1 WHERE slug = $2', [midnight - 2 * DAY + 5, 'old-one']);

  const before = (await db.versions()).tasks;
  const list = await db.recentTasks();
  assert.equal(list.length, 3);
  assert.equal(list[0].data.description, undefined, 'the list leaves the description out');
  assert.deepEqual(list[0].bid_accounts, []);

  assert.ok((await pipeline.draftTask('nope', a.id)).error);
  assert.ok((await pipeline.draftTask('today-one', 'nope')).error);
  const { id } = await pipeline.draftTask('today-one', a.id);
  await settle();
  assert.equal((await db.bid(id)).status, 'review', 'drafted, and still waits for a person');
  assert.match((await pipeline.draftTask('today-one', a.id)).error, /already/);
  assert.notEqual((await db.versions()).tasks, before, 'a new bid changes the task list version');
  assert.deepEqual((await db.recentTasks()).find(x => x.slug === 'today-one').bid_accounts, [a.id]);

  await db.updateBid(id, { status: 'sent', finished_at: midnight + 1 });
  const stats = await db.dailyStats(midnight);
  assert.equal(stats.length, 14);
  assert.deepEqual(stats[13], { day: midnight, tasks: 2, sent: 1 });
  assert.equal(stats[11].tasks, 1);
  assert.equal(stats.reduce((n, d) => n + d.tasks, 0), 3);
  assert.deepEqual(await db.counts(), { sent: 1 });

  // An old draft that still waits for a person stays on the list; an old finished bid drops off.
  const second = await pipeline.draftTask('today-two', a.id);
  await settle();
  const third = await pipeline.draftTask('old-one', a.id);
  await settle();
  await db.updateBid(third.id, { status: 'skipped' });
  assert.deepEqual((await db.recentBids(1)).map(b => b.id), [third.id, second.id]);
});

test("the account's prompt reaches Claude; a pasted post has no made-up client details", () => {
  const block = accountBlock({ name: 'Me', profile: '', samples: '', prompt: 'Always offer 3 steps' });
  assert.match(block, /own prompt\n\nAlways offer 3 steps$/);
  assert.doesNotMatch(block, /be conservative/, 'a prompt alone is enough');
  assert.match(accountBlock({ name: 'Me' }), /be conservative/);
  const pasted = taskBlock({ pasted: true, description: 'Need a shop, USD 500' });
  assert.match(pasted, /Need a shop, USD 500/);
  assert.doesNotMatch(pasted, /undefined|payment verified/);
  assert.match(taskBlock(normalizeTask(JOB('real-task'))), /payment verified: yes/);
});

test('budget reason and timeline are cleaned; older drafts without them still work', () => {
  const a = normalizeAnalysis({ price_reason: ' 12 h x 25 ', timeline: [{ step: 'Build', days: 3 }, { step: '', days: 1 }, null, { step: 'Test', days: 'x' }] });
  assert.equal(a.price_reason, '12 h x 25');
  assert.deepEqual(a.timeline, [{ step: 'Build', days: 3 }, { step: 'Test', days: 0 }]);
  assert.deepEqual(normalizeAnalysis({}).timeline, []);
});

test('a prompt can be tried without saving, then its result used as the draft', async () => {
  const seen = [];
  let verdict = 'bid';
  const { db, pipeline, settle, acc } = await setup({
    analyze: async (task, account) => {
      seen.push([task, account.prompt]);
      if (account.prompt === 'boom') throw new Error('overloaded');
      return normalizeAnalysis({ verdict, client_risk: 'low', proposal: `By ${account.prompt}`, amount: 400, delivery_days: 5 });
    },
  });
  const a = await acc({ prompt: 'saved prompt' });
  await pipeline.intake([JOB('try-me')]);

  const tried = await pipeline.tryPrompt({ accountId: a.id, slug: 'try-me', prompt: 'new prompt' });
  assert.equal(tried.result.proposal, 'By new prompt');
  assert.equal((await db.recentBids()).length, 0, 'trying creates no bid');
  assert.equal((await db.account(a.id)).prompt, 'saved prompt', 'trying does not save the prompt');
  await pipeline.tryPrompt({ accountId: a.id, post: 'Pasted post', prompt: 'p' });
  assert.deepEqual(seen.at(-1)[0], { pasted: true, description: 'Pasted post' });
  assert.match((await pipeline.tryPrompt({ accountId: a.id, slug: 'try-me', prompt: 'boom' })).error, /overloaded/);
  assert.ok((await pipeline.tryPrompt({ accountId: a.id, slug: 'missing' })).error);
  assert.ok((await pipeline.tryPrompt({ accountId: 'missing', slug: 'try-me' })).error);

  const { bid } = await pipeline.useResult({ accountId: a.id, slug: 'try-me', result: tried.result });
  assert.equal(bid.status, 'review', 'still waits for Send');
  assert.deepEqual([bid.proposal, bid.amount, bid.days], ['By new prompt', 400, 5]);
  assert.equal((await pipeline.claim(a.id)).bid, null, 'nothing goes to the browser without Send');
  const again = await pipeline.useResult({ accountId: a.id, slug: 'try-me', result: { ...tried.result, proposal: 'Better' } });
  assert.deepEqual([again.bid.id, again.bid.proposal], [bid.id, 'Better'], 'replaces the waiting draft');
  assert.ok((await pipeline.useResult({ accountId: a.id, slug: 'try-me', result: normalizeAnalysis({ verdict: 'skip', proposal: 'x' }) })).error);

  // Real drafts use the saved prompt.
  await pipeline.redraft(bid.id);
  await settle();
  assert.equal((await db.bid(bid.id)).proposal, 'By saved prompt');

  await pipeline.approve(bid.id);
  assert.match((await pipeline.useResult({ accountId: a.id, slug: 'try-me', result: tried.result })).error, /no longer be replaced/);
  assert.equal((await db.bid(bid.id)).status, 'approved', 'an approved bid is never changed');
});

test('clients: a sent bid adds one, a test does not; search, stages and follow-ups', async () => {
  const { sql, db, pipeline, settle, acc } = await setup();
  const a = await acc({ bid_mode: true });
  await pipeline.intake([JOB('sent-one'), JOB('test-one', { client: 'Bruno' })]);
  await settle();
  const today = '2026-11-29';
  for (const [slug, status] of [['sent-one', 'sent'], ['test-one', 'filled']]) {
    const { id } = await db.bidFor(slug, a.id);
    await pipeline.approve(id);
    await sql.query('UPDATE accounts SET last_claim_at = 0');
    assert.equal((await pipeline.claim(a.id)).bid.id, id);
    assert.ok((await pipeline.report(a.id, { id, status })).bid);
  }
  let rows = await db.listClients({ today });
  assert.equal(rows.length, 1, 'only the bid that was really sent');
  const full = await db.client(rows[0].id);
  assert.deepEqual([full.name, full.country, full.stage, full.price, full.days, full.proposal],
    ['Ana', 'Argentina', 'contacted', 300, 7, 'Hola Ana, ...']);

  // Syncing again neither duplicates it nor overwrites your changes.
  await db.updateClient(full.id, { stage: 'talking', notes: 'Wants a logo too', follow_up: today });
  await db.syncClients();
  assert.equal((await db.clientCounts({ today })).all, 1);
  assert.equal((await db.client(full.id)).stage, 'talking');
  // Bids sent before this feature existed are added too.
  await sql.query('DELETE FROM clients');
  await db.syncClients();
  rows = await db.listClients({ today });
  assert.equal(rows.length, 1);
  assert.equal(await db.deleteClient(rows[0].id), false, 'a sent bid keeps its client');

  const v = (await db.versions()).clients;
  const manual = await db.createClient({ name: "O'Neil 100%", notes: 'Logo work', follow_up: '2026-11-28', contacted_at: 1000 });
  assert.notEqual((await db.versions()).clients, v);
  const later = await db.createClient({ name: 'Later', follow_up: '2026-11-30' });
  assert.deepEqual((await db.listClients({ today, stage: 'due' })).map(c => c.id), [manual.id]);
  assert.deepEqual((await db.listClients({ today, q: 'LOGO' })).map(c => c.id), [manual.id], 'search covers notes');
  assert.equal((await db.listClients({ today, q: "o'neil 100%" })).length, 1);
  assert.equal((await db.listClients({ today, q: '%' })).length, 1, '% is searched as plain text');
  assert.equal((await db.listClients({ today, account: a.id })).length, 1);
  assert.equal((await db.listClients({ today, limit: 1 })).length, 1);
  assert.equal((await db.listClients({ today })).at(-1).id, manual.id, 'newest contact first');
  await db.updateClient(manual.id, { stage: 'lost' });
  assert.deepEqual(await db.clientCounts({ today }), { all: 3, due: 0, contacted: 2, lost: 1 });
  assert.equal(await db.deleteClient(later.id), true);
});

test('client input is checked', () => {
  assert.equal(isDate('2026-02-30'), false);
  assert.equal(isDate('2028-02-29'), true);
  assert.ok(cleanClient({}, { creating: true }).error);
  for (const bad of [{ url: 'javascript:alert(1)' }, { url: 'nope' }, { stage: 'x' }, { price: -1 }, { days: 0 },
    { follow_up: 'soon' }, { contacted_at: 'x' }, { notes: 'x'.repeat(10_001) }]) {
    assert.ok(cleanClient(bad).error, JSON.stringify(bad).slice(0, 60));
  }
  assert.deepEqual(cleanClient({ name: ' Ana ', price: '', days: '3', follow_up: null, id: 9, bid_id: 5, url: 'https://x.com/a' }).patch,
    { name: 'Ana', url: 'https://x.com/a', price: null, days: 3, follow_up: '' });
});

test('HTTP: prompt and clients are for the admin only, and long text is refused', async () => {
  const { db, pipeline, acc } = await setup();
  const a = await acc();
  await pipeline.intake([JOB('http-try')]);
  const server = http.createServer(createHandler({ db, pipeline, log: quiet }));
  await new Promise(r => server.listen(0, r));
  const admin = process.env.ADMIN_TOKEN;
  const call = async (p, method = 'GET', body, token = admin) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api?__path=${p}`,
      { method, body: body && JSON.stringify(body), headers: { Authorization: `Bearer ${token}` } });
    return { status: r.status, ...(await r.json()) };
  };
  try {
    for (const token of [a.token, process.env.MONITOR_TOKEN]) {
      assert.equal((await call('clients', 'GET', undefined, token)).status, 401);
      assert.equal((await call('prompt/try', 'POST', {}, token)).status, 401);
      assert.equal((await call('prompt/use', 'POST', {}, token)).status, 401);
    }
    const long = await call('accounts/me', 'PATCH', { prompt: 'x'.repeat(20_001) });
    assert.equal(long.status, 400);
    assert.match(long.error, /20,001/);
    assert.equal((await db.account('me')).prompt, '');
    assert.equal((await call('accounts/me', 'PATCH', { prompt: 'Short and friendly' })).account.prompt, 'Short and friendly');

    const tried = await call('prompt/try', 'POST', { account_id: 'me', slug: 'http-try', prompt: 'x' });
    assert.equal(tried.result.amount, 300);
    assert.equal((await call('prompt/try', 'POST', { account_id: 'me', post: 'x'.repeat(12_001) })).status, 400);
    assert.equal((await call('prompt/use', 'POST', { account_id: 'me', slug: 'http-try', result: tried.result })).bid.status, 'review');
    assert.equal((await call('prompt/use', 'POST', { account_id: 'me', slug: 'http-try' })).status, 409);

    assert.equal((await call('clients', 'POST', { notes: 'no name' })).status, 400);
    const { client } = await call('clients', 'POST', { name: 'Carla', follow_up: '2026-11-01' });
    assert.equal((await call(`clients/${client.id}`, 'PATCH', { stage: 'won', price: 900 })).client.price, 900);
    const list = await call('clients&stage=due&today=2026-11-29');
    assert.deepEqual([list.rows.length, list.rows[0].notes, list.counts.due], [1, undefined, 1]);
    assert.equal((await call('state&today=2026-10-01')).clients.due, 0, "due dates follow the viewer's date");
    assert.equal((await call(`clients/${client.id}`, 'DELETE')).status, 200);
    assert.equal((await call(`clients/${client.id}`)).status, 404);
  } finally { server.close(); }
});

test('dashboard HTTP: task details, manual draft and monitor check', async () => {
  const { db, pipeline, settle, acc } = await setup();
  const a = await acc();
  const server = http.createServer(createHandler({ db, pipeline, log: quiet }));
  await new Promise(r => server.listen(0, r));
  const call = (p, token, opt = {}) => fetch(`http://127.0.0.1:${server.address().port}${p}`,
    { ...opt, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
  const admin = process.env.ADMIN_TOKEN, monitor = process.env.MONITOR_TOKEN;
  try {
    let s = await (await call('/api/state', admin)).json();
    assert.equal(s.monitor.seen_at, null);
    await call('/api/tasks', monitor, { method: 'POST', body: '{"tasks":[]}' });
    s = await (await call('/api/state', admin)).json();
    assert.ok(s.monitor.seen_at > 0, 'an empty test request marks the monitor as connected');
    assert.equal(s.monitor.last_intake_at, null);

    await call('/api/tasks', monitor, { method: 'POST', body: JSON.stringify({ tasks: [JOB('web-task')] }) });
    for (const token of [monitor, a.token]) {
      assert.equal((await call('/api/tasks/web-task', token)).status, 401);
      assert.equal((await call('/api/tasks/web-task/draft', token, { method: 'POST', body: '{}' })).status, 401);
    }
    const full = await (await call('/api?__path=tasks/web-task', admin)).json();
    assert.equal(full.task.description, 'Need a WordPress site');
    assert.equal((await call('/api/tasks/missing', admin)).status, 404);

    const body = JSON.stringify({ account_id: a.id });
    assert.equal((await call('/api?__path=tasks/web-task/draft', admin, { method: 'POST', body })).status, 200);
    assert.equal((await call('/api/tasks/web-task/draft', admin, { method: 'POST', body })).status, 409);
    await settle();

    s = await (await call('/api/state?day=' + new Date().setHours(0, 0, 0, 0), admin)).json();
    assert.equal(s.tasks[0].slug, 'web-task');
    assert.equal(s.stats.at(-1).tasks, 1);
    const q = new URLSearchParams({ day: new Date().setHours(0, 0, 0, 0), tv: s.versions.tasks, sv: s.versions.stats });
    const light = await (await call('/api/state?' + q, admin)).json();
    assert.equal(light.tasks, undefined);
    assert.equal(light.stats, undefined);
  } finally { server.close(); }
});

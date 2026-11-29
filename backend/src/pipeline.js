/**
 * The flow, independent of HTTP:
 *   intake (monitor) -> queued -> drafting (Claude) -> review (dashboard)
 *   -> approved (a person pressed Send) -> sending (bidder browser)
 *   -> sent / filled / blocked / failed
 *
 * Everything lives in Postgres, so it works across serverless function
 * instances: nothing depends on memory surviving between requests.
 */

import { CREDIT_CHECK_MS, CREDIT_EMPTY, isCreditError } from './credit.js';

const SLUG = /^[a-z0-9][a-z0-9-]{2,200}$/i;

/** Accept only what we need from the monitor, with sane types and sizes. */
export function normalizeTask(j) {
  const slug = String(j?.slug ?? j?.key ?? '').trim();
  if (!SLUG.test(slug)) return null;
  const s = (v, n = 500) => String(v ?? '').trim().slice(0, n);
  const num = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  return {
    slug,
    url: `https://www.workana.com/job/${slug}`,
    title: s(j.title, 300) || slug,
    description: s(j.description, 20000),
    budget: s(j.budget, 100),
    isHourly: !!j.isHourly,
    skills: (Array.isArray(j.skills) ? j.skills : []).map(x => s(x, 60)).filter(Boolean).slice(0, 30),
    client: s(j.client, 120),
    countryCode: s(j.countryCode, 2).toLowerCase(),
    countryName: s(j.countryName, 80),
    clientRating: num(j.clientRating),
    paymentVerified: !!j.paymentVerified,
    totalBids: num(j.totalBids),
    postedLabel: s(j.postedLabel, 80),
    source: s(j.source, 40),
  };
}

/** Statuses from which a person may press Send / Skip / Redraft. */
export const CAN_SEND = ['review', 'failed', 'blocked', 'filled', 'error'];
export const CAN_SKIP = ['queued', 'review', 'failed', 'blocked', 'filled', 'error', 'approved'];
export const CAN_REDRAFT = ['error', 'skipped', 'review', 'failed', 'blocked', 'filled'];

/**
 * @param analyze  (task, account) => analysis   (claude.js, or a fake in tests)
 * @param ping     a tiny Claude call that throws when Claude can't be used
 * @param defer    keeps background work alive after the response (Vercel waitUntil)
 */
export function createPipeline({ db, analyze, ping = async () => {}, config, defer = p => p, log = console }) {
  // ---------- Claude credit ----------
  // With no credit every call fails, so drafting pauses: new drafts wait in the queue
  // instead of each becoming an error. Kept in Postgres, so every function instance sees it.

  const oldestTask = () => Date.now() - config.maxTaskAgeHours * 3600_000;
  const creditEmpty = async () => Number(await db.getMeta('credit_empty_at')) > 0;

  async function pauseDrafting() {
    await db.setMeta('credit_checked_at', Date.now());
    await db.setMeta('credit_empty_at', Date.now());
  }

  async function resumeDrafting() {
    await db.skipOldDrafts(oldestTask());   // before un-pausing, so none of these is drafted
    await db.setMeta('credit_empty_at', 0);
  }

  /** If drafting is paused, see whether credit is back. Returns { error } while Claude can't be used. */
  async function checkCredit() {
    if (!(await creditEmpty())) return {};
    await db.setMeta('credit_checked_at', Date.now());
    try {
      await ping();
    } catch (e) {
      return { error: isCreditError(e) ? CREDIT_EMPTY : `Could not check Claude: ${String(e.message).slice(0, 300)}` };
    }
    await resumeDrafting();
    return {};
  }

  /** "Check again" pressed. */
  async function resume() {
    const r = await checkCredit();
    if (!r.error) kick();
    return r;
  }

  const failedDrafts = () => db.failedDrafts(oldestTask());

  /** "Retry failed drafts" pressed. With no credit, nothing changes. */
  async function retryFailed() {
    const r = await checkCredit();
    if (r.error) return r;
    const count = await db.retryFailedDrafts(oldestTask());
    kick();
    return { count };
  }

  // ---------- intake ----------

  async function intake(jobs) {
    let added = 0, queued = 0;
    const accounts = (await db.accounts()).filter(a => a.bid_mode);
    for (const raw of Array.isArray(jobs) ? jobs.slice(0, 50) : []) {
      const task = normalizeTask(raw);
      if (!task || !(await db.addTask(task))) continue;
      added++;
      // Bid mode off = the task is recorded, but nothing is drafted.
      for (const acc of accounts) if (await db.createBid(task.slug, acc.id)) queued++;
    }
    if (added) await db.setMeta('last_intake_at', Date.now());
    if (queued) kick();
    return { added, queued };
  }

  /** Draft one task for one account because a person asked (works with bid mode off). */
  async function draftTask(slug, accountId) {
    if (!(await db.task(slug))) return { error: 'No such task' };
    if (!(await db.account(accountId))) return { error: 'No such account' };
    const credit = await checkCredit();
    if (credit.error) return credit;
    const id = await db.createBid(slug, accountId);
    if (!id) return { error: 'This account already has a bid for this task' };
    kick();
    return { id };
  }

  /**
   * Run a prompt on one task, or on a post the person pasted, and return the result.
   * Nothing is saved, so a prompt can be tried before it is used for real drafts.
   */
  async function tryPrompt({ accountId, prompt = '', slug, post }) {
    const account = await db.account(accountId);
    if (!account) return { error: 'No such account' };
    const task = post ? { pasted: true, description: post } : await db.task(slug);
    if (!task) return { error: 'No such task' };
    let result;
    try {
      result = await analyze(task, { ...account, prompt });
    } catch (e) {
      log.error('[try]', e.message);
      if (isCreditError(e)) {
        await pauseDrafting();
        return { error: CREDIT_EMPTY };
      }
      return { error: `Claude could not write this: ${String(e.message).slice(0, 300)}` };
    }
    // It worked, so there is credit again.
    if (await creditEmpty()) {
      await resumeDrafting();
      kick();
    }
    return { result };
  }

  /** Keep a tried result as this account's draft. It still waits in review for Send. */
  async function useResult({ accountId, slug, result }) {
    if (!(await db.task(slug))) return { error: 'No such task' };
    if (!(await db.account(accountId))) return { error: 'No such account' };
    if (result.verdict === 'skip' || !result.proposal) return { error: 'There is no proposal to use' };
    const created = await db.createBid(slug, accountId, 'review');
    const id = created ?? (await db.bidFor(slug, accountId)).id;
    const bid = await db.transition(id, ['review', 'skipped', 'error'], {
      status: 'review', analysis: result, proposal: result.proposal, amount: result.amount,
      days: result.delivery_days || 1, detail: null, approved_by: null,
    });
    return bid ? { bid } : { error: 'This account already has a bid for this task that can no longer be replaced' };
  }

  // ---------- drafting ----------

  let draining = null;

  /**
   * Draft queued bids until none are left or the time budget is used, with
   * `draftConcurrency` Claude calls at once. A bid cut off by a function timeout
   * goes stale and is picked up again by a later drain.
   */
  function drain({ budgetMs = 120_000 } = {}) {
    if (draining) return draining;
    const until = Date.now() + budgetMs;
    const worker = async () => {
      while (Date.now() < until && !(await creditEmpty())) {
        const id = await db.claimDraft();
        if (!id) return;
        await draft(id);
      }
    };
    draining = Promise.all(Array.from({ length: Math.max(1, config.draftConcurrency) }, worker))
      .catch(e => log.error('[draft] drain:', e.message))
      .finally(() => { draining = null; });
    return draining;
  }

  /** Start drafting in the background (after the response has been sent). */
  function kick() { defer(drain()); }

  /** Called on polls: picks up queued or cut-off drafts if nothing is drafting here. */
  async function kickIfWaiting() {
    if (draining || !(await db.draftsWaiting())) return;
    if (!(await creditEmpty())) return kick();
    if (Date.now() - Number(await db.getMeta('credit_checked_at')) < CREDIT_CHECK_MS) return;
    defer(checkCredit().then(r => (r.error ? null : drain())).catch(e => log.error('[credit]', e.message)));
  }

  async function draft(id) {
    const bid = await db.bid(id);
    if (!bid || bid.status !== 'drafting') return;
    const account = await db.account(bid.account_id);
    if (!account) return db.updateBid(id, { status: 'error', detail: 'Account was deleted' });
    try {
      const a = await analyze(bid.task, account);
      if (a.verdict === 'skip') {
        await db.transition(id, ['drafting'], { status: 'skipped', analysis: a, detail: 'Claude: skip' });
        return;
      }
      await db.transition(id, ['drafting'], {
        status: 'review', analysis: a, proposal: a.proposal, amount: a.amount, days: a.delivery_days || 1,
      });
    } catch (e) {
      log.error(`[draft] bid ${id}:`, e.message);
      const noCredit = isCreditError(e);
      if (noCredit) await pauseDrafting();
      await db.transition(id, ['drafting'], { status: 'error', detail: noCredit ? CREDIT_EMPTY : String(e.message).slice(0, 500) });
    }
  }

  /** Checks credit first, so with none the bid and any text in it stay as they are. */
  async function redraft(id) {
    const credit = await checkCredit();
    if (credit.error) return credit;
    const bid = await db.transition(id, CAN_REDRAFT,
      { status: 'queued', detail: null, approved_by: null, draft_tries: 0, draft_started_at: null });
    if (!bid) return { error: 'cannot redraft now' };
    kick();
    return { bid };
  }

  // ---------- decisions (dashboard) ----------

  /** Send pressed. Optional edits are applied first. */
  async function approve(id, { by = 'dashboard', proposal, amount, days } = {}) {
    const cur = await db.bid(id);
    if (!cur) return { error: 'not found' };
    const patch = { status: 'approved', approved_at: Date.now(), approved_by: by, detail: null };
    if (proposal !== undefined) patch.proposal = String(proposal).slice(0, 5000);
    if (amount !== undefined) patch.amount = Math.max(0, Number(amount) || 0);
    if (days !== undefined) patch.days = Math.max(1, Math.round(Number(days) || 1));
    const next = { ...cur, ...patch };
    if (!next.proposal?.trim()) return { error: 'The proposal is empty' };
    if (!(next.amount > 0)) return { error: 'The amount must be above 0' };
    const bid = await db.transition(id, CAN_SEND, patch);
    if (!bid) return { error: `Already ${cur.status}` };
    return { bid };
  }

  async function skip(id, { by = 'dashboard' } = {}) {
    const cur = await db.bid(id);
    if (!cur) return { error: 'not found' };
    const bid = await db.transition(id, CAN_SKIP, { status: 'skipped', approved_by: by, detail: 'Skipped by a person' });
    if (!bid) return { error: `Already ${cur.status}` };
    return { bid };
  }

  // ---------- bidder ----------

  const claim = accountId => db.claimNext(accountId, {
    sendTimeoutMs: config.sendTimeoutMs, maxTaskAgeMs: config.maxTaskAgeHours * 3600_000,
  });

  const RESULT = ['sent', 'filled', 'blocked', 'failed'];

  async function report(accountId, { id, status, detail, fields } = {}) {
    if (!RESULT.includes(status)) return { error: 'bad status' };
    const cur = await db.bid(Number(id));
    if (!cur || cur.account_id !== accountId) return { error: 'not found' };
    const list = Array.isArray(fields) ? fields : [];
    const text = [detail, list.length ? `fields: ${list.slice(0, 15).map(f => f?.name || f?.id || f?.type).join(', ')}` : '']
      .filter(Boolean).join(' · ');
    const bid = await db.transition(cur.id, ['sending'], { status, detail: String(text).slice(0, 1000) || null, finished_at: Date.now() });
    if (!bid) return { error: `Not in progress (${cur.status})` };
    if (list.length) await db.setLastFields(accountId, list.slice(0, 40));
    // The bid is already sent, so a problem here must not fail the report. The next sync adds the record.
    if (status === 'sent') await db.syncClients().catch(e => log.error('[clients]', e.message));
    return { bid };
  }

  return {
    intake, draftTask, tryPrompt, useResult, drain, kick, kickIfWaiting, redraft, approve, skip, claim, report,
    creditEmpty, resume, failedDrafts, retryFailed, isDraining: () => !!draining,
  };
}

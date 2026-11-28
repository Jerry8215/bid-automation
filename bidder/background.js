/**
 * Workana Bid Sender - service worker.
 *
 * Asks the backend every few seconds for the next bid a person approved, opens the
 * task in a tab, and lets content.js click "send proposal", fill the form and
 * submit. One bid at a time; the backend enforces the gap between bids.
 *
 * It never solves Cloudflare checks, captchas or logins: content.js stops and
 * reports "blocked", and the dashboard shows it.
 */

// Each poll is one short request; the backend answers at once.
const POLL_SEC = 20;
const MAX_WAIT_SEC = 40;
const JOB_TIMEOUT_MIN = 3;
const WATCHDOG = 'watchdog';
const JOB_TIMEOUT = 'job-timeout';

const sleep = ms => new Promise(r => setTimeout(r, ms));
/** A long wait in 10 s steps with an extension API call in between, so Chrome keeps the worker alive. */
async function idle(ms) {
  for (let left = ms; left > 0; left -= 10000) {
    await sleep(Math.min(10000, left));
    await chrome.storage.local.get("enabled");
  }
}
const getCfg = () => chrome.storage.local.get({ backendUrl: '', token: '', enabled: true });
const setStatus = patch => chrome.storage.local.set(patch);

async function api(path, { method = 'GET', body, timeoutMs = 15000 } = {}) {
  const { backendUrl, token } = await getCfg();
  return fetch(backendUrl.replace(/\/+$/, '') + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
}

// ---------- polling loop ----------

let looping = false;

/**
 * Each pass makes extension API calls, which keeps the service worker alive
 * while the loop runs; the watchdog alarm restarts it if Chrome stopped it.
 */
async function loop() {
  if (looping) return;
  looping = true;
  try {
    for (;;) {
      const cfg = await getCfg();
      if (!cfg.enabled || !cfg.backendUrl || !cfg.token) { await setStatus({ state: cfg.enabled ? 'not set up' : 'off' }); break; }
      await flushResults();

      const { job } = await chrome.storage.session.get('job');
      if (job) {
        if (Date.now() - job.startedAt > JOB_TIMEOUT_MIN * 60000 + 15000) await finish('failed', 'Timed out in the browser');
        await sleep(2000);
        continue;
      }

      try {
        const r = await api("/api/bidder/next", { timeoutMs: 20000 });
        await setStatus({ lastPollAt: Date.now(), state: 'waiting for approved bids' });
        if (r.status === 200) {
          await startJob(await r.json());
        } else if (r.status === 401) {
          await setStatus({ lastError: 'The backend did not accept this token', state: 'error' });
          await idle(30000);
        } else if (r.status !== 204) {
          await setStatus({ lastError: `Backend: HTTP ${r.status}` });
          await sleep(10000);
        } else {
          // Nothing to send. Inside the gap between bids the backend says how long is left.
          const retry = Number(r.headers.get("Retry-After")) || 0;
          await setStatus({ lastError: null });
          await idle(Math.min(MAX_WAIT_SEC, Math.max(POLL_SEC, retry)) * 1000);
        }
      } catch (e) {
        await setStatus({ lastError: `Cannot reach the backend: ${e.message}`, state: 'error' });
        await sleep(10000);
      }
    }
  } finally {
    looping = false;
  }
}

// ---------- one bid ----------

async function startJob(job) {
  if (!job?.id || !/^https:\/\/www\.workana\.com\/job\//.test(job.url || '')) return;
  const tab = await chrome.tabs.create({ url: job.url, active: false });
  await chrome.storage.session.set({ job: { ...job, tabId: tab.id, stage: 'open', startedAt: Date.now() } });
  await chrome.alarms.create(JOB_TIMEOUT, { delayInMinutes: JOB_TIMEOUT_MIN });
  await setStatus({ state: `sending: ${job.title}` });
}

async function finish(status, detail, fields) {
  const { job } = await chrome.storage.session.get('job');
  if (!job) return;
  await chrome.storage.session.remove('job');
  await chrome.alarms.clear(JOB_TIMEOUT);

  const result = { id: job.id, status, detail: detail || null, fields: fields || null };
  const { pending = [], history = [] } = await chrome.storage.local.get(['pending', 'history']);
  history.unshift({ at: Date.now(), title: job.title, url: job.url, status, detail });
  await chrome.storage.local.set({ pending: [...pending, result], history: history.slice(0, 20) });
  await flushResults();

  // A sent bid's tab is closed; anything else stays open so you can see what happened.
  if (status === 'sent') chrome.tabs.remove(job.tabId).catch(() => {});
}

/** Results are kept until the backend has them, so a network blip loses nothing. */
async function flushResults() {
  const { pending = [] } = await chrome.storage.local.get('pending');
  if (!pending.length) return;
  const left = [];
  for (const r of pending) {
    try {
      const res = await api('/api/bidder/result', { method: 'POST', body: r });
      if (!res.ok && res.status !== 409) left.push(r);   // 409: backend already moved on
    } catch { left.push(r); }
  }
  await chrome.storage.local.set({ pending: left });
}

// ---------- messages from content.js ----------

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  (async () => {
    const { job } = await chrome.storage.session.get('job');
    const mine = job && sender.tab && sender.tab.id === job.tabId;
    if (msg?.type === 'bidder-hello') return respond(mine ? { job, stage: job.stage } : { job: null });
    if (!mine) return respond({ ok: false });
    if (msg.type === 'bidder-stage') {
      await chrome.storage.session.set({ job: { ...job, stage: msg.stage } });
      return respond({ ok: true });
    }
    if (msg.type === 'bidder-result') {
      await finish(msg.status, msg.detail, msg.fields);
      return respond({ ok: true });
    }
    respond({ ok: false });
  })();
  return true;
});

chrome.tabs.onRemoved.addListener(async tabId => {
  const { job } = await chrome.storage.session.get('job');
  if (job?.tabId === tabId) await finish('failed', 'The tab was closed before the bid finished');
});

// ---------- lifecycle ----------

chrome.alarms.onAlarm.addListener(async a => {
  if (a.name === JOB_TIMEOUT) await finish('failed', 'Timed out in the browser');
  loop();
});

async function boot() {
  await chrome.alarms.create(WATCHDOG, { periodInMinutes: 1 });
  loop();
}
chrome.runtime.onInstalled.addListener(boot);
chrome.runtime.onStartup.addListener(boot);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.enabled || changes.backendUrl || changes.token)) loop();
});
boot();

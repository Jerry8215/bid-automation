const $ = s => document.querySelector(s);
const TOKEN_KEY = 'bid-desk-admin-token';
const ORIGIN = location.origin;
const BILLING = 'https://platform.claude.com/settings/billing';

let token = localStorage.getItem(TOKEN_KEY) || '';
let state = null;
let lastRefresh = 0;
let bidTab = 'open';
let selected = null;            // id of the bid shown on the right
const dirty = new Set();        // account ids with unsaved edits (a refresh does not overwrite them)
const edits = new Map();        // "bidId:updated_at" -> unsaved proposal / amount / days
const promptEdits = new Map();  // account id -> unsaved prompt
const clientEdits = new Map();  // client id or 'new' -> only the fields you changed
const briefs = new Map();       // slug -> task description, loaded when a bid is opened

// ---------- api ----------

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) { showLogin('That token was not accepted.'); throw new Error('unauthorized'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ---------- helpers ----------

/** Text always goes in as text, never HTML: task titles and descriptions are written by strangers. */
function el(tag, props = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'onclick') n.addEventListener('click', v);
    else if (k === 'data') Object.assign(n.dataset, v);
    else if (k in n && k !== 'role') n[k] = v;
    else n.setAttribute(k, v);
  }
  n.append(...kids.flat().filter(k => k !== null && k !== undefined && k !== false && k !== ''));
  return n;
}
function svg(tag, attrs = {}, ...kids) {
  const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  n.append(...kids);
  return n;
}
const icon = name => svg('svg', { class: 'i', 'aria-hidden': 'true' }, svg('use', { href: `#i-${name}` }));

/** Redraw a block only when its data changed, keeping keyboard focus in place. */
const painted = new WeakMap();
function paint(node, data, build) {
  const sig = JSON.stringify(data);
  if (painted.get(node) === sig) return;
  const was = document.activeElement, key = node.contains(was) ? was.dataset.key : null;
  const caret = key && was.tagName === 'TEXTAREA' ? [was.selectionStart, was.selectionEnd, was.scrollTop] : null;
  node.replaceChildren(...[build()].flat(Infinity).filter(Boolean));
  painted.set(node, sig);
  const again = key && [...node.querySelectorAll('[data-key]')].find(n => n.dataset.key === key);
  if (!again) return;
  again.focus({ preventScroll: true });
  if (caret) { again.setSelectionRange(caret[0], caret[1]); again.scrollTop = caret[2]; }
}

function ago(ms) {
  if (!ms) return 'never';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
}
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const initial = name => (String(name).trim()[0] || '?').toUpperCase();
const nameOf = id => state.accounts.find(a => a.id === id)?.name || id;
const can = (list, status) => (state.rules?.[list] || []).includes(status);
const status = (text, tone = '') => el('span', { className: `st ${tone}`, textContent: text });
const num = k => state.counts?.[k] || 0;

function toast(text, bad = false) {
  const t = el('div', { className: `toast${bad ? ' bad' : ''}`, textContent: text });
  $('#toasts').append(t);
  setTimeout(() => t.remove(), bad ? 8000 : 4000);
}
async function copy(text, what) {
  try { await navigator.clipboard.writeText(text); toast(`${what} copied`); }
  catch { toast('Could not copy. Select the text and copy it yourself.', true); }
}
/** Re-fetch after an action. The action already worked, so a failed refresh must not look like a failed action. */
const reload = () => refresh().catch(refreshFailed);

const STATUS = {
  queued: ['Waiting for Claude', 'info'], drafting: ['Claude is writing', 'info'], review: ['Needs your OK', 'warning'],
  approved: ['Waiting to send', 'info'], sending: ['Sending now', 'info'], sent: ['Sent', 'good'],
  filled: ['Test: filled, not sent', 'info'], blocked: ['Blocked', 'serious'], failed: ['Failed', 'critical'],
  error: ['Draft error', 'critical'], skipped: ['Skipped', ''],
};
const STAGE = {
  contacted: ['Contacted', 'info'], replied: ['Replied', 'warning'], talking: ['In talks', 'info'],
  won: ['Won', 'good'], done: ['Finished', 'good'], lost: ['Lost', ''],
};
const VERDICT = { bid: ['Bid', 'good'], maybe: ['Maybe', 'warning'], skip: ['Skip', ''] };
const RISK = { low: ['Low', 'good'], medium: ['Medium', 'warning'], high: ['High', 'critical'] };
const TABS = [
  ['open', 'Needs action', ['review', 'blocked', 'failed', 'error', 'filled']],
  ['active', 'In progress', ['queued', 'drafting', 'approved', 'sending']],
  ['sent', 'Sent', ['sent']],
  ['skipped', 'Skipped', ['skipped']],
  ['all', 'All', Object.keys(STATUS)],
];
const bidStatus = s => status(...(STATUS[s] || [s, '']));
const budget = t => (t.budget ? `${t.budget}${t.isHourly ? ' /h' : ''}` : 'Budget not stated');
const clientFacts = t => [
  t.client && `Client: ${t.client}`,
  t.countryName,
  t.clientRating != null ? `★ ${t.clientRating}` : 'No rating',
  t.paymentVerified ? 'Payment verified' : 'Payment not verified',
  t.totalBids != null ? plural(t.totalBids, 'proposal') : null,
].filter(Boolean);

// ---------- login ----------

function showLogin(msg = '') {
  $('#app').hidden = true;
  $('#login').hidden = false;
  $('#login-error').textContent = msg;
}
$('#login-form').addEventListener('submit', async e => {
  e.preventDefault();
  token = $('#admin-token').value.trim();
  localStorage.setItem(TOKEN_KEY, token);
  await start();
});
$('#logout').addEventListener('click', () => {
  localStorage.removeItem(TOKEN_KEY);
  location.reload();   // also clears every draft and token held in memory
});

async function start() {
  try {
    await refresh(true);
  } catch (e) {
    // A 401 has already shown its own message; anything else must not fail silently.
    if (e.message !== 'unauthorized') showLogin(`Could not open the dashboard: ${e.message}`);
    return;
  }
  $('#login').hidden = true;
  $('#login-error').textContent = '';
  $('#app').hidden = false;
}

// ---------- pages ----------

const VIEWS = ['overview', 'bids', 'clients', 'tasks', 'prompt', 'accounts', 'setup'];
function route() {
  const [name, arg] = location.hash.slice(1).split('/');
  const view = VIEWS.includes(name) ? name : 'overview';
  for (const v of VIEWS) $(`#v-${v}`).hidden = v !== view;
  for (const a of document.querySelectorAll('#nav a')) {
    if (a.hash === `#${view}`) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  if (view === 'bids') {
    selected = Number(arg) || null;
    // A link to a bid outside the current tab or filter still has to open it.
    const b = state?.bids.find(x => x.id === selected);
    if (b && !visibleBids().includes(b)) {
      $('#b-search').value = ''; $('#b-account').value = '';
      bidTab = TABS.find(t => t[2].includes(b.status))[0];
    }
  }
  if (view === 'clients') clientId = arg === 'new' ? 'new' : Number(arg) || null;
  if (state) render();
}
window.addEventListener('hashchange', () => { hideTip(); route(); window.scrollTo(0, 0); });

function render() {
  renderFrame();
  renderOverview();
  renderBids();
  renderClients();
  renderTasks();
  renderPrompt();
  renderAccounts();
  renderSetup();
}

function renderFrame() {
  const n = num('review');
  $('#nav-review').hidden = !n;
  $('#nav-review').textContent = n;
  $('#nav-review').setAttribute('aria-label', `${n} waiting for you`);
  document.title = n ? `(${n}) Bid desk` : 'Bid desk';

  const due = state.clients.due;
  $('#nav-due').hidden = !due;
  $('#nav-due').textContent = due;
  $('#nav-due').setAttribute('aria-label', `${plural(due, 'follow-up')} due`);

  const mon = monitorState(), online = state.accounts.filter(a => a.bidder_online).length;
  paint($('#health'), [mon, online, state.accounts.length, state.claude], () => [
    status(mon.text, mon.tone),
    status(state.accounts.length ? `${online} of ${state.accounts.length} browsers online` : 'No accounts yet', online ? 'good' : ''),
    !state.claude.configured ? status('Claude key missing', 'critical')
      : state.claude.credit_empty ? status('Claude credit empty', 'critical') : status('Claude key set', 'good'),
  ]);
  renderCredit();

  for (const [sel, first, each] of [['#b-account', 'All accounts', ''], ['#c-account', 'All accounts', ''],
    ['#t-account', null, 'Draft for '], ['#p-account', null, 'Prompt for ']]) {
    const box = $(sel), cur = box.value;
    paint(box, state.accounts.map(a => [a.id, a.name]), () => [
      first ? el('option', { value: '', textContent: first }) : null,
      !first && !state.accounts.length ? el('option', { value: '', textContent: 'No accounts yet' }) : null,
      ...state.accounts.map(a => el('option', { value: a.id, textContent: each + a.name })),
    ]);
    if ([...box.options].some(o => o.value === cur)) box.value = cur;
  }
}

/** Shown on every page while drafting is paused, because nothing is drafted until credit is added. */
function renderCredit() {
  const waiting = num('queued');
  paint($('#credit'), [state.claude.credit_empty, waiting], () => {
    if (!state.claude.credit_empty) return null;
    const check = el('button', { className: 'btn small', type: 'button', textContent: 'Check again', data: { key: 'check' } });
    check.addEventListener('click', async () => {
      check.disabled = true;
      try { await api('/api/claude/check', { method: 'POST' }); }
      catch (e) { check.disabled = false; return toast(e.message, true); }
      toast('Claude is working again. Waiting drafts will start now.');
      await reload();
    });
    return el('div', { className: 'banner credit' },
      el('div', {}, el('b', { textContent: 'Claude API credit is empty' }),
        el('p', { className: 'muted', textContent: `Drafting is paused${waiting ? `, with ${plural(waiting, 'draft')} waiting` : ''}. New tasks still come in. After you add credit, press Check again.` })),
      el('div', { className: 'btns' }, check,
        el('a', { className: 'btn small primary', href: BILLING, target: '_blank', rel: 'noopener', textContent: 'Open Billing', data: { key: 'billing' } })));
  });
  $('#b-retry').hidden = !state.failed_drafts;
  $('#b-retry').textContent = `Retry failed drafts (${state.failed_drafts})`;
}
$('#b-retry').addEventListener('click', async () => {
  const btn = $('#b-retry');
  const typed = state.bids.some(b => b.status === 'error' && edits.has(`${b.id}:${b.updated_at}`));
  if (typed && !confirm('Retry and lose your edits to the failed drafts?')) return;
  btn.disabled = true;
  try {
    const { count } = await api('/api/drafts/retry', { method: 'POST' });
    toast(`${plural(count, 'draft')} queued again`);
  } catch (e) {
    return toast(e.message, true);
  } finally { btn.disabled = false; }
  await reload();
});

function monitorState() {
  const { seen_at: seen, last_intake_at: last } = state.monitor;
  // The monitor only calls in when it finds tasks, so silence is not proof that it is off.
  if (last) return { text: `Last new task ${ago(last)}`, tone: Date.now() - last < 3 * 3600_000 ? 'good' : 'warning', ok: true };
  if (seen) return { text: 'Monitor connected, no tasks yet', tone: 'good', ok: true };
  return { text: 'Monitor not connected', tone: 'warning', ok: false };
}

// ---------- overview ----------

function setupSteps() {
  const A = state.accounts, some = f => A.some(f);
  return [
    [state.claude.configured, 'Add your Claude key', 'Add ANTHROPIC_API_KEY in the Vercel settings, then redeploy.', '#setup', 'How'],
    [A.length > 0, 'Add your first account', 'One for each Workana account you bid from.', '#accounts', 'Add account'],
    [some(a => a.prompt.trim() || a.profile.trim()), 'Write its prompt', 'Your skills, rates, style and timeline rules. Try it on a task before you save it.', '#prompt', 'Write prompt'],
    [monitorState().ok, 'Connect the monitor', 'It sends new Workana tasks here.', '#setup', 'Connect'],
    [some(a => a.last_seen_at > 0), 'Connect the bidder', 'It runs in the browser that is logged in to Workana.', '#setup', 'Connect'],
    [some(a => a.bid_mode), 'Turn on bid mode', 'Claude then drafts a proposal for every new task.', '#accounts', 'Turn on'],
    [num('filled') + num('sent') > 0, 'Do one test bid', 'Leave test mode on, press Send, then check the form in the browser.', '#bids', 'See bids'],
  ];
}

function renderOverview() {
  $('#today').textContent = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });

  const steps = setupSteps(), done = steps.filter(s => s[0]).length, next = steps.findIndex(s => !s[0]);
  paint($('#checklist'), steps, () => (done === steps.length ? null : el('div', { className: 'card' },
    el('div', { className: 'card-head' }, el('h2', { textContent: 'Get started' }),
      el('span', { className: 'muted', textContent: `${done} of ${steps.length} done` })),
    el('div', { className: 'steps-bar', 'aria-hidden': 'true' }, el('i', { style: `width:${done / steps.length * 100}%` })),
    el('ol', { className: 'steps' }, steps.map(([ok, title, text, href, label], i) =>
      el('li', { className: ok ? 'done' : '' },
        el('span', { className: 'tick', role: 'img', 'aria-label': ok ? 'Done' : 'To do' }, ok ? icon('check') : String(i + 1)),
        el('div', { className: 'grow' }, el('b', { textContent: title }), ok ? null : el('p', { textContent: text })),
        ok ? null : el('a', { className: `btn small${i === next ? ' primary' : ''}`, href, textContent: label, data: { key: `step${i}` } })))))));

  const today = state.stats.at(-1), week = state.stats.slice(-7).reduce((n, d) => n + d.sent, 0);
  const queue = num('approved') + num('sending'), drafting = num('queued') + num('drafting');
  const problems = state.bids.filter(b => ['blocked', 'failed', 'error'].includes(b.status)).length;
  const tiles = [
    ['Needs your OK', num('review'), drafting ? (state.claude.credit_empty ? `${drafting} more waiting for Claude credit` : `Claude is drafting ${drafting} more`) : 'Drafts waiting for Send or Skip', '#bids', num('review') > 0],
    ['Waiting to send', queue, problems ? `${plural(problems, 'problem')} to check` : 'No problems', '#bids'],
    ['Sent today', today.sent, `${week} in the last 7 days`, '#bids'],
    ['New tasks today', today.tasks, state.monitor.last_intake_at ? `Last one ${ago(state.monitor.last_intake_at)}` : 'None received yet', '#tasks'],
  ];
  paint($('#tiles'), tiles, () => tiles.map(([label, value, sub, href, hot], i) =>
    el('a', { className: `card tile${hot ? ' hot' : ''}`, href, data: { key: `tile${i}` }, onclick: () => { if (i < 3) bidTab = ['open', 'active', 'sent'][i]; } },
      el('span', { textContent: label }), el('strong', { textContent: value.toLocaleString() }), el('small', { textContent: sub }))));

  const openBids = state.bids.filter(b => TABS[0][2].includes(b.status));
  const top = openBids.slice(0, 6);
  paint($('#attention'), [openBids.length, top.map(b => [b.id, b.status, ago(b.created_at), nameOf(b.account_id)])], () => [
    el('div', { className: 'card-head' }, el('h2', { textContent: 'Needs action' }),
      openBids.length > top.length ? el('a', { href: '#bids', textContent: `See all ${openBids.length}`, onclick: () => { bidTab = 'open'; } }) : null),
    ...(top.length ? top.map(b => el('a', { className: 'row', href: `#bids/${b.id}`, data: { key: `bid${b.id}` } },
      el('div', { className: 'grow' }, el('b', { textContent: b.task.title }),
        el('small', { textContent: [nameOf(b.account_id), budget(b.task), b.analysis && `${b.analysis.fit_score}% fit`, ago(b.created_at)].filter(Boolean).join(' · ') })),
      bidStatus(b.status))) : [el('div', { className: 'empty' }, el('h3', { textContent: 'Nothing needs you right now' }),
      el('p', { textContent: 'New drafts and problems show up here.' }))]),
  ]);

  paint($('#acc-quick'), state.accounts.map(a => [a.id, a.name, a.bid_mode, a.test_mode, a.bidder_online, a.sent_today]), () => [
    el('div', { className: 'card-head' }, el('h2', { textContent: 'Accounts' }), state.accounts.length ? el('a', { href: '#accounts', textContent: 'Manage' }) : null),
    ...(state.accounts.length ? state.accounts.map(a => el('div', { className: 'row' },
      el('span', { className: 'avatar', textContent: initial(a.name), 'aria-hidden': 'true' }),
      el('div', { className: 'grow' }, el('b', { textContent: a.name }),
        el('small', { textContent: `${a.sent_today} sent today${a.test_mode ? ' · test mode' : ''}` }),
        status(a.bidder_online ? 'Browser online' : 'Browser offline', a.bidder_online ? 'good' : '')),
      quickBidMode(a))) : [el('div', { className: 'empty' }, el('h3', { textContent: 'No accounts yet' }),
      el('a', { className: 'btn primary', href: '#accounts', textContent: 'Add account' }))]),
  ]);

  const C = state.clients;
  paint($('#pipeline'), C, () => [
    el('div', { className: 'card-head' }, el('h2', { textContent: 'Clients' }),
      C.due ? el('a', { href: '#clients', textContent: `${plural(C.due, 'follow-up')} due`, data: { key: 'due' }, onclick: () => showStage('due') })
        : el('span', { className: 'muted', textContent: 'No follow-ups due' })),
    el('div', { className: 'stages' }, Object.entries(STAGE).map(([id, s]) =>
      el('a', { href: '#clients', data: { key: id }, onclick: () => showStage(id) },
        el('strong', { textContent: (C[id] || 0).toLocaleString() }), status(...s)))),
  ]);

  paint($('#charts'), [state.stats, small.matches], () => [
    barChart('New tasks per day', state.stats.map(d => [d.day, d.tasks]), 'task'),
    barChart('Bids sent per day', state.stats.map(d => [d.day, d.sent]), 'bid'),
  ]);
}

function quickBidMode(a) {
  const box = el('input', { type: 'checkbox', checked: a.bid_mode, 'aria-label': `Bid mode for ${a.name}`, data: { key: `mode-${a.id}` } });
  box.addEventListener('change', async () => {
    const on = box.checked;
    try {
      await api(`/api/accounts/${a.id}`, { method: 'PATCH', body: { bid_mode: on } });
      const form = [...$('#accounts').children].find(f => f.dataset.id === a.id);
      if (form) form.elements.bid_mode.checked = on;   // also when that card has unsaved text
      toast(`Bid mode ${on ? 'on' : 'off'} for ${a.name}`);
    } catch (e) { box.checked = !on; return toast(e.message, true); }
    await reload();
  });
  return el('label', { className: 'switch', title: 'Bid mode' }, box, el('span', { textContent: 'Bid mode' }));
}

// ---------- charts ----------

const small = matchMedia('(max-width: 820px)');
small.addEventListener('change', () => { if (state) render(); });
const tip = $('#tip');
function showTip(target, value, label) {
  tip.replaceChildren(el('b', { textContent: value }), label);
  tip.hidden = false;
  const r = target.getBoundingClientRect(), t = tip.getBoundingClientRect();
  tip.style.left = `${Math.max(8, Math.min(innerWidth - t.width - 8, r.left + r.width / 2 - t.width / 2))}px`;
  tip.style.top = `${Math.max(8, r.top - t.height - 6)}px`;
}
function hideTip() { tip.hidden = true; }

/** One series, one column per day: hover or keyboard focus shows the value, and a table sits below. */
function barChart(title, points, unit) {
  const W = small.matches ? 340 : 560, H = 190,   // narrower on phones, so the text stays readable
     left = 34, right = 8, top = 20, bottom = 26;
  const max = Math.max(...points.map(p => p[1]));
  // Round axis steps (1, 2, 5, 10, 20, 50 ...) so the ticks are whole numbers.
  let step = 1;
  for (let m = 1; step * 4 < max; m *= 10) step = [1, 2, 5, 10].map(x => x * m).find(x => x * 4 >= max) ?? step;
  const topVal = Math.max(step, Math.ceil(max / step) * step);
  const y = v => top + (H - top - bottom) * (1 - v / topVal);
  const band = (W - left - right) / points.length, width = Math.min(24, band - 8);
  const day = (ms, opt = { day: 'numeric', month: 'short' }) => new Date(ms + 12 * 3600_000).toLocaleDateString(undefined, opt);
  const total = points.reduce((n, p) => n + p[1], 0);

  const chart = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'group', 'aria-label': `${title}, last ${points.length} days` });
  for (let v = 0; v <= topVal; v += step) {
    const tick = svg('text', { x: left - 8, y: y(v) + 4, 'text-anchor': 'end' });
    tick.textContent = v.toLocaleString();
    chart.append(svg('line', { class: v ? 'grid' : 'base', x1: left, x2: W - right, y1: y(v), y2: y(v) }), tick);
  }
  const peak = points.findLastIndex(p => p[1] === max);
  points.forEach(([ms, v], i) => {
    const x = left + band * i + (band - width) / 2, mid = x + width / 2;
    const words = plural(v, unit);
    const hit = svg('rect', { class: 'hit', x: left + band * i, y: top, width: band, height: H - top - bottom, tabindex: '0', role: 'img', 'aria-label': `${day(ms)}: ${words}`, 'data-key': `${unit}${i}` });
    const show = () => showTip(hit, words, day(ms, { weekday: 'short', day: 'numeric', month: 'short' }));
    for (const ev of ['pointerenter', 'focus']) hit.addEventListener(ev, show);
    for (const ev of ['pointerleave', 'blur']) hit.addEventListener(ev, hideTip);
    chart.append(hit);
    if (v) {
      const h = y(0) - y(v), r = Math.min(4, h);
      chart.append(svg('path', { class: 'bar', 'pointer-events': 'none',
        d: `M${x},${y(0)}v${-(h - r)}q0,${-r} ${r},${-r}h${width - 2 * r}q${r},0 ${r},${r}v${h - r}z` }));
      if (i === peak) {
        const val = svg('text', { class: 'val', x: mid, y: y(v) - 6, 'text-anchor': 'middle' });
        val.textContent = v.toLocaleString();
        chart.append(val);
      }
    }
    if ((points.length - 1 - i) % 4 === 0) {
      const label = svg('text', { x: mid, y: H - 6, 'text-anchor': 'middle' });
      label.textContent = i === points.length - 1 ? 'Today' : day(ms);
      chart.append(label);
    }
  });
  return el('div', { className: 'card chart' },
    el('div', { className: 'card-head' }, el('h2', { textContent: title }),
      el('span', { className: 'muted', textContent: `${total.toLocaleString()} in ${points.length} days` })),
    chart,
    el('details', {}, el('summary', { textContent: 'Show as table' }),
      el('table', {},
        el('thead', {}, el('tr', {}, el('th', { textContent: 'Day' }), el('th', { textContent: title.replace(' per day', '') }))),
        el('tbody', {}, points.toReversed().map(([ms, v]) => el('tr', {}, el('td', { textContent: day(ms) }), el('td', { textContent: v.toLocaleString() })))))));
}

// ---------- bids ----------

function matchesFilters(b) {
  const acc = $('#b-account').value, q = $('#b-search').value.trim().toLowerCase();
  return (!acc || b.account_id === acc) && (!q || b.task.title.toLowerCase().includes(q));
}
const visibleBids = () => {
  const statuses = TABS.find(t => t[0] === bidTab)[2];
  return state.bids.filter(b => statuses.includes(b.status) && matchesFilters(b));
};

function renderBids() {
  // Edits to a bid that has since changed no longer apply.
  const current = new Set(state.bids.map(b => `${b.id}:${b.updated_at}`));
  for (const k of edits.keys()) if (!current.has(k)) edits.delete(k);

  const pool = state.bids.filter(matchesFilters);
  const tabs = TABS.map(([id, label, statuses]) => [id, label, pool.filter(b => statuses.includes(b.status)).length]);
  paint($('#b-tabs'), [bidTab, tabs], () => tabs.map(([id, label, n]) =>
    el('button', { type: 'button', 'aria-pressed': String(id === bidTab), data: { key: id },
      onclick: () => { bidTab = id; if (location.hash !== '#bids') location.hash = '#bids'; else renderBids(); } },
      label, el('em', { textContent: n }))));

  const rows = visibleBids();
  // On a wide screen the first bid opens by itself; on a phone you pick one from the list.
  const shown = state.bids.find(b => b.id === selected) || (small.matches ? null : rows[0]) || null;
  $('#split').classList.toggle('open', !!selected && !!shown);

  paint($('#b-list'), [bidTab, shown?.id, state.bids.length > 0, pool.length > 0, rows.map(b => [b.id, b.updated_at, ago(b.created_at), nameOf(b.account_id)])], () =>
    (rows.length ? rows.map(b => el('button', {
      type: 'button', className: 'item', 'aria-current': b.id === shown?.id ? 'true' : null, data: { key: `b${b.id}` },
      onclick: () => { location.hash = `#bids/${b.id}`; } },
      el('b', { textContent: b.task.title }),
      el('span', { className: 'line' }, el('span', { textContent: budget(b.task) }), el('span', { textContent: b.analysis ? `${b.analysis.fit_score}% fit` : '' })),
      el('span', { className: 'line' }, bidStatus(b.status), el('span', { textContent: `${nameOf(b.account_id)} · ${ago(b.created_at)}` }))))
      : el('div', { className: 'empty' }, !state.bids.length ? [
        el('h3', { textContent: 'No bids yet' }),
        el('p', { textContent: 'Turn on bid mode for an account, or pick a task and draft it yourself.' }),
        el('a', { className: 'btn', href: '#tasks', textContent: 'See tasks' }),
      ] : [
        el('h3', { textContent: pool.length ? 'Nothing here' : 'No matching bids' }),
        el('p', { textContent: pool.length ? 'Try another tab.' : 'Try another search or account.' }),
      ])));

  renderDetail(shown);
}
for (const id of ['#b-search', '#b-account']) $(id).addEventListener('input', () => { if (state) renderBids(); });

function renderDetail(b) {
  const box = $('#b-detail');
  if (!b) {
    paint(box, 'empty', () => el('div', { className: 'empty' }, el('h3', { textContent: 'No bid selected' }),
      el('p', { textContent: 'Pick a bid to read the brief, edit the proposal and send it.' })));
    return;
  }
  const acc = state.accounts.find(a => a.id === b.account_id);
  // Redrawn only when this bid or its account's send settings change, so typing is never interrupted.
  paint(box, [b.id, b.updated_at, acc?.name, acc?.test_mode, acc?.bidder_online], () => buildDetail(b, acc));
}

/** Claude's verdict and reasons. Used for drafts and for prompt tries. */
const claudeSays = a => el('div', { className: 'claude' },
  el('dl', {},
    el('div', {}, el('dt', { textContent: 'Claude says' }), el('dd', {}, status(...VERDICT[a.verdict]))),
    el('div', {}, el('dt', { textContent: 'Fit' }), el('dd', { textContent: `${a.fit_score}%` })),
    el('div', {}, el('dt', { textContent: 'Client risk' }), el('dd', {}, status(...RISK[a.client_risk])))),
  el('ul', {}, a.reasons.map(r => el('li', { textContent: r }))));

/** Why this price, and the steps behind the delivery time. Older drafts have neither. */
function claudePlan(a) {
  const steps = a?.timeline || [];
  if (!a?.price_reason && !steps.length) return null;
  return el('div', { className: 'plan' },
    el('h3', { textContent: "Claude's budget and timeline" }),
    a.price_reason ? el('p', { className: 'why', textContent: a.price_reason }) : null,
    steps.length ? el('ol', {}, steps.map(s => el('li', {}, s.step, el('span', { textContent: plural(s.days, 'day') })))) : null);
}

function buildDetail(b, acc) {
  const a = b.analysis, t = b.task, key = `${b.id}:${b.updated_at}`;
  const val = { proposal: b.proposal || '', amount: b.amount ?? '', days: b.days ?? '', ...edits.get(key) };
  const canSend = can('canSend', b.status) && !!acc;
  const editable = canSend;

  const proposal = el('textarea', { rows: 12, value: val.proposal, readOnly: !editable, data: { key: 'proposal' } });
  const amount = el('input', { type: 'number', min: 0, step: 'any', value: val.amount, readOnly: !editable, data: { key: 'amount' } });
  const days = el('input', { type: 'number', min: 1, step: 1, value: val.days, readOnly: !editable, data: { key: 'days' } });
  const chars = el('small');
  const count = () => { chars.textContent = plural(proposal.value.length, 'character'); };
  count();
  for (const input of [proposal, amount, days]) input.addEventListener('input', () => {
    edits.set(key, { proposal: proposal.value, amount: amount.value, days: days.value });
    count();
  });

  const err = el('span', { className: 'error', role: 'alert' });
  const buttons = [];
  const act = (label, path, cls, done, body) => {
    const btn = el('button', { className: `btn ${cls}`, type: 'button', textContent: label, data: { key: path } });
    btn.addEventListener('click', async () => {
      if (path === 'redraft' && edits.has(key) && !confirm('Redraft and lose your edits to this proposal?')) return;
      for (const x of buttons) x.disabled = true;   // one decision at a time
      err.textContent = '';
      try {
        await api(`/api/bids/${b.id}/${path}`, { method: 'POST', body: body?.() });
      } catch (e) {
        err.textContent = e.message;
        for (const x of buttons) x.disabled = false;
        return;
      }
      edits.delete(key);
      toast(done);
      // Back to the list, so the next bid opens.
      if (location.hash === `#bids/${b.id}`) { selected = null; history.replaceState(null, '', '#bids'); }
      await reload();
    });
    buttons.push(btn);
    return btn;
  };

  const brief = el('div', { className: 'brief', textContent: briefs.get(t.url) ?? 'Loading…' });
  if (!briefs.has(t.url)) {
    api(`/api/tasks/${b.slug}`)
      .then(r => { briefs.set(t.url, r.task.description || 'No description.'); brief.textContent = briefs.get(t.url); })
      .catch(e => { brief.textContent = `Could not load the description: ${e.message}`; });
  }

  return [
    el('a', { className: 'btn ghost small back', href: '#bids' }, icon('back'), 'All bids'),
    el('div', {}, el('div', { className: 'card-head' }, bidStatus(b.status),
      el('a', { className: 'btn small', href: t.url, target: '_blank', rel: 'noopener', textContent: 'Open on Workana', data: { key: 'open' } })),
      el('h2', { textContent: t.title }),
      el('p', { className: 'muted', textContent: `${budget(t)} · for ${acc?.name || `${b.account_id} (deleted)`} · ${ago(b.created_at)}` })),
    el('div', { className: 'tags' }, [...clientFacts(t), ...(t.skills || []).slice(0, 8)].map(x => el('span', { className: 'tag', textContent: x }))),
    b.detail ? el('p', { className: `note ${STATUS[b.status]?.[1] === 'serious' ? 'warning' : STATUS[b.status]?.[1] || ''}` }, b.detail,
      ...(b.no_credit ? [' ', el('a', { href: BILLING, target: '_blank', rel: 'noopener', textContent: 'Open Billing' })] : [])) : null,
    a ? claudeSays(a) : null,
    el('details', { open: b.status === 'review' }, el('summary', { textContent: "Client's description" }), brief),
    el('label', {}, el('span', { className: 'lab' }, 'Proposal', chars), proposal),
    el('div', { className: 'money' },
      el('label', {}, t.isHourly ? 'Hourly rate' : 'Budget (your price)', amount),
      el('label', {}, 'Timeline (days)', days)),
    claudePlan(a),
    canSend && acc.test_mode ? el('p', { className: 'note info', textContent: `Test mode is on for ${acc.name}: the form will be filled in but not submitted.` }) : null,
    canSend && !acc.bidder_online ? el('p', { className: 'note warning', textContent: `${acc.name}'s browser is offline. If you press Send now, the bid waits until it is back online.` }) : null,
    el('div', { className: 'actions' }, err,
      can('canSkip', b.status) ? act('Skip', 'skip', 'danger', 'Skipped') : null,
      can('canRedraft', b.status) && acc ? act('Redraft', 'redraft', '', 'Claude is writing a new draft') : null,
      canSend ? act(acc.test_mode ? 'Send as test' : 'Send', 'approve', 'primary',
        acc.test_mode ? `Queued as a test in ${acc.name}'s browser` : `Queued to send from ${acc.name}`,
        () => ({ proposal: proposal.value, amount: Number(amount.value), days: Number(days.value) })) : null),
  ];
}

// ---------- tasks ----------

function renderTasks() {
  const q = $('#t-search').value.trim().toLowerCase(), accId = $('#t-account').value;
  const rows = state.tasks.filter(t => !q || [t.title, t.countryName, ...(t.skills || [])].join(' ').toLowerCase().includes(q));
  const bidFor = t => state.bids.find(b => b.slug === t.slug && b.account_id === accId);
  paint($('#t-list'), [q, accId, state.accounts.length, rows.map(t => [t.slug, t.bid_accounts, ago(t.received_at), bidFor(t)?.status])], () => {
    if (!rows.length) {
      return el('div', { className: 'card empty' },
        el('h3', { textContent: state.tasks.length ? 'No matching tasks' : 'No tasks yet' }),
        el('p', { textContent: state.tasks.length ? 'Try another search.' : 'Connect the monitor, and every new task it finds shows up here.' }),
        state.tasks.length ? null : el('a', { className: 'btn primary', href: '#setup', textContent: 'Connect the monitor' }));
    }
    return rows.map(t => el('article', { className: 'card task' },
      el('div', { className: 'grow' },
        el('h3', {}, el('a', { href: t.url, target: '_blank', rel: 'noopener', textContent: t.title })),
        el('p', { className: 'meta', textContent: [budget(t), ...clientFacts(t), ago(t.received_at)].join(' · ') }),
        el('div', { className: 'tags' }, (t.skills || []).slice(0, 8).map(s => el('span', { className: 'tag', textContent: s })))),
      taskAction(t, accId, bidFor(t))));
  });
}
for (const id of ['#t-search', '#t-account']) $(id).addEventListener('input', () => { if (state) renderTasks(); });

function taskAction(t, accId, bid) {
  if (!accId) return el('a', { className: 'btn small', href: '#accounts', textContent: 'Add an account first' });
  if (bid) return el('a', { className: 'btn small', href: `#bids/${bid.id}`, data: { key: `t-${t.slug}` } }, bidStatus(bid.status));
  if (t.bid_accounts.includes(accId)) return status('Already drafted');   // too old for the bid list
  const btn = el('button', { className: 'btn small', type: 'button', textContent: 'Draft with Claude', data: { key: `t-${t.slug}` } });
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      await api(`/api/tasks/${t.slug}/draft`, { method: 'POST', body: { account_id: accId } });
    } catch (e) { btn.disabled = false; return toast(e.message, true); }
    toast(`Claude is drafting this for ${nameOf(accId)}`);
    await reload();
  });
  return btn;
}

// ---------- clients ----------

let clientTab = '';        // a stage, 'due', or '' for all
let clientId = null;       // the client in the address: an id, 'new' or null
let clientLimit = 100;
let clientList = null;     // { rows, counts } from the server
let clientListKey = '';    // what the list was asked for, so it loads again only when that changes
let clientFull = null;     // the open client, with notes and the sent proposal
let clientFullKey = '';
let clientError = '';      // why the open client could not be loaded

const pad = n => String(n).padStart(2, '0');
const dateOf = ms => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const showDate = day => new Date(`${day}T12:00:00`).toLocaleDateString();
const isDue = c => c.follow_up && c.follow_up <= dateOf(Date.now()) && !['done', 'lost'].includes(c.stage);
const clientName = c => c.name || 'Name not shown';

function showStage(stage) {
  clientTab = stage;
  clientLimit = 100;
  $('#c-search').value = '';
  $('#c-account').value = '';
}

/** Loaded from the server, so search covers every client and not only the latest ones. */
async function loadClients() {
  const q = new URLSearchParams({
    q: $('#c-search').value.trim(), account: $('#c-account').value, stage: clientTab, limit: clientLimit, today: dateOf(Date.now()),
  });
  const key = `${q}|${state.versions.clients}`;
  if (key === clientListKey) return;
  clientListKey = key;
  try {
    const list = await api(`/api/clients?${q}`);
    if (key !== clientListKey) return;   // the filters changed while this was loading
    clientList = list;
  } catch (e) {
    if (key === clientListKey) clientListKey = '';   // try again on the next refresh
    return refreshFailed(e);
  }
  renderClients();
}

async function loadClient(id) {
  const key = `${id}|${state.versions.clients}`;
  if (key === clientFullKey) return;
  clientFullKey = key;
  clientError = '';
  try {
    const { client } = await api(`/api/clients/${id}`);
    if (key !== clientFullKey) return;
    clientFull = client;
  } catch (e) {
    if (key !== clientFullKey) return;
    clientError = e.message;
    // A missing client stays missing; anything else is tried again on the next refresh.
    if (e.message !== 'no such client') { clientFullKey = ''; return refreshFailed(e); }
  }
  renderClients();
}

function renderClients() {
  if ($('#v-clients').hidden) return;
  loadClients();
  if (!clientList) return;
  const { rows, counts } = clientList;
  const tabs = [['', 'All', counts.all], ['due', 'Follow-up due', counts.due],
    ...Object.entries(STAGE).map(([id, s]) => [id, s[0], counts[id] || 0])];
  paint($('#c-tabs'), [clientTab, tabs], () => tabs.map(([id, label, n]) =>
    el('button', { type: 'button', 'aria-pressed': String(id === clientTab), data: { key: `s-${id}` },
      onclick: () => {
        clientTab = id;
        clientLimit = 100;
        if (location.hash !== '#clients') location.hash = '#clients'; else renderClients();
      } },
      label, el('em', { textContent: n }))));

  const shown = clientId ?? (small.matches ? null : rows[0]?.id ?? null);
  $('#c-split').classList.toggle('open', clientId !== null);
  const total = clientTab ? counts[clientTab] || 0 : counts.all;
  const filtered = !!($('#c-search').value.trim() || $('#c-account').value || clientTab);

  paint($('#c-list'), [shown, total, filtered, rows.map(c => [c.id, c.updated_at, isDue(c), ago(c.contacted_at), nameOf(c.account_id)])], () => {
    if (!rows.length) {
      return el('div', { className: 'empty' },
        el('h3', { textContent: filtered ? 'No matching clients' : 'No clients yet' }),
        el('p', { textContent: filtered ? 'Try another tab, search or account.' : 'When a bid is sent, its client appears here. You can also add clients you already talk to.' }));
    }
    return [...rows.map(c => el('button', {
      type: 'button', className: 'item', 'aria-current': c.id === shown ? 'true' : null, data: { key: `c${c.id}` },
      onclick: () => { location.hash = `#clients/${c.id}`; } },
      el('b', { textContent: clientName(c) }),
      el('span', { className: 'line' }, el('span', { textContent: c.title || 'No project name' })),
      el('span', { className: 'line' }, status(...STAGE[c.stage]), el('span', { textContent: [c.account_id && nameOf(c.account_id), ago(c.contacted_at)].filter(Boolean).join(' · ') })),
      c.follow_up ? el('span', { className: 'line' }, isDue(c)
        ? status(`Follow-up due: ${showDate(c.follow_up)}`, 'serious') : el('span', { textContent: `Follow up ${showDate(c.follow_up)}` })) : null)),
    rows.length < total && clientLimit < 1000 ? el('button', { type: 'button', className: 'btn small more', data: { key: 'more' },
      textContent: `Show more (${rows.length} of ${total.toLocaleString()})`, onclick: () => { clientLimit = Math.min(1000, clientLimit + 200); renderClients(); } }) : null,
    rows.length < total && clientLimit >= 1000 ? el('p', { className: 'empty', textContent: 'Showing the first 1,000. Use search to find the others.' }) : null];
  });

  renderClient(shown);
}
let searchTimer;
$('#c-search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { clientLimit = 100; if (state) renderClients(); }, 250);
});
$('#c-account').addEventListener('input', () => { clientLimit = 100; if (state) renderClients(); });

function renderClient(id) {
  const box = $('#c-detail');
  const message = (title, text) => paint(box, [title, text], () => [
    el('a', { className: 'btn ghost small back', href: '#clients' }, icon('back'), 'All clients'),
    el('div', { className: 'empty' }, el('h3', { textContent: title }), text ? el('p', { textContent: text }) : null)]);
  if (id === null) return message('No client selected', 'Pick a client to see the proposal, stage, notes and follow-up date.');
  const accounts = state.accounts.map(a => [a.id, a.name]);
  if (id === 'new') {
    paint(box, ['new', accounts], () => buildClient({ id, stage: 'contacted', contacted_at: Date.now() }));
    return;
  }
  loadClient(id);
  if (clientError && clientFullKey.startsWith(`${id}|`)) return message('Could not open this client', clientError);
  if (clientFull?.id !== id) return message('Loading…', '');
  paint(box, [clientFull, accounts], () => buildClient(clientFull));
}

function buildClient(c) {
  const isNew = c.id === 'new', linked = !!c.bid_id;
  const base = { ...c, contacted_on: dateOf(c.contacted_at) };
  const val = { ...base, ...clientEdits.get(c.id) };
  const err = el('span', { className: 'error', role: 'alert' });
  const note = el('span', { className: 'muted', role: 'status', textContent: clientEdits.has(c.id) ? 'Unsaved changes' : '' });

  const bind = (k, input) => {
    input.dataset.key = `f-${k}`;
    input.addEventListener('input', () => {
      // Remember only real changes, so saving never puts back old values.
      const edit = { ...clientEdits.get(c.id), [k]: input.value };
      if (input.value === String(base[k] ?? '')) delete edit[k];
      if (Object.keys(edit).length) clientEdits.set(c.id, edit); else clientEdits.delete(c.id);
      note.textContent = clientEdits.has(c.id) ? 'Unsaved changes' : '';
      // Keep this client open, even if a new one arrives at the top of the list.
      if (clientId === null) { clientId = c.id; history.replaceState(null, '', `#clients/${c.id}`); }
    });
    return input;
  };
  const field = (label, k, props = {}) => el('label', {}, label, bind(k, el('input', { ...props, value: val[k] ?? '' })));
  const choice = (label, k, options) => {
    const box = el('select', {}, options.map(([value, text]) => el('option', { value, textContent: text })));
    box.value = val[k] ?? '';
    return el('label', {}, label, bind(k, box));
  };
  const accounts = [['', 'None'], ...state.accounts.map(a => [a.id, a.name])];
  if (c.account_id && !accounts.some(a => a[0] === c.account_id)) accounts.push([c.account_id, `${c.account_id} (deleted)`]);

  const save = el('button', { className: 'btn primary', type: 'submit', textContent: isNew ? 'Add client' : 'Save', data: { key: 'save' } });
  const remove = !isNew && !linked ? el('button', { className: 'btn danger', type: 'button', textContent: 'Delete', data: { key: 'delete' } }) : null;
  const fields = el('fieldset', { className: 'stack' },
    el('div', { className: 'pair' }, choice('Stage', 'stage', Object.entries(STAGE).map(([id, s]) => [id, s[0]])),
      field('Follow up on', 'follow_up', { type: 'date' })),
    el('label', {}, 'Notes', bind('notes', el('textarea', { rows: 6, value: val.notes ?? '', placeholder: 'What you talked about, what they need, what to do next' }))),
    el('div', { className: 'pair' }, field('Client name', 'name', { maxLength: 120 }), field('Country', 'country', { maxLength: 80 })),
    el('div', { className: 'pair' }, field(c.is_hourly ? 'Hourly rate' : 'Price', 'price', { type: 'number', min: 0, step: 'any' }),
      field('Timeline (days)', 'days', { type: 'number', min: 1, step: 1 })),
    // For a sent bid, these come from the bid itself.
    linked ? null : [
      field('Project', 'title', { maxLength: 300 }),
      field('Link', 'url', { type: 'url', maxLength: 500, placeholder: 'https://www.workana.com/…' }),
      el('div', { className: 'pair' }, choice('Account', 'account_id', accounts),
        field('First contact', 'contacted_on', { type: 'date', required: true })),
    ]);

  const form = el('form', { className: 'stack', noValidate: true }, fields,
    el('div', { className: 'actions' }, err, remove, note, save));
  form.addEventListener('submit', async e => {
    e.preventDefault();
    err.textContent = '';
    const bad = [...form.elements].find(x => x.willValidate && !x.checkValidity());
    if (bad) {
      err.textContent = `${bad.closest('label')?.firstChild.textContent || 'A field'}: ${bad.validationMessage}`;
      return bad.focus();
    }
    const { contacted_on: on, ...body } = clientEdits.get(c.id) || {};
    if (on) body.contacted_at = new Date(`${on}T12:00:00`).getTime();
    if (!isNew && !Object.keys(body).length) { note.textContent = 'Nothing to save'; return; }
    fields.disabled = save.disabled = true;   // no typing that this save would miss
    if (remove) remove.disabled = true;
    try {
      const r = await api(isNew ? '/api/clients' : `/api/clients/${c.id}`, { method: isNew ? 'POST' : 'PATCH', body });
      clientEdits.delete(c.id);
      clientFull = r.client;
      clientFullKey = '';
      toast(isNew ? 'Client added' : 'Client saved');
      if (isNew) {
        painted.delete($('#c-detail'));   // the next new client starts empty
        if (location.hash === '#clients/new') location.hash = `#clients/${r.client.id}`;
      } else {
        renderClients();
      }
    } catch (e2) {
      err.textContent = e2.message;
      return;
    } finally {
      fields.disabled = save.disabled = false;
      if (remove) remove.disabled = false;
    }
    await reload();
  });
  remove?.addEventListener('click', async () => {
    if (!confirm(`Delete ${clientName(c)} and the notes?`)) return;
    try { await api(`/api/clients/${c.id}`, { method: 'DELETE' }); } catch (e) { err.textContent = e.message; return; }
    clientEdits.delete(c.id);
    toast('Client deleted');
    if (clientId === c.id) location.hash = '#clients';
    await reload();
  });

  return [
    el('a', { className: 'btn ghost small back', href: '#clients' }, icon('back'), 'All clients'),
    isNew ? el('h2', { textContent: 'Add client' }) : el('div', {},
      el('div', { className: 'card-head' }, status(...STAGE[c.stage]),
        c.url ? el('a', { className: 'btn small', href: c.url, target: '_blank', rel: 'noopener', textContent: linked ? 'Open on Workana' : 'Open link', data: { key: 'open' } }) : null),
      el('h2', { textContent: clientName(c) }),
      el('p', { className: 'muted', textContent: [c.title, c.account_id && `from ${nameOf(c.account_id)}`, `contacted ${new Date(c.contacted_at).toLocaleDateString()}`].filter(Boolean).join(' · ') })),
    c.proposal ? el('details', {}, el('summary', { textContent: 'Proposal you sent' }), el('div', { className: 'brief', textContent: c.proposal })) : null,
    form,
  ];
}

// ---------- prompt ----------

const EXAMPLE = `WHO I AM
I am a [your job, e.g. full-stack developer] with [number] years of experience.
Skills: [list your real skills].
Languages: [e.g. Spanish, Portuguese, English].

WHICH TASKS TO TAKE
- Take: [the work you want].
- Skip: [the work you don't want, or budgets below a certain amount].

HOW TO WRITE
- Write in the client's language. Sound friendly, direct and professional.
- Start with the client's real problem, not with my name.
- Say how I would do it in 3-5 short steps.
- Never claim experience I have not listed above.
- End with one useful question about the project.
- Keep it under [number] characters.

BUDGET
- My hourly rate is [amount and currency].
- Fixed price: estimate the hours and multiply by my rate. Stay inside the client's budget if you can.
- My minimum price is [amount and currency].

TIMELINE
- Split the work into steps, including testing and changes.
- Add about 20% extra time.`;

const tries = new Map();   // account id -> { busy, error, result, slug, title, budget, isHourly }
const promptOf = a => promptEdits.get(a.id) ?? a.prompt;
const currentAccount = () => state?.accounts.find(a => a.id === $('#p-account').value);

function renderPrompt() {
  const acc = currentAccount();
  $('#p-none').hidden = !!acc;
  $('#p-body').hidden = !acc;
  $('#p-account').hidden = !acc;
  if (!acc) return;

  const text = $('#p-text'), want = promptOf(acc);
  if (text.value !== want) text.value = want;
  $('#p-count').textContent = `${want.length.toLocaleString()} of 20,000 characters`;
  $('#p-saved').textContent = promptEdits.has(acc.id) ? 'Unsaved changes' : acc.prompt.trim() ? 'Saved' : 'No prompt yet';

  const box = $('#p-task'), had = box.options.length > 0, cur = box.value;
  paint(box, state.tasks.map(t => [t.slug, t.title]), () => [
    ...state.tasks.map(t => el('option', { value: t.slug, textContent: t.title })),
    el('option', { value: '', textContent: "A client's post I paste" }),
  ]);
  if (had && [...box.options].some(o => o.value === cur)) box.value = cur;
  $('#p-post-label').hidden = box.value !== '';

  const t = tries.get(acc.id);
  $('#p-try').disabled = !!t?.busy;
  $('#p-try').textContent = t?.busy ? 'Claude is writing…' : 'Try prompt';
  $('#p-error').textContent = t?.error || '';
  const bid = t?.slug ? state.bids.find(b => b.slug === t.slug && b.account_id === acc.id) : null;
  paint($('#p-result'), [acc.id, t?.result, t?.title, bid?.id, bid?.status], () => (t?.result ? buildResult(acc, t, bid) : null));
}

function buildResult(acc, t, bid) {
  const r = t.result, ok = r.verdict !== 'skip' && !!r.proposal;
  const replace = !bid || ['review', 'skipped', 'error'].includes(bid.status);
  const use = el('button', { type: 'button', className: 'btn primary', textContent: 'Use as draft', data: { key: 'use' } });
  use.addEventListener('click', async () => {
    if (bid?.status === 'review' && !confirm('This task already has a draft. Replace it with this result?')) return;
    use.disabled = true;
    let made;
    try {
      made = (await api('/api/prompt/use', { method: 'POST', body: { account_id: acc.id, slug: t.slug, result: r } })).bid;
    } catch (e) { use.disabled = false; return toast(e.message, true); }
    toast('Draft ready. Check it, then press Send.');
    await reload();
    location.hash = `#bids/${made.id}`;
  });
  return [
    el('h3', { textContent: `Result for: ${t.title}` }),
    claudeSays(r),
    ok ? [
      el('div', { className: 'claude' }, el('dl', { style: 'margin:0' },
        el('div', {}, el('dt', { textContent: t.isHourly ? 'Hourly rate' : 'Budget (your price)' }), el('dd', { textContent: r.amount.toLocaleString() })),
        t.budget ? el('div', {}, el('dt', { textContent: "Client's budget" }), el('dd', { textContent: t.budget })) : null,
        el('div', {}, el('dt', { textContent: 'Timeline' }), el('dd', { textContent: plural(r.delivery_days, 'day') })))),
      claudePlan(r),
      el('h3', { textContent: 'Proposal' }),
      el('div', { className: 'brief full', textContent: r.proposal }),
      el('div', { className: 'btns' },
        t.slug && replace ? use : null,
        el('button', { type: 'button', className: 'btn', textContent: 'Copy proposal', data: { key: 'copy' }, onclick: () => copy(r.proposal, 'Proposal') }),
        bid ? el('a', { className: 'btn', href: `#bids/${bid.id}`, textContent: 'Open the current bid', data: { key: 'bid' } }) : null),
      el('p', { className: 'muted', textContent: !t.slug ? "A pasted post can't be sent from here. Copy the proposal, or pick a task from the list to send it."
        : replace ? 'If you agree with the result, press Use as draft. It opens under Bids, where you can edit and send it.'
          : 'This account already has a bid for this task.' }),
    ] : el('p', { className: 'muted', textContent: 'Claude would skip this one, so there is no proposal to send. If you disagree, change your prompt and try again.' }),
  ];
}

$('#p-account').addEventListener('input', () => { if (state) renderPrompt(); });
$('#p-task').addEventListener('input', () => { if (state) renderPrompt(); });
$('#p-text').addEventListener('input', () => {
  const acc = currentAccount();
  if (!acc) return;
  if ($('#p-text').value === acc.prompt) promptEdits.delete(acc.id); else promptEdits.set(acc.id, $('#p-text').value);
  renderPrompt();
});
$('#p-example').addEventListener('click', () => {
  const acc = currentAccount();
  if (promptOf(acc).trim() && !confirm('Replace your prompt with the example?')) return;
  promptEdits.set(acc.id, EXAMPLE);
  renderPrompt();
  $('#p-text').focus();
  toast('Now replace each part in [brackets] with your own details.');
});
$('#p-form').addEventListener('submit', async e => {
  e.preventDefault();
  const acc = currentAccount(), prompt = promptOf(acc), btn = e.submitter;
  if (btn) btn.disabled = true;
  try {
    await api(`/api/accounts/${acc.id}`, { method: 'PATCH', body: { prompt } });
  } catch (err) {
    return toast(`Not saved: ${err.message}`, true);
  } finally {
    if (btn) btn.disabled = false;
  }
  // Text typed while this was saving stays unsaved.
  if (promptEdits.get(acc.id) === prompt) promptEdits.delete(acc.id);
  const now = state.accounts.find(a => a.id === acc.id);
  if (now) now.prompt = prompt;
  toast('Prompt saved. New drafts will use it. For a draft you already have, press Redraft.');
  await reload();
});
$('#p-try').addEventListener('click', async () => {
  const acc = currentAccount(), slug = $('#p-task').value, post = slug ? '' : $('#p-post').value.trim();
  const before = tries.get(acc.id);
  if (!slug && !post) {
    tries.set(acc.id, { ...before, error: "Paste the client's post first." });
    renderPrompt();
    return $('#p-post').focus();
  }
  const task = state.tasks.find(t => t.slug === slug);
  tries.set(acc.id, { busy: true });
  renderPrompt();
  try {
    const { result } = await api('/api/prompt/try', { method: 'POST', body: { account_id: acc.id, prompt: promptOf(acc), slug, post } });
    tries.set(acc.id, { result, slug, title: task?.title || 'Pasted post', budget: task?.budget, isHourly: task?.isHourly });
  } catch (e) {
    tries.set(acc.id, { ...before, busy: false, error: e.message });
  }
  renderPrompt();
});

// ---------- accounts ----------

const FIELDS = ['name', 'gap_sec', 'profile', 'samples'];
const CHECKS = ['bid_mode', 'test_mode'];

function renderAccounts() {
  const box = $('#accounts');
  const existing = new Map([...box.children].map(n => [n.dataset.id, n]));
  const ids = new Set(state.accounts.map(a => a.id));
  for (const [id, node] of existing) if (!ids.has(id)) { node.remove(); dirty.delete(id); }
  $('#accounts-empty').hidden = ids.size > 0;

  for (const a of state.accounts) {
    let form = existing.get(a.id);
    if (!form) {
      form = $('#account-tpl').content.firstElementChild.cloneNode(true);
      form.dataset.id = a.id;
      wireAccount(form);
      box.append(form);
      fillAccount(form, a);
    } else if (!dirty.has(a.id) && !form.contains(document.activeElement)) {
      fillAccount(form, a);
    }
    // These are always kept up to date.
    form.querySelector('.avatar').textContent = initial(a.name);
    const online = form.querySelector('.online');
    online.textContent = a.bidder_online ? 'Browser online' : 'Browser offline';
    online.className = `online st ${a.bidder_online ? 'good' : ''}`;
    form.querySelector('.stats').textContent =
      `${a.sent_today} sent today · ${a.last_seen_at ? `browser last seen ${ago(a.last_seen_at)}` : 'browser not connected yet'}`;
    showToken(form);
    const f = form.querySelector('.fields');
    f.hidden = !a.last_fields;
    if (a.last_fields) f.querySelector('pre').textContent = JSON.stringify(a.last_fields, null, 2);
  }
}

const accountOf = form => state.accounts.find(a => a.id === form.dataset.id);
function showToken(form) {
  const shown = form.dataset.show === '1';
  form.querySelector('.tok').textContent = shown ? accountOf(form).token : '••••••••••••••••';
  form.querySelector('[data-act=show]').textContent = shown ? 'Hide' : 'Show';
}

function fillAccount(form, a) {
  for (const k of FIELDS) if (form.elements[k].value !== String(a[k] ?? '')) form.elements[k].value = a[k] ?? '';
  for (const k of CHECKS) form.elements[k].checked = !!a[k];
  dirty.delete(a.id);
}

function wireAccount(form) {
  const id = form.dataset.id;
  const note = t => { form.querySelector('.saved').textContent = t; };
  let version = 0;   // counts edits, so text typed while a save is running stays "unsaved"
  form.addEventListener('input', e => {
    if (CHECKS.includes(e.target.name)) return;
    version++;
    dirty.add(id);
    note('Unsaved changes');
  });

  // Switches save at once: they are what you flip on the way out the door.
  for (const k of CHECKS) {
    const box = form.elements[k];
    box.addEventListener('change', async () => {
      const on = box.checked;
      if (k === 'test_mode' && !on && !confirm('Turn test mode off? From now on, pressing Send really submits the bid on Workana.')) {
        box.checked = true;
        return;
      }
      try {
        await api(`/api/accounts/${id}`, { method: 'PATCH', body: { [k]: on } });
      } catch (e) { box.checked = !on; return toast(e.message, true); }
      toast(`${k === 'bid_mode' ? 'Bid mode' : 'Test mode'} ${on ? 'on' : 'off'}`);
      await reload();
    });
  }

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const saving = version;
    try {
      await api(`/api/accounts/${id}`, { method: 'PATCH', body: Object.fromEntries(FIELDS.map(k => [k, form.elements[k].value])) });
    } catch (err) { return note(`Not saved: ${err.message}`); }
    if (version === saving) { dirty.delete(id); note('Saved'); }
    toast('Account saved');
    await reload();
  });

  form.addEventListener('click', async e => {
    const act = e.target.dataset?.act;
    if (act === 'prompt') {
      $('#p-account').value = id;
      location.hash = '#prompt';
    } else if (act === 'show') {
      form.dataset.show = form.dataset.show === '1' ? '' : '1';
      showToken(form);
    } else if (act === 'copy') {
      await copy(accountOf(form).token, 'Bidder token');
    } else if (act === 'rotate') {
      if (!confirm('Make a new bidder token? The browser using the old one stops until you paste in the new one.')) return;
      try { await api(`/api/accounts/${id}/token`, { method: 'POST' }); } catch (err) { return toast(err.message, true); }
      toast('New token made');
      await reload();
    } else if (act === 'delete') {
      if (!confirm(`Delete "${accountOf(form).name}"? Its bid history stays, but it gets no new drafts.`)) return;
      try { await api(`/api/accounts/${id}`, { method: 'DELETE' }); } catch (err) { return toast(err.message, true); }
      toast('Account deleted');
      await reload();
    }
  });
}

$('#add-account').addEventListener('submit', async e => {
  e.preventDefault();
  const name = $('#new-name').value.trim();
  if (!name) return;
  const btn = e.submitter;
  if (btn) btn.disabled = true;   // a double click must not add it twice
  try {
    const { account } = await api('/api/accounts', { method: 'POST', body: { name } });
    $('#new-name').value = '';
    toast(`${account.name} added. Press Edit prompt to write its prompt.`);
    await reload();
    [...$('#accounts').children].find(f => f.dataset.id === account.id)?.querySelector('[data-act=prompt]').focus();
  } catch (err) {
    toast(err.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
});

window.addEventListener('beforeunload', e => { if (dirty.size || edits.size || promptEdits.size || clientEdits.size) e.preventDefault(); });

// ---------- setup ----------

function renderSetup() {
  const mon = monitorState();
  const online = state.accounts.filter(a => a.bidder_online).length;
  const address = key => el('div', { className: 'copy' }, el('code', { textContent: ORIGIN }),
    el('button', { type: 'button', className: 'btn small', textContent: 'Copy', data: { key }, onclick: () => copy(ORIGIN, 'Address') }));
  const card = (title, st, text, ...steps) => el('div', { className: 'card' },
    el('div', { className: 'card-head' }, el('h2', { textContent: title }), st),
    el('p', { className: 'muted', style: 'margin-bottom:12px', textContent: text }),
    el('ol', {}, steps.map(s => el('li', {}, s))));

  paint($('#setup'), [mon, online, state.accounts.length, state.claude], () => [
    card('1. Monitor', status(mon.text, mon.tone), 'Runs in the clean Chrome on your VPS. It finds new tasks and sends them here.',
      ['In chrome://extensions, reload Task_monitoring, then open its Options.'],
      ['Under Bid backend, enter this address:', address('addr1')],
      ['Enter the MONITOR_TOKEN from your Vercel settings, then press Save & test. This page should show it as connected within seconds.'],
      ['Tick Send new tasks to the backend.']),
    card('2. Bidder', status(state.accounts.length ? `${online} of ${state.accounts.length} online` : 'No accounts yet', online ? 'good' : ''),
      "Runs in each account's own browser, logged in to Workana.",
      ['Add the account on the ', el('a', { href: '#accounts', textContent: 'Accounts' }), ' page and copy its Bidder token.'],
      ['In chrome://extensions, turn on Developer mode, press Load unpacked and choose the bidder folder.'],
      ["Click the extension's icon and enter this address:", address('addr2')],
      ["Enter that account's Bidder token and press Save & test. Keep the browser open."]),
    card('3. Claude', status(state.claude.configured ? 'Key set' : 'Key missing', state.claude.configured ? 'good' : 'critical'),
      `Checks each task and writes the proposal. Model: ${state.claude.model}.`,
      ['The key is ANTHROPIC_API_KEY, under Settings → Environment Variables in Vercel.'],
      ['After changing any variable in Vercel, redeploy.'],
      ['If a draft fails, its bid shows Draft error and the reason.']),
    card('How sending works', null, 'Nothing is sent until you press Send.',
      ["After you press Send, the bid goes out from that account's own browser."],
      ["Bids go out one at a time for each account, with at least that account's minimum gap between them."],
      ['If Workana shows a captcha, a Cloudflare check or a login page, the bidder stops and leaves the tab open. The bid shows as Blocked.'],
      ['In test mode, the form is filled in but not submitted.']),
  ]);
}

// ---------- alerts and theme ----------

let seenReview = null;   // ids already in review at the last refresh
function alertNewDrafts() {
  const waiting = state.bids.filter(b => b.status === 'review');
  const fresh = seenReview ? waiting.filter(b => !seenReview.has(b.id)) : [];
  seenReview = new Set(waiting.map(b => b.id));
  if (!fresh.length || !$('#notify').checked) return;
  try {
    if ('Notification' in window && Notification.permission === 'granted') {
      const n = new Notification(fresh.length === 1 ? 'New draft to review' : `${fresh.length} new drafts to review`,
        { body: fresh.slice(0, 3).map(b => `${nameOf(b.account_id)}: ${b.task.title}`).join('\n'), tag: 'bid-desk' });
      n.onclick = () => { window.focus(); location.hash = `#bids/${fresh[0].id}`; n.close(); };
    }
  } catch { /* phones without page notifications: the title count still shows it */ }
  try { navigator.vibrate?.(200); } catch { /* not supported */ }
}
$('#notify').checked = localStorage.getItem('bid-desk-notify') === '1';
$('#notify').addEventListener('change', async () => {
  const on = $('#notify').checked;
  localStorage.setItem('bid-desk-notify', on ? '1' : '0');
  if (!on) return;
  if (!('Notification' in window)) return toast('This browser has no page notifications. Watch the number in the tab title instead.', true);
  if (Notification.permission === 'default') await Notification.requestPermission();
  if (Notification.permission !== 'granted') toast('Notifications are blocked. Allow them for this site in your browser settings.', true);
});
$('#theme').addEventListener('click', () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  localStorage.setItem('bid-desk-theme', root.dataset.theme);
});

// ---------- refresh loop ----------

let latest = 0;   // only the newest request may update the page
async function refresh(first = false) {
  const mine = ++latest;
  lastRefresh = Date.now();
  // Local midnight, so "today" follows your clock, not the server's.
  const q = new URLSearchParams({ day: new Date().setHours(0, 0, 0, 0), today: dateOf(Date.now()) });
  if (state && !first) {
    const v = state.versions;
    for (const [k, value] of [['bv', v.bids], ['av', v.accounts], ['tv', v.tasks], ['sv', v.stats]]) q.set(k, value);
  }
  const next = await api(`/api/state?${q}`);
  if (mine !== latest) return;
  // Lists that were not sent back are unchanged: keep the ones we have.
  for (const k of ['bids', 'accounts', 'tasks', 'stats']) next[k] ??= state[k];
  const live = Object.fromEntries(next.live.map(l => [l.id, l]));
  next.accounts = next.accounts.map(a => ({ ...a, ...live[a.id] }));
  const opening = !state;
  state = next;
  $('#offline').hidden = true;
  alertNewDrafts();
  if (opening) route(); else render();
}
function refreshFailed(e) {
  if (e.message === 'unauthorized') return;
  $('#offline').textContent = `Can't reach the server (${e.message}). Showing the last data; trying again.`;
  $('#offline').hidden = false;
}

// Every 10 s while the page is visible, every 60 s in the background (so alerts still arrive).
setInterval(() => {
  if ($('#app').hidden) return;
  const every = document.visibilityState === 'visible' ? 10000 : 60000;
  if (Date.now() - lastRefresh >= every - 200) reload();
}, 5000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !$('#app').hidden) reload();
});

route();
if (token) start(); else showLogin();

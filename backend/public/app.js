const $ = s => document.querySelector(s);
// The saved names still start with "bid-desk", so existing browsers stay signed in and keep their settings.
const TOKEN_KEY = 'bid-desk-admin-token';
const SEEN = { tasks: 'task-desk-seen-at', signins: 'task-desk-signins-seen-at' };
const ORIGIN = location.origin;

let token = localStorage.getItem(TOKEN_KEY) || '';
let state = null;
let lastRefresh = 0;
const dirty = new Set();        // account ids with unsaved edits (a refresh does not overwrite them)
const clientEdits = new Map();  // client id or 'new' -> only the fields you changed
const watchEdits = new Map();   // account id -> only the Client Watcher settings you changed
const codes = new Map();        // account id -> its new connection code, shown until the browser connects
const briefs = new Map();       // slug -> task description, loaded when you open it
const openBriefs = new Set();   // slugs whose description is open, so a refresh does not close it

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
const status = (text, tone = '') => el('span', { className: `st ${tone}`, textContent: text });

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

const STAGE = {
  contacted: ['Contacted', 'info'], replied: ['Replied', 'warning'], talking: ['In talks', 'info'],
  won: ['Won', 'good'], done: ['Finished', 'good'], lost: ['Lost', ''],
};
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
  location.reload();   // also clears everything held in memory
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

const VIEWS = ['overview', 'tasks', 'signins', 'clients', 'accounts', 'setup'];
function route() {
  const [name, arg] = location.hash.slice(1).split('/');
  const view = VIEWS.includes(name) ? name : 'overview';
  for (const v of VIEWS) $(`#v-${v}`).hidden = v !== view;
  for (const a of document.querySelectorAll('#nav a')) {
    if (a.hash === `#${view}`) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  if (view === 'clients') clientId = arg === 'new' ? 'new' : Number(arg) || null;
  if (state) render();
}
window.addEventListener('hashchange', () => { hideTip(); route(); window.scrollTo(0, 0); });

function render() {
  markSeen();
  renderFrame();
  renderOverview();
  renderTasks();
  renderSignins();
  renderClients();
  renderAccounts();
  renderSetup();
}

/** Tasks or sign-ins that arrived since you last looked at their page in this browser. */
const unseen = kind => state[kind].filter(r => r.received_at > Number(localStorage.getItem(SEEN[kind]))).length;
function markSeen() {
  for (const [kind, key] of Object.entries(SEEN)) {
    const looking = !$(`#v-${kind}`).hidden && document.visibilityState === 'visible';
    // The first time, nothing counts as new.
    if (looking || localStorage.getItem(key) === null) {
      localStorage.setItem(key, state[kind].reduce((max, r) => Math.max(max, r.received_at), 0));
    }
  }
}

function renderFrame() {
  let n = 0;
  for (const [kind, id, word] of [['tasks', '#nav-new', 'new task'], ['signins', '#nav-signins', 'new sign-in']]) {
    const count = unseen(kind);
    n += count;
    $(id).hidden = !count;
    $(id).textContent = count;
    $(id).setAttribute('aria-label', plural(count, word));
  }
  document.title = n ? `(${n}) Task desk` : 'Task desk';

  const due = state.clients.due;
  $('#nav-due').hidden = !due;
  $('#nav-due').textContent = due;
  $('#nav-due').setAttribute('aria-label', `${plural(due, 'follow-up')} due`);

  const mon = monitorState();
  const watch = state.accounts.filter(a => watcherOf(a.id)).map(a => [a.name, watchInfo(watcherOf(a.id))]);
  paint($('#health'), [mon, watch], () => [status(mon.text, mon.tone),
    ...watch.map(([name, w]) => status(`${name}: ${w.text}`, w.tone))]);

  const box = $('#c-account'), cur = box.value;
  paint(box, state.accounts.map(a => [a.id, a.name]), () => [
    el('option', { value: '', textContent: 'All accounts' }),
    ...state.accounts.map(a => el('option', { value: a.id, textContent: a.name })),
  ]);
  if ([...box.options].some(o => o.value === cur)) box.value = cur;
}

function monitorState() {
  const { seen_at: seen, last_intake_at: last } = state.monitor;
  // The monitor only calls in when it finds tasks, so silence is not proof that it is off.
  if (last) return { text: `Last new task ${ago(last)}`, tone: Date.now() - last < 3 * 3600_000 ? 'good' : 'warning', ok: true };
  if (seen) return { text: 'Monitor connected, no tasks yet', tone: 'good', ok: true };
  return { text: 'Monitor not connected', tone: 'warning', ok: false };
}

const watcherOf = id => state.watchers.find(w => w.account_id === id);

/** What one Client Watcher is doing. `down` means it should be checking and is not. */
function watchInfo(w) {
  if (!w) return { text: 'Not connected', tone: '' };
  if (!w.seen_at) return { text: 'Waiting for the browser to connect', tone: 'warning' };
  // It reports every minute while that browser is open.
  if (Date.now() - w.seen_at > 5 * 60_000) return { text: `No contact, last ${ago(w.seen_at)}`, tone: 'critical', down: true };
  const s = w.status;
  if (s?.state === 'off') return { text: 'Switched off', tone: '' };
  if (s?.state === 'quiet') return { text: `Quiet hours until ${w.settings.quietEnd}`, tone: 'info' };
  if (s?.state === 'stale') return { text: 'Not checking: no working inbox tab', tone: 'critical', down: true };
  if (s) return { text: `Watching ${plural(s.total, 'conversation')}`, tone: 'good', ok: true };
  return { text: 'Connected, starting', tone: 'warning' };
}
/** Clients seen online at the last check. Empty when that answer is out of date. */
const onlineFor = w => (watchInfo(w).ok ? w.status.online : []);

// ---------- overview ----------

function renderOverview() {
  $('#today').textContent = new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });

  const C = state.clients;
  const steps = [
    [monitorState().ok, 'Connect the monitor', 'It sends new Workana tasks here.', '#setup', 'Connect'],
    [state.accounts.length > 0, 'Add your first account', 'A name for each Workana account, so you know which one each client belongs to.', '#accounts', 'Add account'],
    [state.watchers.some(w => w.seen_at), 'Connect Client Watcher', 'It tells you here when a client signs in.', '#accounts', 'Connect'],
    [C.all > 0, 'Add your first client', 'Keep notes, a stage and a follow-up date for each one.', '#clients/new', 'Add client'],
  ];
  const done = steps.filter(s => s[0]).length, next = steps.findIndex(s => !s[0]);
  paint($('#checklist'), steps, () => (done === steps.length ? null : el('div', { className: 'card' },
    el('div', { className: 'card-head' }, el('h2', { textContent: 'Get started' }),
      el('span', { className: 'muted', textContent: `${done} of ${steps.length} done` })),
    el('div', { className: 'steps-bar', 'aria-hidden': 'true' }, el('i', { style: `width:${done / steps.length * 100}%` })),
    el('ol', { className: 'steps' }, steps.map(([ok, title, text, href, label], i) =>
      el('li', { className: ok ? 'done' : '' },
        el('span', { className: 'tick', role: 'img', 'aria-label': ok ? 'Done' : 'To do' }, ok ? icon('check') : String(i + 1)),
        el('div', { className: 'grow' }, el('b', { textContent: title }), ok ? null : el('p', { textContent: text })),
        ok ? null : el('a', { className: `btn small${i === next ? ' primary' : ''}`, href, textContent: label, data: { key: `step${i}` } })))))));

  const today = state.stats.at(-1), online = state.watchers.flatMap(onlineFor);
  const active = C.all - (C.done || 0) - (C.lost || 0);
  const tiles = [
    ['New tasks today', today.tasks, state.monitor.last_intake_at ? `Last one ${ago(state.monitor.last_intake_at)}` : 'None received yet', '#tasks'],
    ['Clients online', online.length, online.length ? online.slice(0, 3).join(', ') + (online.length > 3 ? '…' : '') : 'At the last check', '#signins'],
    ['Active clients', active, `${C.all.toLocaleString()} in total`, '#clients'],
    ['Follow-ups due', C.due, C.due ? 'Open the list' : 'Nothing due', '#clients', C.due > 0],
  ];
  paint($('#tiles'), tiles, () => tiles.map(([label, value, sub, href, hot], i) =>
    el('a', { className: `card tile${hot ? ' hot' : ''}`, href, data: { key: `tile${i}` }, onclick: () => { if (i > 1) showStage(i === 3 ? 'due' : ''); } },
      el('span', { textContent: label }), el('strong', { textContent: value.toLocaleString() }), el('small', { textContent: sub }))));

  const recent = state.signins.slice(0, 6);
  paint($('#recent'), recent.map(s => [keyOf(s), nameOf(s.account_id), ago(s.at)]), () => [
    el('div', { className: 'card-head' }, el('h2', { textContent: 'Latest sign-ins' }),
      recent.length ? el('a', { href: '#signins', textContent: 'See all', data: { key: 'all-signins' } }) : null),
    ...(recent.length ? recent.map(s => el('div', { className: 'row' },
      el('div', { className: 'grow' }, el('b', { textContent: s.name }),
        el('small', { textContent: [s.project, nameOf(s.account_id), ago(s.at)].filter(Boolean).join(' · ') }))))
      : [el('div', { className: 'empty' }, el('h3', { textContent: 'No sign-ins yet' }),
        el('p', { textContent: 'Client sign-ins from Client Watcher show up here.' }))]),
  ]);

  const top = state.tasks.slice(0, 6);
  paint($('#latest'), top.map(t => [t.slug, ago(t.received_at)]), () => [
    el('div', { className: 'card-head' }, el('h2', { textContent: 'Latest tasks' }),
      top.length ? el('a', { href: '#tasks', textContent: 'See all', data: { key: 'all' } }) : null),
    ...(top.length ? top.map(t => el('a', { className: 'row', href: t.url, target: '_blank', rel: 'noopener', data: { key: `task-${t.slug}` } },
      el('div', { className: 'grow' }, el('b', { textContent: t.title }),
        el('small', { textContent: [budget(t), t.client, t.countryName, ago(t.received_at)].filter(Boolean).join(' · ') })),
      icon('link'))) : [el('div', { className: 'empty' }, el('h3', { textContent: 'No tasks yet' }),
      el('p', { textContent: 'New tasks from your monitor show up here.' }))]),
  ]);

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
    barChart('New clients per day', state.stats.map(d => [d.day, d.clients]), 'client'),
  ]);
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

// ---------- tasks ----------

function renderTasks() {
  const q = $('#t-search').value.trim().toLowerCase();
  const rows = state.tasks.filter(t => !q || [t.title, t.client, t.countryName, ...(t.skills || [])].join(' ').toLowerCase().includes(q));
  paint($('#t-list'), [q, state.tasks.length > 0, rows.map(t => [t.slug, ago(t.received_at)])], () => {
    if (!rows.length) {
      return el('div', { className: 'card empty' },
        el('h3', { textContent: state.tasks.length ? 'No matching tasks' : 'No tasks yet' }),
        el('p', { textContent: state.tasks.length ? 'Try another search.' : 'Connect the monitor, and every new task it finds shows up here.' }),
        state.tasks.length ? null : el('a', { className: 'btn primary', href: '#setup', textContent: 'Connect the monitor' }));
    }
    return rows.map(t => el('article', { className: 'card task' },
      el('div', { className: 'grow' },
        el('h3', {}, el('a', { href: t.url, target: '_blank', rel: 'noopener', textContent: t.title, data: { key: `open-${t.slug}` } })),
        el('p', { className: 'meta', textContent: [budget(t), ...clientFacts(t), ago(t.received_at)].join(' · ') }),
        el('div', { className: 'tags' }, (t.skills || []).slice(0, 8).map(s => el('span', { className: 'tag', textContent: s }))),
        description(t)),
      el('button', { className: 'btn small', type: 'button', textContent: 'Add to clients', data: { key: `add-${t.slug}` },
        onclick: () => addToClients({ name: t.client, country: t.countryName, title: t.title, url: t.url }) })));
  });
}
$('#t-search').addEventListener('input', () => { if (state) renderTasks(); });

/** The client's description, loaded the first time it is opened. */
function description(t) {
  const text = el('div', { className: 'brief', textContent: briefs.get(t.slug) ?? 'Loading…' });
  const box = el('details', { open: openBriefs.has(t.slug) }, el('summary', { textContent: "Client's description", data: { key: `brief-${t.slug}` } }), text);
  const load = async () => {
    if (briefs.has(t.slug)) return;
    try {
      briefs.set(t.slug, (await api(`/api/tasks/${t.slug}`)).task.description || 'No description.');
      text.textContent = briefs.get(t.slug);
    } catch (e) { text.textContent = `Could not load the description: ${e.message}`; }
  };
  box.addEventListener('toggle', () => {
    if (!box.open) return openBriefs.delete(t.slug);
    openBriefs.add(t.slug);
    load();
  });
  return box;
}

/** Open the Add client form with what is known. Nothing is saved until you press Add client. */
function addToClients(known) {
  if (clientEdits.has('new') && !confirm('You have an unsaved new client. Replace it with this one?')) return;
  clientEdits.set('new', Object.fromEntries(Object.entries(known).filter(([, v]) => v)));
  painted.delete($('#c-detail'));
  location.hash = '#clients/new';
}

// ---------- sign-ins ----------

const keyOf = s => `${s.account_id}/${s.id}`;
const timeOf = ms => new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function renderSignins() {
  const cards = state.accounts.map(a => [a, watcherOf(a.id)]).filter(([, w]) => w);
  paint($('#s-watchers'), cards.map(([a, w]) => [a.id, a.name, watchInfo(w), onlineFor(w), lastCheck(w), checkNote(w)]), () => cards.map(([a, w]) => {
    const info = watchInfo(w), online = onlineFor(w);
    return el('div', { className: 'card' },
      el('div', { className: 'card-head' }, el('h2', { textContent: a.name }), checkButton(a.id, w, 's')),
      status(info.text, info.tone),
      info.ok ? el('p', { textContent: online.length ? `Online: ${online.join(', ')}` : 'Nobody online at the last check' }) : null,
      el('p', { className: 'muted', textContent: checkNote(w) || lastCheck(w) }));
  }));

  const q = $('#s-search').value.trim().toLowerCase();
  const rows = state.signins.filter(s => !q || [s.name, s.project, nameOf(s.account_id)].join(' ').toLowerCase().includes(q));
  paint($('#s-list'), [q, state.signins.length > 0, cards.length > 0, rows.map(s => [keyOf(s), s.client_id, nameOf(s.account_id), ago(s.at)])], () => {
    if (!rows.length) {
      return el('div', { className: 'card empty' },
        el('h3', { textContent: state.signins.length ? 'No matching sign-ins' : 'No sign-ins yet' }),
        el('p', { textContent: state.signins.length ? 'Try another search.'
          : cards.length ? 'When a client signs in, it shows up here.' : 'Connect Client Watcher, and client sign-ins show up here.' }),
        cards.length ? null : el('a', { className: 'btn primary', href: '#accounts', textContent: 'Connect Client Watcher' }));
    }
    return rows.map(s => el('article', { className: 'card task' },
      el('div', { className: 'grow' },
        el('h3', { textContent: s.name }),
        el('p', { className: 'meta', style: 'margin-bottom:0', textContent: [s.project, nameOf(s.account_id), timeOf(s.at), ago(s.at)].filter(Boolean).join(' · ') })),
      el('div', { className: 'btns' },
        s.url ? el('a', { className: 'btn small', href: s.url, target: '_blank', rel: 'noopener', textContent: 'Open on Workana',
          title: `Opens with whichever account this browser is signed in to. This one is for ${nameOf(s.account_id)}.`, data: { key: `open-${keyOf(s)}` } }) : null,
        s.client_id
          ? el('a', { className: 'btn small', href: `#clients/${s.client_id}`, textContent: 'Open client', data: { key: `client-${keyOf(s)}` } })
          : el('button', { className: 'btn small', type: 'button', textContent: 'Add to clients', data: { key: `add-${keyOf(s)}` },
            onclick: () => addToClients({ name: s.name, title: s.project, url: s.url, account_id: state.accounts.some(a => a.id === s.account_id) ? s.account_id : '' }) }))));
  });
}
$('#s-search').addEventListener('input', () => { if (state) renderSignins(); });

const lastCheck = w => (w.status?.checkedAt ? `Last check ${ago(w.status.checkedAt)}` : 'No check reported yet');
const checkNote = w => (w.check_at > w.seen_at && Date.now() - w.check_at < 600_000 ? 'Check requested. That browser picks it up within about a minute.' : '');

function checkButton(id, w, place) {
  const info = watchInfo(w);
  if (!w.seen_at || !w.status || w.settings?.enabled === false || w.status.state === 'off') return null;
  // "No working inbox tab" still works: the check opens one.
  const off = !!checkNote(w) || Date.now() - w.seen_at > 5 * 60_000;
  return el('button', { type: 'button', className: 'btn small', textContent: 'Check now', disabled: off, title: info.text,
    data: { key: `check-${place}-${id}` }, onclick: e => watchAction(e.currentTarget, id, '/check', 'POST', undefined, 'Check requested') });
}

/** One change to an account's Client Watcher. Returns the answer, or null when it failed. */
async function watchAction(btn, id, path, method, body, done) {
  btn.disabled = true;
  try {
    const r = await api(`/api/accounts/${id}/watcher${path}`, { method, body });
    if (done) toast(done);
    return r;
  } catch (e) {
    toast(e.message, true);
    return null;
  } finally {
    btn.disabled = false;
    await reload();
  }
}

// ---------- clients ----------

let clientTab = '';        // a stage, 'due', or '' for all
let clientId = null;       // the client in the address: an id, 'new' or null
let clientLimit = 100;
let clientList = null;     // { rows, counts } from the server
let clientListKey = '';    // what the list was asked for, so it loads again only when that changes
let clientFull = null;     // the open client, with notes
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
        el('p', { textContent: filtered ? 'Try another tab, search or account.' : 'Press Add client, or use Add to clients on a task.' }));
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
  if (id === null) return message('No client selected', 'Pick a client to see the stage, notes and follow-up date.');
  const accounts = state.accounts.map(a => [a.id, a.name]);
  if (id === 'new') {
    paint(box, ['new', accounts], () => buildClient({ id, stage: 'contacted', contacted_at: Date.now() }));
    return;
  }
  loadClient(id);
  if (clientError && clientFullKey.startsWith(`${id}|`)) return message('Could not open this client', clientError);
  if (clientFull?.id !== id) return message('Loading…', '');
  const signin = state.signins.find(s => s.client_id === id);
  paint(box, [clientFull, accounts, signin?.at], () => buildClient(clientFull, signin));
}

function buildClient(c, signin) {
  const isNew = c.id === 'new';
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
  const remove = !isNew ? el('button', { className: 'btn danger', type: 'button', textContent: 'Delete', data: { key: 'delete' } }) : null;
  const fields = el('fieldset', { className: 'stack' },
    el('div', { className: 'pair' }, choice('Stage', 'stage', Object.entries(STAGE).map(([id, s]) => [id, s[0]])),
      field('Follow up on', 'follow_up', { type: 'date' })),
    el('label', {}, 'Notes', bind('notes', el('textarea', { rows: 6, value: val.notes ?? '', placeholder: 'What you talked about, what they need, what to do next' }))),
    el('div', { className: 'pair' }, field('Client name', 'name', { maxLength: 120 }), field('Country', 'country', { maxLength: 80 })),
    el('div', { className: 'pair' }, field(c.is_hourly ? 'Hourly rate' : 'Price', 'price', { type: 'number', min: 0, step: 'any' }),
      field('Timeline (days)', 'days', { type: 'number', min: 1, step: 1 })),
    field('Project', 'title', { maxLength: 300 }),
    field('Link', 'url', { type: 'url', maxLength: 500, placeholder: 'https://www.workana.com/…' }),
    el('div', { className: 'pair' }, choice('Account', 'account_id', accounts),
      field('First contact', 'contacted_on', { type: 'date', required: true })));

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
        c.url ? el('a', { className: 'btn small', href: c.url, target: '_blank', rel: 'noopener', textContent: 'Open link', data: { key: 'open' } }) : null),
      el('h2', { textContent: clientName(c) }),
      el('p', { className: 'muted', textContent: [c.title, c.account_id && `account ${nameOf(c.account_id)}`, `contacted ${new Date(c.contacted_at).toLocaleDateString()}`, signin && `last sign-in ${timeOf(signin.at)}`].filter(Boolean).join(' · ') })),
    c.proposal ? el('details', {}, el('summary', { textContent: 'Proposal you sent' }), el('div', { className: 'brief', textContent: c.proposal })) : null,
    form,
  ];
}

// ---------- accounts ----------

function renderAccounts() {
  const box = $('#accounts');
  const existing = new Map([...box.children].map(n => [n.dataset.id, n]));
  const ids = new Set(state.accounts.map(a => a.id));
  for (const [id, node] of existing) if (!ids.has(id)) { node.remove(); dirty.delete(id); watchEdits.delete(id); codes.delete(id); }
  $('#accounts-empty').hidden = ids.size > 0;

  for (const a of state.accounts) {
    let card = existing.get(a.id);
    if (!card) {
      card = $('#account-tpl').content.firstElementChild.cloneNode(true);
      card.dataset.id = a.id;
      wireAccount(card.querySelector('form'), a.id);
      box.append(card);
    }
    renderWatcher(card, a);
    const form = card.querySelector('form');
    if (!dirty.has(a.id)) form.elements.name.value = a.name;
    form.querySelector('.avatar').textContent = initial(a.name);
  }
}

function wireAccount(form, id) {
  const name = form.elements.name;
  const note = t => { form.querySelector('.saved').textContent = t; };
  name.addEventListener('input', () => { dirty.add(id); note('Unsaved changes'); });

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const sent = name.value;
    try {
      await api(`/api/accounts/${id}`, { method: 'PATCH', body: { name: sent } });
    } catch (err) { return note(`Not saved: ${err.message}`); }
    // Text typed while this was saving stays unsaved.
    if (name.value === sent) { dirty.delete(id); note('Saved'); }
    await reload();
  });
  form.querySelector('[data-act=delete]').addEventListener('click', async () => {
    const watched = watcherOf(id) ? '\n\nThis also ends its Client Watcher connection. That browser keeps checking Workana until you switch it off there.' : '';
    if (!confirm(`Delete "${nameOf(id)}"? Its clients and sign-ins stay in your lists.${watched}`)) return;
    try { await api(`/api/accounts/${id}`, { method: 'DELETE' }); } catch (err) { return toast(err.message, true); }
    toast('Account deleted');
    await reload();
  });
}

/** Connection and status on top, settings below. Each part redraws only when it changes. */
function renderWatcher(card, a) {
  const w = watcherOf(a.id), info = watchInfo(w), id = a.id;
  if (w?.seen_at || !w) codes.delete(id);
  const code = codes.get(id);
  const waiting = w && w.changed_at > w.seen_at && w.seen_at
    ? `Changes saved. That browser picks them up ${Date.now() - w.seen_at > 5 * 60_000 ? 'when it is back online' : 'within about a minute'}.` : '';
  const live = w?.seen_at && w.settings;

  paint(card.querySelector('.watch-top'),
    [info, code, waiting, w && [w.seen_at > 0, w.settings?.enabled, lastCheck(w), checkNote(w), w.status?.version, onlineFor(w)]], () => {
      const connect = async e => {
        if (w?.seen_at && !confirm('Make a new connection code? The current one stops working. Settings stay.')) return;
        e.currentTarget.disabled = true;
        try {
          const r = await api(`/api/accounts/${id}/watcher`, { method: 'POST' });
          // Update the list too: a redraw that still had the old one would drop the code.
          state.watchers = [...state.watchers.filter(x => x.account_id !== id), r.watcher];
          codes.set(id, `${ORIGIN}#${r.key}`);
        } catch (err) { toast(err.message, true); }
        painted.delete(card.querySelector('.watch-top'));
        await reload();
        renderAccounts();   // also when that refresh failed
      };
      const remove = e => {
        if (!confirm('Remove this connection? That browser keeps checking Workana with its current settings until you switch it off there.')) return;
        watchEdits.delete(id);
        watchAction(e.currentTarget, id, '', 'DELETE', undefined, 'Connection removed');
      };
      const button = (key, textContent, onclick, kind = '') =>
        el('button', { type: 'button', className: `btn small${kind}`, textContent, onclick, data: { key: `${key}-${id}` } });
      return [
        el('div', { className: 'card-head' }, el('h2', { textContent: 'Client Watcher' }), status(info.text, info.tone)),
        code ? el('div', { className: 'code-box' },
          el('b', { textContent: 'Connection code' }),
          el('p', { textContent: `Paste it under Dashboard in the Client Watcher popup, in the browser signed in to ${a.name}. It is shown only now, so keep it private.` }),
          el('div', { className: 'copy' }, el('code', { textContent: code }), button('copy', 'Copy', () => copy(code, 'Connection code')))) : null,
        live ? el('label', { className: 'switch' },
          el('input', { type: 'checkbox', checked: w.settings.enabled !== false, data: { key: `on-${id}` },
            onclick: async e => {
              if (await watchAction(e.currentTarget, id, '', 'PATCH', { enabled: e.currentTarget.checked })) return;
              painted.delete(card.querySelector('.watch-top'));   // put the switch back
              renderAccounts();
            } }),
          el('span', {}, el('b', { textContent: 'Watching' }), el('small', { textContent: 'Off stops all checks and alerts in that browser.' }))) : null,
        live ? el('p', { className: 'muted', textContent: [lastCheck(w), onlineFor(w).length && `online: ${onlineFor(w).join(', ')}`, w.status?.version && `version ${w.status.version}`].filter(Boolean).join(' · ') }) : null,
        waiting || (w && checkNote(w)) ? el('p', { role: 'status', textContent: [waiting, w && checkNote(w)].filter(Boolean).join(' ') }) : null,
        w ? null : el('p', { className: 'muted', textContent: 'Connect it to see client sign-ins here, get alerts and change its settings.' }),
        el('div', { className: 'btns' },
          w ? checkButton(id, w, 'a') : button('connect', 'Connect', connect, ' primary'),
          w ? button('code', 'New code', connect) : null,
          w ? button('remove', 'Remove connection', remove, ' ghost danger') : null),
      ];
    });
  paint(card.querySelector('.watch-form'), live ? w.settings : null, () => (live ? watchForm(id, w.settings) : null));
}

const WATCH_FIELDS = [
  ['refreshSeconds', 'Check every (seconds)', 30, 3600], ['jitterPercent', 'Randomise time (± %)', 0, 50],
  ['inboxMaxPages', 'Conversation pages (0 = all)', 0, 40], ['cooldownMinutes', 'Re-alert after (minutes)', 1, 720],
  ['dismissMinutes', 'Alert closes after (minutes)', 1, 120],
];

function watchForm(id, saved) {
  const val = { ...saved, ...watchEdits.get(id) };
  const note = el('span', { className: 'muted', role: 'status', textContent: watchEdits.has(id) ? 'Unsaved changes' : '' });
  const err = el('span', { className: 'error', role: 'alert' });
  const bind = (k, input) => {
    input.dataset.key = `w-${k}-${id}`;
    input.addEventListener('input', () => {
      const v = input.type === 'checkbox' ? input.checked : input.value;
      const edit = { ...watchEdits.get(id), [k]: v };
      if (String(v) === String(saved[k])) delete edit[k];
      if (Object.keys(edit).length) watchEdits.set(id, edit); else watchEdits.delete(id);
      note.textContent = watchEdits.has(id) ? 'Unsaved changes' : '';
    });
    return input;
  };
  const field = (k, label, props) => el('label', {}, label, bind(k, el('input', { required: true, ...props, value: val[k] ?? '' })));
  const tick = (k, label) => el('label', { className: 'check' }, bind(k, el('input', { type: 'checkbox', checked: !!val[k] })), label);
  const save = el('button', { type: 'submit', className: 'btn primary', textContent: 'Save settings', data: { key: `w-save-${id}` } });
  const fields = el('fieldset', { className: 'stack' },
    el('div', { className: 'trio' }, WATCH_FIELDS.map(([k, label, min, max]) =>
      field(k, label, { type: 'number', min, max, step: k === 'inboxMaxPages' ? 1 : 'any' }))),
    tick('onlyBidClients', 'Only clients on my open proposals'),
    tick('browserAlerts', 'Also show alerts in that browser'),
    tick('quietEnabled', 'Quiet hours: no checks'),
    el('div', { className: 'trio' }, field('quietStart', 'Quiet from', { type: 'time' }), field('quietEnd', 'Quiet until', { type: 'time' })),
    el('p', { className: 'muted', textContent: "Quiet hours use that computer's clock. Checks are automated activity on the Workana account: a longer time and fewer pages mean less of it." }));

  const form = el('form', { className: 'stack', noValidate: true }, fields, el('div', { className: 'actions' }, err, note, save));
  form.addEventListener('submit', async e => {
    e.preventDefault();
    err.textContent = '';
    const bad = [...form.elements].find(x => x.willValidate && !x.checkValidity());
    if (bad) {
      err.textContent = `${bad.closest('label')?.textContent || 'A field'}: ${bad.validationMessage}`;
      return bad.focus();
    }
    const body = watchEdits.get(id);
    if (!body) { note.textContent = 'Nothing to save'; return; }
    fields.disabled = save.disabled = true;   // no typing that this save would miss
    try {
      await api(`/api/accounts/${id}/watcher`, { method: 'PATCH', body });
    } catch (e2) {
      err.textContent = e2.message;
      return;
    } finally {
      fields.disabled = save.disabled = false;
    }
    watchEdits.delete(id);
    note.textContent = '';
    painted.delete(form.closest('.watch-form'));
    toast('Settings saved');
    await reload();
  });
  return el('details', { open: openWatch.has(id), ontoggle: e => { if (e.target.open) openWatch.add(id); else openWatch.delete(id); } },
    el('summary', { textContent: 'Client Watcher settings', data: { key: `w-open-${id}` } }), el('div', { style: 'margin-top:14px' }, form));
}
const openWatch = new Set();   // accounts whose settings are open, so a refresh does not close them

$('#add-account').addEventListener('submit', async e => {
  e.preventDefault();
  const name = $('#new-name').value.trim();
  if (!name) return;
  const btn = e.submitter;
  if (btn) btn.disabled = true;   // a double click must not add it twice
  try {
    const { account } = await api('/api/accounts', { method: 'POST', body: { name } });
    $('#new-name').value = '';
    toast(`${account.name} added`);
    await reload();
  } catch (err) {
    toast(err.message, true);
  } finally {
    if (btn) btn.disabled = false;
  }
});

window.addEventListener('beforeunload', e => { if (dirty.size || clientEdits.size || watchEdits.size) e.preventDefault(); });

// ---------- setup ----------

function renderSetup() {
  const mon = monitorState();
  const card = (title, st, text, ...steps) => el('div', { className: 'card' },
    el('div', { className: 'card-head' }, el('h2', { textContent: title }), st),
    el('p', { className: 'muted', style: 'margin-bottom:12px', textContent: text }),
    el('ol', {}, steps.map(s => el('li', {}, s))));

  paint($('#setup'), mon, () => [
    card('Task monitor', status(mon.text, mon.tone), 'Runs in the clean Chrome on your VPS, with no Workana account. It finds new tasks, alerts you and sends them here.',
      ['In chrome://extensions, reload Task_monitoring, then open its Options.'],
      ['Choose where its alerts go: Windows, Telegram or Slack.'],
      ['Under Dashboard, enter this address:', el('div', { className: 'copy' }, el('code', { textContent: ORIGIN }),
        el('button', { type: 'button', className: 'btn small', textContent: 'Copy', data: { key: 'addr' }, onclick: () => copy(ORIGIN, 'Address') }))],
      ['Enter the MONITOR_TOKEN from your Vercel settings, then press Save & test. This page should show it as connected within seconds.'],
      ['Tick Send new tasks to the dashboard.']),
    card('Client Watcher', null, 'Runs in each browser that is signed in to a Workana account. It sends client sign-ins and its status here, and gets its settings from here. It never sends bids or messages.',
      ['In chrome://extensions, reload Workana Client Watcher (4.1.0 or later), then reload the open Workana tabs.'],
      ['On the Accounts page, press Connect on the account and copy its code. Use a different code for each browser.'],
      ['In that browser, click the Client Watcher icon, paste the code under Dashboard, and press Connect.'],
      ['Keep the inbox list open in a tab there. Pin the tab so it stays open.'],
      ['Change its settings on the Accounts page. If the dashboard cannot be reached, it keeps watching and sends what it found later.'],
      ['Checks are automated activity on the account, so there is always some risk. Connecting to the dashboard adds no extra requests to Workana, but Check now does.']),
    card('Alerts on this dashboard', null, 'Switch on Alerts in the menu to get a Windows alert when a client signs in, a new task arrives, or Client Watcher stops.',
      ['Allow notifications when your browser asks. In Windows, check that notifications are on for that browser and Do not disturb is off.'],
      ['Keep this dashboard open in a tab. It checks every 10 seconds, or about every minute in the background. Browsers can slow background tabs down.'],
      ['Click a sign-in alert to open the Sign-ins page. It closes when you click it, or after the time you set (5 minutes to start with).'],
      ['If this is also the browser with Client Watcher, you get two alerts. Turn off "Also show alerts in that browser" on the Accounts page to get one. If the dashboard cannot be reached, Client Watcher still shows its own alert.'],
      ['Phones may not show these alerts. The numbers in the menu still show what is new. For alerts when the dashboard is closed, use the alerts of each extension.']),
  ]);
}

// ---------- alerts and theme ----------

let known = null;   // what was already there at the last refresh

function notify(title, body, hash, { tag = 'task-desk', minutes = 0 } = {}) {
  try {
    if ('Notification' in window && Notification.permission === 'granted') {
      // With minutes: stay on screen until clicked, or until the time is up.
      const n = new Notification(title, { body, tag, renotify: true, requireInteraction: minutes > 0 });
      n.onclick = () => { window.focus(); location.hash = hash; n.close(); };
      if (minutes) setTimeout(() => n.close(), minutes * 60_000);
    }
  } catch { /* phones without page notifications: the title count still shows it */ }
  try { if (navigator.userActivation?.hasBeenActive) navigator.vibrate?.(200); } catch { /* not supported */ }
}

function alertNew() {
  const before = known;
  known = {
    tasks: new Set(state.tasks.map(t => t.slug)),
    signins: new Set(state.signins.map(keyOf)),
    working: new Set(state.watchers.filter(w => watchInfo(w).ok).map(w => w.account_id)),
  };
  if (!before || !$('#notify').checked) return;

  const signins = state.signins.filter(s => !before.signins.has(keyOf(s)));
  if (signins.length) {
    const late = s => (Date.now() - s.at > 3 * 60_000 ? ` (${ago(s.at)})` : '');
    notify(signins.length === 1 ? `${signins[0].name} signed in` : `${signins.length} clients signed in`,
      signins.slice(0, 3).map(s => [signins.length > 1 && s.name, s.project, nameOf(s.account_id)].filter(Boolean).join(' · ') + late(s)).join('\n'),
      '#signins', { tag: `signin-${keyOf(signins[0])}`, minutes: watcherOf(signins[0].account_id)?.settings?.dismissMinutes || 5 });
  }

  const tasks = state.tasks.filter(t => !before.tasks.has(t.slug));
  if (tasks.length) {
    notify(tasks.length === 1 ? 'New task' : `${tasks.length} new tasks`,
      tasks.slice(0, 3).map(t => `${t.title} (${budget(t)})`).join('\n'), '#tasks');
  }

  // Otherwise "no alerts" could mean "nobody signed in" or "nothing is watching".
  for (const w of state.watchers) {
    const info = watchInfo(w);
    if (info.down && before.working.has(w.account_id)) {
      notify(`Client Watcher stopped: ${nameOf(w.account_id)}`, info.text, '#accounts', { tag: `down-${w.account_id}` });
    }
  }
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
    for (const [k, value] of [['av', v.accounts], ['tv', v.tasks], ['gv', v.signins], ['sv', v.stats]]) q.set(k, value);
  }
  const next = await api(`/api/state?${q}`);
  if (mine !== latest) return;
  // Lists that were not sent back are unchanged: keep the ones we have.
  for (const k of ['accounts', 'tasks', 'signins', 'stats']) next[k] ??= state[k];
  const opening = !state;
  state = next;
  $('#offline').hidden = true;
  alertNew();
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

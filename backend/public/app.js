const $ = s => document.querySelector(s);
const TOKEN_KEY = 'bid-desk-admin-token';

let token = localStorage.getItem(TOKEN_KEY) || '';
let state = null;
let openBid = null;          // id of the bid whose editor is open (not re-rendered while open)
const dirty = new Set();     // account ids with unsaved edits (not overwritten by refresh)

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
$('#logout').addEventListener('click', () => { localStorage.removeItem(TOKEN_KEY); token = ''; showLogin(); });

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

// ---------- rendering ----------

const ago = ms => {
  if (!ms) return 'never';
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString();
};
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const k of kids) n.append(k);
  return n;
};

function renderChips() {
  const c = $('#chips');
  const chip = (text, cls) => el('span', { className: `chip ${cls}`, textContent: text });
  const mon = state.monitor.last_intake_at;
  const n = state.counts || {};
  const drafting = (n.queued || 0) + (n.drafting || 0);
  c.replaceChildren(
    chip(n.review ? `${n.review} waiting for you` : 'Nothing to review', n.review ? 'warn' : 'ok'),
    chip(state.claude.configured ? `Claude ${state.claude.model}${drafting ? ` · ${drafting} drafting` : ''}` : 'Claude key missing',
      state.claude.configured ? 'ok' : 'bad'),
    chip(`Last new task: ${ago(mon)}`, mon && Date.now() - mon < 3 * 3600_000 ? 'ok' : 'warn'),
  );
  document.title = n.review ? `(${n.review}) Bid desk` : 'Bid desk';
}

// ---------- new-draft alerts ----------

let seenReview = null;   // ids already in review at the last refresh

function alertNewDrafts() {
  const ids = new Set(state.bids.filter(b => b.status === 'review').map(b => b.id));
  if (seenReview) {
    const fresh = state.bids.filter(b => ids.has(b.id) && !seenReview.has(b.id));
    if (fresh.length && $('#notify').checked) notify(fresh);
  }
  seenReview = ids;
}

function notify(fresh) {
  const names = Object.fromEntries(state.accounts.map(a => [a.id, a.name]));
  const body = fresh.slice(0, 3).map(b => `${names[b.account_id] || b.account_id}: ${b.task.title}`).join('\n');
  try {
    if ('Notification' in window && Notification.permission === 'granted') {
      const n = new Notification(fresh.length === 1 ? 'New draft to review' : `${fresh.length} new drafts to review`, { body, tag: 'bid-desk' });
      n.onclick = () => { window.focus(); n.close(); };
    }
  } catch { /* phones without page notifications: the title count still shows it */ }
  try { navigator.vibrate?.(200); } catch {}
}

$('#notify').checked = localStorage.getItem('bid-desk-notify') === '1';
$('#notify').addEventListener('change', async () => {
  const on = $('#notify').checked;
  if (on && 'Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
  localStorage.setItem('bid-desk-notify', on ? '1' : '0');
});

function renderAccounts(force = false) {
  const box = $('#accounts');
  const existing = new Map([...box.children].map(n => [n.dataset.id, n]));
  const ids = new Set(state.accounts.map(a => a.id));
  for (const [id, node] of existing) if (!ids.has(id)) node.remove();

  for (const a of state.accounts) {
    let form = existing.get(a.id);
    if (!form) {
      form = $('#account-tpl').content.firstElementChild.cloneNode(true);
      form.dataset.id = a.id;
      wireAccount(form);
      box.append(form);
      fillAccount(form, a);
    } else if (force || !dirty.has(a.id)) {
      fillAccount(form, a);
    }
    // Live bits are always refreshed.
    const badge = form.querySelector('.online');
    badge.textContent = a.bidder_online ? 'Browser online' : 'Browser offline';
    badge.className = `badge online ${a.bidder_online ? 'on' : 'off'}`;
    form.querySelector('.stats').textContent =
      `${a.sent_today} sent today · browser last seen ${ago(a.last_seen_at)} · id ${a.id}`;
    form.querySelector('.tok').textContent = a.token;
    const f = form.querySelector('.fields');
    f.hidden = !a.last_fields;
    if (a.last_fields) f.querySelector('pre').textContent = JSON.stringify(a.last_fields, null, 2);
  }

  const sel = $('#f-account'), cur = sel.value;
  sel.replaceChildren(el('option', { value: '', textContent: 'All accounts' }),
    ...state.accounts.map(a => el('option', { value: a.id, textContent: a.name })));
  sel.value = cur;
}

const FIELDS = ['name', 'gap_sec', 'profile', 'samples'];
const CHECKS = ['bid_mode', 'test_mode'];

function fillAccount(form, a) {
  for (const k of FIELDS) form.elements[k].value = a[k] ?? '';
  for (const k of CHECKS) form.elements[k].checked = !!a[k];
  dirty.delete(a.id);
}

function wireAccount(form) {
  const id = () => form.dataset.id;
  const note = t => { form.querySelector('.saved').textContent = t; };
  form.addEventListener('input', () => { dirty.add(id()); note('Unsaved changes'); });

  // Switches save at once: they are what you flip on the way out the door.
  for (const k of CHECKS) {
    form.elements[k].addEventListener('change', async () => {
      try {
        await api(`/api/accounts/${id()}`, { method: 'PATCH', body: { [k]: form.elements[k].checked } });
        note(`${k === 'bid_mode' ? 'Bid mode' : 'Test mode'} ${form.elements[k].checked ? 'on' : 'off'}`);
      } catch (e) { note(e.message); form.elements[k].checked = !form.elements[k].checked; }
    });
  }

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const body = Object.fromEntries(FIELDS.map(k => [k, form.elements[k].value]));
    for (const k of CHECKS) body[k] = form.elements[k].checked;
    try {
      await api(`/api/accounts/${id()}`, { method: 'PATCH', body });
      dirty.delete(id());
      note('Saved');
      await refresh();
    } catch (err) { note(err.message); }
  });

  form.addEventListener('click', async e => {
    const act = e.target.dataset?.act;
    if (!act) return;
    if (act === 'copy') {
      await navigator.clipboard.writeText(form.querySelector('.tok').textContent);
      note('Token copied');
    } else if (act === 'rotate') {
      if (!confirm('Make a new bidder token? The browser using the old one stops until you paste the new one.')) return;
      await api(`/api/accounts/${id()}/token`, { method: 'POST' });
      await refresh();
      note('New token made');
    } else if (act === 'delete') {
      if (!confirm(`Delete account "${form.elements.name.value}"? Its bid history stays, but it gets no new drafts.`)) return;
      await api(`/api/accounts/${id()}`, { method: 'DELETE' });
      await refresh();
    }
  });
}

const VERDICT = { bid: '✅ bid', maybe: '🤔 maybe', skip: '⏭ skip' };
const OPEN = new Set(['review', 'blocked', 'failed', 'error', 'filled']);
const can = (list, status) => (state.rules?.[list] || []).includes(status);

function renderBids() {
  if (openBid) return;   // keep an open editor intact
  const fa = $('#f-account').value, fs = $('#f-status').value;
  const names = Object.fromEntries(state.accounts.map(a => [a.id, a.name]));
  const rows = state.bids.filter(b => (!fa || b.account_id === fa)
    && (!fs || (fs === 'open' ? OPEN.has(b.status) : b.status === fs)));

  $('#empty').hidden = rows.length > 0;
  $('#bids').replaceChildren(...rows.map(b => {
    const a = b.analysis;
    const tr = el('tr', { className: 'row' },
      el('td', { className: 'when', textContent: ago(b.created_at), title: new Date(b.created_at).toLocaleString() }),
      el('td', { className: 'acc', textContent: names[b.account_id] || b.account_id }),
      el('td', { className: 'title' },
        el('a', { href: b.task.url, target: '_blank', rel: 'noopener', textContent: b.task.title }),
        el('div', { className: 'detail', textContent: [b.task.countryName, b.task.clientRating != null ? `★ ${b.task.clientRating}` : '', b.task.paymentVerified ? 'payment verified' : 'payment not verified', b.task.totalBids != null ? `${b.task.totalBids} proposals` : ''].filter(Boolean).join(' · ') })),
      el('td', { className: 'budget', textContent: `${b.task.budget || '-'}${b.task.isHourly ? ' /h' : ''}` }),
      el('td', { className: 'verdict', textContent: a ? `${VERDICT[a.verdict]} · ${a.fit_score} · ${a.client_risk} risk` : '' }),
      el('td', { className: 'st' }, el('span', { className: `status s-${b.status}`, textContent: b.status }),
        b.detail ? el('div', { className: 'detail', textContent: b.detail }) : ''),
    );
    tr.addEventListener('click', e => { if (e.target.tagName !== 'A') toggleEditor(tr, b); });
    return tr;
  }));
}

function toggleEditor(tr, b) {
  const next = tr.nextElementSibling;
  if (next?.classList.contains('editor')) { next.remove(); openBid = null; renderBids(); return; }
  document.querySelectorAll('tr.editor').forEach(n => n.remove());
  openBid = b.id;

  const a = b.analysis;
  const proposal = el('textarea', { rows: 10, value: b.proposal || '' });
  const amount = el('input', { type: 'number', min: 0, step: 'any', value: b.amount ?? '' });
  const days = el('input', { type: 'number', min: 1, step: 1, value: b.days ?? '' });
  const err = el('span', { className: 'err' });
  const canSend = can('canSend', b.status);
  const canSkip = can('canSkip', b.status);
  const canRedraft = can('canRedraft', b.status);

  const act = (label, path, cls, enabled, body) => {
    const btn = el('button', { className: `btn ${cls}`, type: 'button', textContent: label, disabled: !enabled });
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api(`/api/bids/${b.id}/${path}`, { method: 'POST', body: body?.() });
        openBid = null;
        await refresh();
      } catch (e) { err.textContent = e.message; btn.disabled = false; }
    });
    return btn;
  };

  const ed = el('div', { className: 'ed' },
    a ? el('ul', { className: 'reasons' }, ...a.reasons.map(r => el('li', { textContent: r }))) : '',
    el('label', {}, 'Proposal', proposal),
    el('div', { className: 'ed-row' },
      el('label', {}, b.task.isHourly ? 'Hourly rate' : 'Amount', amount),
      el('label', {}, 'Delivery (days)', days),
      err,
      act('Redraft', 'redraft', 'ghost', canRedraft),
      act('Skip', 'skip', 'danger', canSkip),
      act('Send', 'approve', 'primary', canSend, () => ({ proposal: proposal.value, amount: Number(amount.value), days: Number(days.value) })),
    ),
  );
  tr.after(el('tr', { className: 'editor' }, el('td', { colSpan: 6 }, ed)));
}

$('#f-account').addEventListener('change', renderBids);
$('#f-status').addEventListener('change', renderBids);

$('#add-account').addEventListener('submit', async e => {
  e.preventDefault();
  const name = $('#new-name').value.trim();
  if (!name) return;
  await api('/api/accounts', { method: 'POST', body: { name } });
  $('#new-name').value = '';
  await refresh();
});

// ---------- refresh loop ----------

async function refresh(force = false) {
  // Local midnight, so "sent today" follows your clock, not the server's.
  const q = new URLSearchParams({ day: new Date().setHours(0, 0, 0, 0) });
  if (state && !force) { q.set('bv', state.versions.bids); q.set('av', state.versions.accounts); }
  const next = await api(`/api/state?${q}`);
  // Lists not sent back are unchanged: keep the ones we have.
  next.bids ??= state.bids;
  next.accounts ??= state.accounts;
  const live = Object.fromEntries(next.live.map(l => [l.id, l]));
  next.accounts = next.accounts.map(a => ({ ...a, ...live[a.id] }));
  const changed = !state || next.versions.bids !== state.versions.bids;
  state = next;
  lastRefresh = Date.now();
  renderChips();
  alertNewDrafts();
  renderAccounts(force);
  if (changed || force) renderBids();
}

// Every 10 s while the page is visible, every 60 s in the background (so alerts still arrive).
let lastRefresh = 0;
setInterval(() => {
  if ($('#app').hidden) return;
  const every = document.visibilityState === 'visible' ? 10000 : 60000;
  if (Date.now() - lastRefresh < every - 200) return;
  refresh().catch(() => {});
}, 5000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !$('#app').hidden) refresh().catch(() => {});
});

if (token) start(); else showLogin();

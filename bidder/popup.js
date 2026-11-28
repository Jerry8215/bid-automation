const $ = id => document.getElementById(id);

async function load() {
  const c = await chrome.storage.local.get({ backendUrl: '', token: '', enabled: true });
  $('backendUrl').value = c.backendUrl;
  $('token').value = c.token;
  $('enabled').checked = c.enabled;
  render();
}

async function render() {
  const s = await chrome.storage.local.get({ state: '', lastError: null, lastPollAt: 0, history: [], account: null, enabled: true });
  const lines = [];
  if (s.account) lines.push(`Account: <b>${esc(s.account.name)}</b>${s.account.test_mode ? ' · 🧪 test mode' : ''}`);
  lines.push(`State: ${esc(s.enabled ? s.state || 'starting' : 'off')}`);
  if (s.lastPollAt) lines.push(`Last check: ${Math.round((Date.now() - s.lastPollAt) / 1000)}s ago`);
  if (s.lastError) lines.push(`<span class="bad">${esc(s.lastError)}</span>`);
  $('status').innerHTML = lines.join('<br>');
  $('history').innerHTML = s.history.length
    ? s.history.map(h => `<li>${icon(h.status)} <a href="${esc(h.url)}" target="_blank">${esc(h.title)}</a><br><small>${esc(h.status)}${h.detail ? ' - ' + esc(h.detail) : ''}</small></li>`).join('')
    : '<li><small>nothing yet</small></li>';
}

const icon = s => ({ sent: '✅', filled: '🧪', blocked: '🛑', failed: '⚠️' }[s] || '•');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

$('enabled').addEventListener('change', () => chrome.storage.local.set({ enabled: $('enabled').checked }).then(render));

$('save').addEventListener('click', async () => {
  let url = $('backendUrl').value.trim().replace(/\/+$/, '');
  const token = $('token').value.trim();
  try { url = new URL(url).origin; } catch { $('status').innerHTML = '<span class="bad">That is not a valid address.</span>'; return; }
  // The extension may only talk to the backend you name here.
  const granted = await chrome.permissions.request({ origins: [`${url}/*`] });
  if (!granted) { $('status').innerHTML = '<span class="bad">Permission to reach the backend was refused.</span>'; return; }
  await chrome.storage.local.set({ backendUrl: url, token });
  $('backendUrl').value = url;
  try {
    const r = await fetch(`${url}/api/bidder/hello`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000) });
    if (r.status === 401) throw new Error('token not accepted');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const { account } = await r.json();
    await chrome.storage.local.set({ account, lastError: null });
    $('status').innerHTML = `<span class="ok">Connected as <b>${esc(account.name)}</b>.</span>`;
  } catch (e) {
    $('status').innerHTML = `<span class="bad">Saved, but the test failed: ${esc(e.message)}</span>`;
  }
  setTimeout(render, 2500);
});

load();
setInterval(render, 3000);

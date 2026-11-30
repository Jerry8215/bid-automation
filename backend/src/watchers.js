/**
 * Client Watcher connections: one per account, each with its own key. Only a hash of the
 * key is stored. A key can report sign-ins and status for its own account and read that
 * account's settings, and nothing else.
 */
import crypto from 'node:crypto';

export const newKey = () => crypto.randomBytes(24).toString('base64url');
export const hashKey = key => crypto.createHash('sha256').update(String(key)).digest('hex');

/** The same names and limits as the extension's settings.js: [lowest, highest, whole number]. */
const NUMBERS = {
  refreshSeconds: [30, 3600], jitterPercent: [0, 50], inboxMaxPages: [0, 40, true],
  cooldownMinutes: [1, 720], dismissMinutes: [1, 120],
};
const BOOLEANS = ['enabled', 'onlyBidClients', 'browserAlerts', 'quietEnabled'];
const TIMES = ['quietStart', 'quietEnd'];
const STATES = ['on', 'off', 'quiet', 'stale'];

const DAY_MS = 86_400_000;
const text = (v, n) => String(v ?? '').trim().slice(0, n);
const when = v => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : 0);

/** Only known settings with valid values; numbers are moved inside their limits. */
export function cleanSettings(raw) {
  const out = {};
  for (const [k, [min, max, whole]] of Object.entries(NUMBERS)) {
    const v = raw?.[k];
    if (v === undefined || v === null || v === '' || !Number.isFinite(Number(v))) continue;
    const n = Math.min(max, Math.max(min, Number(v)));
    out[k] = whole ? Math.round(n) : n;
  }
  for (const k of BOOLEANS) if (typeof raw?.[k] === 'boolean') out[k] = raw[k];
  for (const k of TIMES) if (/^([01]\d|2[0-3]):[0-5]\d$/.test(raw?.[k])) out[k] = raw[k];
  return out;
}

export function cleanStatus(raw, version) {
  if (!raw || !STATES.includes(raw.state)) return null;
  return {
    state: raw.state,
    total: Math.min(100_000, Math.round(when(raw.total))),
    online: (Array.isArray(raw.online) ? raw.online : []).slice(0, 100).map(n => text(n, 120)).filter(Boolean),
    checkedAt: Math.min(Date.now(), when(raw.checkedAt)),
    version: text(version, 20),
  };
}

/** The link is clickable on the dashboard, so only Workana addresses are kept. */
function workanaUrl(v) {
  if (!URL.canParse(v)) return '';
  const u = new URL(v);
  return u.protocol === 'https:' && u.hostname === 'www.workana.com' ? u.href.slice(0, 500) : '';
}

export function cleanEvents(list) {
  const now = Date.now();
  return (Array.isArray(list) ? list.slice(0, 50) : []).map(e => ({
    id: text(e?.id, 60), name: text(e?.name, 120), project: text(e?.project, 300), url: workanaUrl(e?.url),
    // That computer's clock can be wrong: never in the future, never very old.
    at: Math.max(now - 7 * DAY_MS, Math.min(now, when(e?.at) || now)),
  })).filter(e => /^[\w-]+$/.test(e.id) && e.name);
}

/** One report from a Client Watcher. Returns what it should do now. */
export async function handleReport(db, watcher, body) {
  for (const e of cleanEvents(body?.events)) await db.addSignin(watcher.account_id, e);
  const row = await db.saveReport(watcher, {
    // What the browser already uses becomes the start, so connecting changes nothing there.
    first: cleanSettings(body?.settings),
    edits: cleanSettings(body?.edits),
    status: cleanStatus(body?.status, body?.version),
  });
  // The key was replaced or removed while this report was being handled.
  if (!row) return null;
  return {
    account: (await db.account(watcher.account_id))?.name ?? watcher.account_id,
    settings: row.settings,
    // A check that could not run for 10 minutes (computer off) is dropped, not run late.
    check_at: row.check_at > Date.now() - 600_000 ? row.check_at : 0,
  };
}

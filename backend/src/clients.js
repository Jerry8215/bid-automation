/** Client stages. A new client starts as `contacted`; a person moves it on from there. */
export const STAGES = ['contacted', 'replied', 'talking', 'won', 'done', 'lost'];

/** Text fields: [name in messages, longest length]. */
const TEXT = {
  name: ['The name', 120], country: ['The country', 80], title: ['The project', 300], url: ['The link', 500],
  account_id: ['The account', 80], notes: ['The notes', 10_000],
};
const NUMBERS = [['price', 'The price', 0], ['days', 'The number of days', 1]];

/** A real calendar date as YYYY-MM-DD. */
export function isDate(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? ''))) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

const isWebLink = v => URL.canParse(v) && /^https?:$/.test(new URL(v).protocol);

/** Check what the dashboard sent. Returns { patch } with only known, valid fields, or { error }. */
export function cleanClient(body, { creating = false } = {}) {
  const patch = {};
  for (const [k, [label, max]] of Object.entries(TEXT)) {
    if (body?.[k] === undefined) continue;
    const v = String(body[k] ?? '').trim();
    if (v.length > max) return { error: `${label} is too long (limit ${max.toLocaleString('en-US')} characters)` };
    patch[k] = v;
  }
  if (creating && !patch.name) return { error: 'Enter the client name' };
  // The link is clickable on the dashboard, so only web addresses are allowed.
  if (patch.url && !isWebLink(patch.url)) return { error: 'The link must start with https://' };

  if (body?.stage !== undefined) {
    if (!STAGES.includes(body.stage)) return { error: 'Unknown stage' };
    patch.stage = body.stage;
  }
  for (const [k, label, min] of NUMBERS) {
    if (body?.[k] === undefined) continue;
    if (body[k] === null || body[k] === '') { patch[k] = null; continue; }
    const n = Number(body[k]);
    if (!Number.isFinite(n) || n < min || n > 1e9) return { error: `${label} must be ${min} or more` };
    patch[k] = k === 'days' ? Math.round(n) : n;
  }
  if (body?.is_hourly !== undefined) patch.is_hourly = !!body.is_hourly;
  if (body?.follow_up !== undefined) {
    patch.follow_up = body.follow_up || '';
    if (patch.follow_up && !isDate(patch.follow_up)) return { error: 'The follow-up date is not valid' };
  }
  if (body?.contacted_at !== undefined) {
    patch.contacted_at = Number(body.contacted_at);
    if (!Number.isSafeInteger(patch.contacted_at) || patch.contacted_at <= 0) return { error: 'The contact date is not valid' };
  }
  return { patch };
}

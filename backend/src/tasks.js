/** New tasks from the monitor: check them and store the ones not seen before. */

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

/** Store the new tasks. Returns how many were new. */
export async function addTasks(db, jobs) {
  let added = 0;
  for (const raw of Array.isArray(jobs) ? jobs.slice(0, 50) : []) {
    const task = normalizeTask(raw);
    if (task && await db.addTask(task)) added++;
  }
  if (added) await db.setMeta('last_intake_at', Date.now());
  return added;
}

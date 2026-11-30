/**
 * Vercel function: every /api/* request is rewritten here (see vercel.json).
 * The pool and the schema check are created once per function instance
 * and reused while the instance stays warm.
 */
import { config, checkConfig } from '../src/config.js';
import { pgAdapter } from '../src/sql.js';
import { createDb } from '../src/db.js';
import { createHandler } from '../src/app.js';

let handler;

function build() {
  for (const p of checkConfig()) console.warn('[config]', p);
  if (!config.databaseUrl) throw new Error('No database: set DATABASE_URL, or connect Supabase in the Vercel project Storage tab');
  const db = createDb(pgAdapter(config.databaseUrl));
  return createHandler({ db });
}

export default async function (req, res) {
  if (!config.adminToken || !config.monitorToken) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'ADMIN_TOKEN and MONITOR_TOKEN must be set in the Vercel project settings' }));
  }
  try {
    handler ??= build();
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: e.message }));
  }
  return handler(req, res);
}

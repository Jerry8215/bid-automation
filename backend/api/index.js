/**
 * Vercel function: every /api/* request is rewritten here (see vercel.json).
 * The pool, schema check and pipeline are created once per function instance
 * and reused while the instance stays warm.
 */
import { waitUntil } from '@vercel/functions';
import { config, checkConfig } from '../src/config.js';
import { pgAdapter } from '../src/sql.js';
import { createDb } from '../src/db.js';
import { createPipeline } from '../src/pipeline.js';
import { createHandler } from '../src/app.js';
import { analyzeTask, pingClaude } from '../src/claude.js';

let handler;

function build() {
  for (const p of checkConfig()) console.warn('[config]', p);
  if (!config.databaseUrl) throw new Error('No database: set DATABASE_URL, or connect Supabase in the Vercel project Storage tab');
  const db = createDb(pgAdapter(config.databaseUrl));
  // waitUntil keeps the function running after the response, so Claude can draft in the background.
  const pipeline = createPipeline({ db, analyze: analyzeTask, ping: pingClaude, config, defer: p => waitUntil(p) });
  return createHandler({ db, pipeline });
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

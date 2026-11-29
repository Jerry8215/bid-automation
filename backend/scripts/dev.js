/**
 * Run the backend on this machine: `npm run dev`.
 * Uses DATABASE_URL (Neon) when set, otherwise an in-process Postgres kept in
 * data/pglite. Serves the dashboard from public/ like Vercel does.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { config, checkConfig, ROOT } from '../src/config.js';
import { pgAdapter } from '../src/sql.js';
import { createDb } from '../src/db.js';
import { createPipeline } from '../src/pipeline.js';
import { createHandler } from '../src/app.js';
import { analyzeTask, pingClaude } from '../src/claude.js';

const PUBLIC = path.join(ROOT, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };

for (const p of checkConfig()) console.warn('[config]', p);
if (!config.adminToken || !config.monitorToken) {
  console.error('Set ADMIN_TOKEN and MONITOR_TOKEN in backend/.env (see .env.example).');
  process.exit(1);
}

let sql;
if (config.databaseUrl) {
  sql = pgAdapter(config.databaseUrl);
  console.info('[db] using DATABASE_URL');
} else {
  const { localAdapter } = await import('../src/sql-local.js');
  fs.mkdirSync(config.localDbDir, { recursive: true });
  sql = await localAdapter(config.localDbDir);
  console.info(`[db] using local database in ${config.localDbDir}`);
}

const db = createDb(sql);
await db.init();
const pipeline = createPipeline({ db, analyze: analyzeTask, ping: pingClaude, config });
const api = createHandler({ db, pipeline });

export function serveStatic(req, res, pathname) {
  let rel;
  try { rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1)); } catch { rel = ''; }
  const file = path.resolve(PUBLIC, rel);
  if (!rel || !file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('not found');
  }
  res.writeHead(200, {
    'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' https: data:; style-src 'self' 'unsafe-inline'",
  });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (pathname.startsWith('/api/') || req.method === 'OPTIONS') return api(req, res);
  if (req.method === 'GET') return serveStatic(req, res, pathname);
  res.writeHead(404).end();
});
server.listen(config.port, () => console.info(`[http] dashboard on http://localhost:${config.port}`));

const shutdown = () => { server.close(); sql.end?.().finally(() => process.exit(0)); setTimeout(() => process.exit(0), 3000); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

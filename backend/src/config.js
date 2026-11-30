import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// On Vercel the values come from Project Settings -> Environment Variables.
// Locally they can live in backend/.env (never committed). Real environment variables win.
try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* no .env: use the environment */ }

const env = (k, d = '') => String(process.env[k] ?? d).trim();
const int = (k, d) => (Number.isFinite(Number(process.env[k])) && process.env[k] !== '' && process.env[k] !== undefined ? Number(process.env[k]) : d);

export const config = {
  // Postgres connection string. The Vercel Supabase/Neon integrations set POSTGRES_URL / DATABASE_URL.
  databaseUrl: env('DATABASE_URL') || env('POSTGRES_URL'),

  adminToken: env('ADMIN_TOKEN'),       // dashboard
  monitorToken: env('MONITOR_TOKEN'),   // task-monitor extension

  // Local runs only (npm run dev).
  port: int('PORT', 8787),
  localDbDir: path.resolve(ROOT, env('LOCAL_DB_DIR', 'data/pglite')),
};

export function checkConfig() {
  const problems = [];
  if (!config.adminToken || config.adminToken.length < 16) problems.push('ADMIN_TOKEN must be set (16+ characters)');
  if (!config.monitorToken || config.monitorToken.length < 16) problems.push('MONITOR_TOKEN must be set (16+ characters)');
  return problems;
}

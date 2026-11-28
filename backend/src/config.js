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

  anthropicKey: env('ANTHROPIC_API_KEY'),
  model: env('CLAUDE_MODEL', 'claude-opus-5-5'),
  effort: env('CLAUDE_EFFORT', 'medium'),
  draftConcurrency: int('DRAFT_CONCURRENCY', 2),

  sendTimeoutMs: int('SEND_TIMEOUT_SEC', 300) * 1000,   // a claimed bid with no result is failed after this
  maxTaskAgeHours: int('MAX_TASK_AGE_HOURS', 24),       // never send a bid for an older task

  // Local runs only (npm run dev).
  port: int('PORT', 8787),
  localDbDir: path.resolve(ROOT, env('LOCAL_DB_DIR', 'data/pglite')),
};

export function checkConfig() {
  const problems = [];
  if (!config.adminToken || config.adminToken.length < 16) problems.push('ADMIN_TOKEN must be set (16+ characters)');
  if (!config.monitorToken || config.monitorToken.length < 16) problems.push('MONITOR_TOKEN must be set (16+ characters)');
  if (!config.anthropicKey) problems.push('ANTHROPIC_API_KEY is not set - drafting will fail');
  return problems;
}

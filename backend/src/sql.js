/**
 * Postgres access for production (Supabase, Neon or any Postgres, through the `pg` driver).
 *
 * Every adapter exposes the same small surface, so db.js does not care
 * which one it has:
 *   query(text, params) -> rows
 *   exec(text)          -> multi-statement SQL, no params
 *   tx(fn)              -> runs fn(q) in one transaction; q has query()'s signature
 *
 * The local/test adapter (PGlite, in-process Postgres) is in sql-local.js so it
 * is never bundled into the Vercel function.
 */
import pg from 'pg';

// BIGINT (timestamps in ms, COUNT) as a JS number rather than a string.
pg.types.setTypeParser(20, v => Number(v));

/**
 * TLS for the database connection, decided here rather than by `sslmode` in the URL
 * (pg reads sslmode differently from other Postgres tools):
 *   DATABASE_CA_CERT set  -> encrypted and the server certificate is checked against it
 *   Neon                  -> encrypted and checked (public certificate)
 *   sslmode=disable       -> plain (local tests only)
 *   anything else         -> encrypted, certificate not checked (what psql's "require" does)
 */
export function tlsFor(connectionString, caCert = process.env.DATABASE_CA_CERT) {
  const u = new URL(connectionString);
  const mode = u.searchParams.get('sslmode');
  for (const k of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat', 'supa']) u.searchParams.delete(k);
  let ssl;
  if (caCert) ssl = { ca: caCert.replace(/\\n/g, '\n'), rejectUnauthorized: true };
  else if (mode === 'disable') ssl = false;
  else if (/\.neon\.tech$/i.test(u.hostname)) ssl = { rejectUnauthorized: true };
  else ssl = { rejectUnauthorized: false };
  return { connectionString: u.toString(), ssl };
}

export function pgAdapter(url) {
  const { connectionString, ssl } = tlsFor(url);
  const pool = new pg.Pool({
    connectionString,
    ssl,
    max: 5,
    idleTimeoutMillis: 10_000,      // a frozen function instance should not hold connections for long
    connectionTimeoutMillis: 10_000,
  });
  // An idle connection dropped by the database must not crash the function.
  pool.on('error', e => console.error('[db] idle connection error:', e.message));

  return {
    query: async (text, params) => (await pool.query(text, params)).rows,
    exec: async text => { await pool.query(text); },
    async tx(fn) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const out = await fn(async (text, params) => (await c.query(text, params)).rows);
        await c.query('COMMIT');
        return out;
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        c.release();
      }
    },
    end: () => pool.end(),
  };
}

/**
 * In-process Postgres (PGlite) for tests and for running the backend locally
 * without a Neon database. Same surface as pgAdapter in sql.js.
 */
import { PGlite } from '@electric-sql/pglite';

/** `dir` undefined = in memory; a folder path = kept on disk. */
export async function localAdapter(dir) {
  const db = new PGlite(dir, { parsers: { 20: Number } });
  await db.waitReady;
  return {
    query: async (text, params) => (await db.query(text, params)).rows,
    exec: async text => { await db.exec(text); },
    // PGlite has one connection: inside fn, use only the q it is given.
    tx: fn => db.transaction(t => fn(async (text, params) => (await t.query(text, params)).rows)),
    end: () => db.close(),
  };
}

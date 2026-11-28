import crypto from 'node:crypto';

/**
 * Bid statuses:
 *   queued    waiting for Claude
 *   drafting  Claude is checking the task and writing the proposal
 *   review    on the dashboard, waiting for Send / Skip
 *   skipped   Claude said skip, or a person pressed Skip
 *   approved  a person pressed Send; waiting for the bidder (1 per account per gap)
 *   sending   the bidder has it open in the browser
 *   sent      submitted on Workana
 *   filled    test mode: form filled, not submitted
 *   blocked   Cloudflare / captcha / login page - the bidder stopped
 *   failed    the bidder could not finish (detail says why)
 *   error     drafting failed (Claude/API error)
 */
export const STATUSES = ['queued', 'drafting', 'review', 'skipped', 'approved', 'sending', 'sent', 'filled', 'blocked', 'failed', 'error'];

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS accounts (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    token         TEXT NOT NULL UNIQUE,
    profile       TEXT NOT NULL DEFAULT '',
    samples       TEXT NOT NULL DEFAULT '',
    bid_mode      BOOLEAN NOT NULL DEFAULT FALSE,
    test_mode     BOOLEAN NOT NULL DEFAULT TRUE,
    gap_sec       INTEGER NOT NULL DEFAULT 60,
    last_claim_at BIGINT NOT NULL DEFAULT 0,
    last_seen_at  BIGINT NOT NULL DEFAULT 0,
    last_fields   JSONB,
    created_at    BIGINT NOT NULL,
    updated_at    BIGINT NOT NULL DEFAULT 0
  );
  ALTER TABLE accounts ADD COLUMN IF NOT EXISTS updated_at BIGINT NOT NULL DEFAULT 0;
  CREATE TABLE IF NOT EXISTS tasks (
    slug        TEXT PRIMARY KEY,
    data        JSONB NOT NULL,
    received_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bids (
    id               SERIAL PRIMARY KEY,
    slug             TEXT NOT NULL REFERENCES tasks (slug),
    account_id       TEXT NOT NULL,
    status           TEXT NOT NULL,
    analysis         JSONB,
    proposal         TEXT,
    amount           DOUBLE PRECISION,
    days             INTEGER,
    approved_by      TEXT,
    detail           TEXT,
    draft_tries      INTEGER NOT NULL DEFAULT 0,
    draft_started_at BIGINT,
    created_at       BIGINT NOT NULL,
    updated_at       BIGINT NOT NULL,
    approved_at      BIGINT,
    claimed_at       BIGINT,
    finished_at      BIGINT,
    UNIQUE (slug, account_id)
  );
  CREATE INDEX IF NOT EXISTS bids_account_status ON bids (account_id, status, approved_at);
  CREATE INDEX IF NOT EXISTS bids_status ON bids (status);
  CREATE INDEX IF NOT EXISTS bids_updated ON bids (updated_at);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`;

const ACCOUNT_EDITABLE = ['name', 'profile', 'samples', 'bid_mode', 'test_mode', 'gap_sec'];
const BID_COLUMNS = ['status', 'analysis', 'proposal', 'amount', 'days', 'approved_by', 'detail',
  'draft_tries', 'draft_started_at', 'approved_at', 'claimed_at', 'finished_at'];
const JSON_COLUMNS = ['analysis'];

export const newToken = () => crypto.randomBytes(24).toString('base64url');

/** A drafting bid with no result after this long was cut off (function timeout) and is retried. */
export const DRAFT_STALE_MS = 6 * 60_000;
export const MAX_DRAFT_TRIES = 3;

/**
 * @param sql an adapter from sql.js / sql-local.js
 * @param now clock, replaceable in tests
 */
export function createDb(sql, { now = () => Date.now() } = {}) {
  const one = async (text, params) => (await sql.query(text, params))[0] ?? null;
  // The dashboard list leaves out the long description.
  const BID_SELECT = full => `SELECT b.*, ${full ? 't.data' : "t.data - 'description'"} AS task
    FROM bids b JOIN tasks t ON t.slug = b.slug`;

  let ready;
  const api = {
    sql,

    /** Creates the tables once per function instance. */
    init() {
      ready ??= sql.exec(SCHEMA).catch(async e => {
        // Two cold starts creating the same table at once: the loser just retries.
        if (!/already exists|duplicate key/i.test(e.message)) { ready = null; throw e; }
        await sql.exec(SCHEMA);
      });
      return ready;
    },

    // ---------- accounts ----------
    accounts: () => sql.query('SELECT * FROM accounts ORDER BY created_at'),
    account: id => one('SELECT * FROM accounts WHERE id = $1', [id]),

    async accountByToken(token) {
      if (!token) return null;
      // Constant-time compare against each token, so timing does not leak a match.
      const want = Buffer.from(token);
      for (const a of await sql.query('SELECT id, token FROM accounts')) {
        const have = Buffer.from(a.token);
        if (have.length === want.length && crypto.timingSafeEqual(have, want)) return api.account(a.id);
      }
      return null;
    },

    async createAccount(name) {
      const base = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'account';
      for (let n = 1; n < 100; n++) {
        const id = n === 1 ? base : `${base}-${n}`;
        const r = await sql.query(
          'INSERT INTO accounts (id, name, token, created_at, updated_at) VALUES ($1, $2, $3, $4, $4) ON CONFLICT (id) DO NOTHING RETURNING *',
          [id, String(name).slice(0, 80), newToken(), now()]);
        if (r.length) return r[0];
      }
      throw new Error('could not pick an account id');
    },

    async updateAccount(id, patch) {
      const sets = [], vals = [];
      for (const k of ACCOUNT_EDITABLE) {
        if (!(k in patch)) continue;
        let v = patch[k];
        if (k === 'bid_mode' || k === 'test_mode') v = !!v;
        else if (k === 'gap_sec') v = Math.min(3600, Math.max(30, Math.round(Number(v) || 60)));
        else v = String(v ?? '').slice(0, k === 'name' ? 80 : 20000);
        vals.push(v);
        sets.push(`${k} = $${vals.length}`);
      }
      if (!sets.length) return api.account(id);
      vals.push(now());
      sets.push(`updated_at = $${vals.length}`);
      vals.push(id);
      return one(`UPDATE accounts SET ${sets.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
    },

    rotateToken: id => one('UPDATE accounts SET token = $1, updated_at = $3 WHERE id = $2 RETURNING *', [newToken(), id, now()]),
    deleteAccount: id => sql.query('DELETE FROM accounts WHERE id = $1', [id]),
    /** Written at most every 20 s, so a polling bidder does not write on every poll. */
    touchAccount: id => sql.query('UPDATE accounts SET last_seen_at = $1::bigint WHERE id = $2 AND last_seen_at < $1::bigint - 20000', [now(), id]),
    setLastFields: (id, fields) => sql.query('UPDATE accounts SET last_fields = $1::jsonb, updated_at = $3 WHERE id = $2', [JSON.stringify(fields), id, now()]),
    /** Just what changes every few seconds: online status. */
    accountsLive: () => sql.query('SELECT id, last_seen_at FROM accounts'),

    /** Change markers, so the dashboard only downloads lists that changed. */
    async versions() {
      const r = await one(`SELECT
        (SELECT COALESCE(MAX(updated_at), 0) || '-' || COUNT(*) FROM bids) AS bids,
        (SELECT COALESCE(MAX(updated_at), 0) || '-' || COUNT(*) FROM accounts) AS accounts`);
      return { bids: String(r.bids), accounts: String(r.accounts) };
    },

    // ---------- tasks ----------
    /** Returns true when the task is new. */
    async addTask(task) {
      const r = await sql.query(
        'INSERT INTO tasks (slug, data, received_at) VALUES ($1, $2::jsonb, $3) ON CONFLICT (slug) DO NOTHING RETURNING slug',
        [task.slug, JSON.stringify(task), now()]);
      return r.length > 0;
    },
    async task(slug) {
      const r = await one('SELECT * FROM tasks WHERE slug = $1', [slug]);
      return r ? { ...r.data, received_at: r.received_at } : null;
    },

    // ---------- bids ----------
    async createBid(slug, accountId, status = 'queued') {
      const t = now();
      const r = await sql.query(
        `INSERT INTO bids (slug, account_id, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)
         ON CONFLICT (slug, account_id) DO NOTHING RETURNING id`, [slug, accountId, status, t]);
      return r[0]?.id ?? null;
    },

    bid: id => one(`${BID_SELECT(true)} WHERE b.id = $1`, [id]),

    async updateBid(id, patch) {
      const { sets, vals } = bidSets(patch, now());
      vals.push(id);
      await sql.query(`UPDATE bids SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
      return api.bid(id);
    },

    /** Change a bid only if it is currently in one of `from`. Returns the bid, or null. Atomic. */
    async transition(id, from, patch) {
      const { sets, vals } = bidSets(patch, now());
      vals.push(id, from);
      const r = await sql.query(
        `UPDATE bids SET ${sets.join(', ')} WHERE id = $${vals.length - 1} AND status = ANY($${vals.length}::text[]) RETURNING id`, vals);
      return r.length ? api.bid(id) : null;
    },

    recentBids: (limit = 150) => sql.query(`${BID_SELECT(false)} ORDER BY b.id DESC LIMIT $1`, [limit]),

    async counts() {
      const rows = await sql.query(`SELECT status, COUNT(*) AS n FROM bids WHERE status = ANY($1::text[]) GROUP BY status`,
        [['queued', 'drafting', 'review']]);
      return Object.fromEntries(rows.map(r => [r.status, r.n]));
    },

    async sentSince(accountId, since) {
      return (await one(`SELECT COUNT(*) AS n FROM bids WHERE account_id = $1 AND status = 'sent' AND finished_at >= $2`, [accountId, since])).n;
    },

    // ---------- drafting queue ----------

    /** Is there a draft waiting (or one whose function was cut off)? */
    async draftsWaiting() {
      return !!(await one(`SELECT 1 AS x FROM bids WHERE status = 'queued' OR (status = 'drafting' AND draft_started_at < $1) LIMIT 1`,
        [now() - DRAFT_STALE_MS]));
    },

    /**
     * Take one bid to draft. SKIP LOCKED + the status change mean two function
     * instances never draft the same bid. A bid cut off too often becomes an error.
     */
    async claimDraft() {
      const t = now();
      await sql.query(
        `UPDATE bids SET status = 'error', detail = 'Drafting was cut off repeatedly', updated_at = $1
         WHERE status = 'drafting' AND draft_started_at < $2 AND draft_tries >= $3`, [t, t - DRAFT_STALE_MS, MAX_DRAFT_TRIES]);
      const r = await sql.query(
        `UPDATE bids SET status = 'drafting', draft_started_at = $1, draft_tries = draft_tries + 1, updated_at = $1
         WHERE id = (
           SELECT id FROM bids
           WHERE status = 'queued' OR (status = 'drafting' AND draft_started_at < $2)
           ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED
         ) RETURNING id`, [t, t - DRAFT_STALE_MS]);
      return r[0]?.id ?? null;
    },

    // ---------- bidder ----------

    /**
     * Hand the oldest approved bid to an account's bidder - at most one in the
     * browser at a time, and at least `gap_sec` after the previous hand-out.
     * The account row is locked for the transaction, so two polls cannot both claim.
     */
    async claimNext(accountId, { sendTimeoutMs, maxTaskAgeMs }) {
      const out = await sql.tx(async q => {
        const t = now();
        const acc = (await q('SELECT * FROM accounts WHERE id = $1 FOR UPDATE', [accountId]))[0];
        if (!acc) return { id: null, changed: [] };

        // A bid the browser never reported back on is failed, so the queue moves on.
        const changed = (await q(
          `UPDATE bids SET status = 'failed', detail = 'No result from the browser in time', finished_at = $1, updated_at = $1
           WHERE account_id = $2 AND status = 'sending' AND claimed_at < $3 RETURNING id`,
          [t, accountId, t - sendTimeoutMs])).map(r => r.id);

        const busy = (await q(`SELECT 1 AS x FROM bids WHERE account_id = $1 AND status = 'sending' LIMIT 1`, [accountId])).length;
        const wait = acc.last_claim_at + acc.gap_sec * 1000 - t;
        if (busy || wait > 0) return { id: null, changed, waitMs: Math.max(0, wait) };

        // Too old to be worth sending: fail it instead of bidding on a stale task.
        changed.push(...(await q(
          `UPDATE bids b SET status = 'failed', detail = 'Task too old to bid on', finished_at = $1, updated_at = $1
           FROM tasks t WHERE t.slug = b.slug AND b.account_id = $2 AND b.status = 'approved' AND t.received_at < $3
           RETURNING b.id`, [t, accountId, t - maxTaskAgeMs])).map(r => r.id));

        const next = (await q(
          `SELECT id FROM bids WHERE account_id = $1 AND status = 'approved' ORDER BY approved_at, id LIMIT 1`, [accountId]))[0];
        if (!next) return { id: null, changed };
        await q(`UPDATE bids SET status = 'sending', claimed_at = $1, updated_at = $1 WHERE id = $2`, [t, next.id]);
        await q('UPDATE accounts SET last_claim_at = $1 WHERE id = $2', [t, accountId]);
        return { id: next.id, changed };
      });
      return { bid: out.id ? await api.bid(out.id) : null, timedOut: out.changed, waitMs: out.waitMs };
    },

    // ---------- meta ----------
    getMeta: async k => (await one('SELECT value FROM meta WHERE key = $1', [k]))?.value ?? null,
    setMeta: (k, v) => sql.query('INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [k, String(v)]),
  };
  return api;
}

function bidSets(patch, t) {
  const sets = ['updated_at = $1'], vals = [t];
  for (const [k, v] of Object.entries(patch)) {
    if (!BID_COLUMNS.includes(k)) throw new Error(`unknown bid column ${k}`);
    const json = JSON_COLUMNS.includes(k);
    vals.push(json && v != null ? JSON.stringify(v) : v);
    sets.push(`${k} = $${vals.length}${json ? '::jsonb' : ''}`);
  }
  return { sets, vals };
}

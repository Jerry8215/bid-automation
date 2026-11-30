const SCHEMA = `
  CREATE TABLE IF NOT EXISTS accounts (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS tasks (
    slug        TEXT PRIMARY KEY,
    data        JSONB NOT NULL,
    received_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS tasks_received ON tasks (received_at);
  CREATE TABLE IF NOT EXISTS clients (
    id           SERIAL PRIMARY KEY,
    account_id   TEXT NOT NULL DEFAULT '',
    name         TEXT NOT NULL DEFAULT '',
    country      TEXT NOT NULL DEFAULT '',
    title        TEXT NOT NULL DEFAULT '',
    url          TEXT NOT NULL DEFAULT '',
    stage        TEXT NOT NULL DEFAULT 'contacted',
    price        DOUBLE PRECISION,
    days         INTEGER,
    is_hourly    BOOLEAN NOT NULL DEFAULT FALSE,
    follow_up    TEXT NOT NULL DEFAULT '',
    notes        TEXT NOT NULL DEFAULT '',
    contacted_at BIGINT NOT NULL,
    updated_at   BIGINT NOT NULL
  );
  ALTER TABLE clients ADD COLUMN IF NOT EXISTS proposal TEXT NOT NULL DEFAULT '';
  CREATE INDEX IF NOT EXISTS clients_contacted ON clients (contacted_at);
  CREATE TABLE IF NOT EXISTS watchers (
    account_id TEXT PRIMARY KEY,
    key_hash   TEXT NOT NULL UNIQUE,
    settings   JSONB,
    status     JSONB,
    check_at   BIGINT NOT NULL DEFAULT 0,
    changed_at BIGINT NOT NULL DEFAULT 0,
    seen_at    BIGINT NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS signins (
    account_id  TEXT NOT NULL,
    id          TEXT NOT NULL,
    name        TEXT NOT NULL,
    project     TEXT NOT NULL DEFAULT '',
    url         TEXT NOT NULL DEFAULT '',
    at          BIGINT NOT NULL,
    received_at BIGINT NOT NULL,
    PRIMARY KEY (account_id, id)
  );
  CREATE INDEX IF NOT EXISTS signins_received ON signins (received_at);
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`;

/**
 * For a database made when this project still sent bids. Nothing is deleted: the old bids
 * table and columns stay, unused. New accounts no longer need a bidder token, and each
 * proposal that was sent is copied to its client, so it can still be read.
 */
const UPGRADE = `
  DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema()
        AND table_name = 'accounts' AND column_name = 'token' AND is_nullable = 'NO') THEN
      ALTER TABLE accounts ALTER COLUMN token DROP NOT NULL;
    END IF;
    IF to_regclass('bids') IS NOT NULL AND EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'clients' AND column_name = 'bid_id') THEN
      UPDATE clients c SET proposal = b.proposal FROM bids b
      WHERE b.id = c.bid_id AND c.proposal = '' AND b.proposal <> '';
    END IF;
  END $$;
`;

// Never *: older databases still have bidder tokens in this table.
const ACCOUNT = 'id, name, created_at, updated_at';
// Never the key hash.
const WATCHER = 'account_id, settings, status, check_at, changed_at, seen_at';
const CLIENT_COLUMNS = ['account_id', 'name', 'country', 'title', 'url', 'stage', 'price', 'days', 'is_hourly',
  'follow_up', 'notes', 'contacted_at'];
/** A follow-up date that has arrived, unless the client is finished or lost. $n is today, YYYY-MM-DD. */
const DUE = n => `(follow_up <> '' AND follow_up <= $${n} AND stage NOT IN ('done', 'lost'))`;
const DAY_MS = 86_400_000;

/**
 * @param sql an adapter from sql.js / sql-local.js
 * @param now clock, replaceable in tests
 */
export function createDb(sql, { now = () => Date.now() } = {}) {
  const one = async (text, params) => (await sql.query(text, params))[0] ?? null;

  let ready;
  const api = {
    sql,

    /** Creates or updates the tables once per function instance. */
    init() {
      ready ??= sql.exec(SCHEMA + UPGRADE).catch(async e => {
        // Two cold starts changing the same table at once: the loser just retries.
        if (!/already exists|duplicate key|concurrently updated|deadlock/i.test(e.message)) throw e;
        await sql.exec(SCHEMA + UPGRADE);
      }).catch(e => { ready = null; throw e; });
      return ready;
    },

    // ---------- accounts ----------
    accounts: () => sql.query(`SELECT ${ACCOUNT} FROM accounts ORDER BY created_at`),
    account: id => one(`SELECT ${ACCOUNT} FROM accounts WHERE id = $1`, [id]),

    async createAccount(name) {
      const base = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'account';
      for (let n = 1; n < 100; n++) {
        const id = n === 1 ? base : `${base}-${n}`;
        const r = await sql.query(
          `INSERT INTO accounts (id, name, created_at, updated_at) VALUES ($1, $2, $3, $3)
           ON CONFLICT (id) DO NOTHING RETURNING ${ACCOUNT}`, [id, String(name).slice(0, 80), now()]);
        if (r.length) return r[0];
      }
      throw new Error('could not pick an account id');
    },

    renameAccount: (id, name) => one(
      `UPDATE accounts SET name = $1, updated_at = $2 WHERE id = $3 RETURNING ${ACCOUNT}`, [String(name).slice(0, 80), now(), id]),
    /** Also ends its Client Watcher connection. Its clients and sign-ins stay. */
    async deleteAccount(id) {
      await api.deleteWatcher(id);
      await sql.query('DELETE FROM accounts WHERE id = $1', [id]);
    },

    /** Change markers, so the dashboard only downloads lists that changed. */
    async versions() {
      const r = await one(`SELECT
        (SELECT COALESCE(MAX(updated_at), 0) || '-' || COUNT(*) FROM accounts) AS accounts,
        (SELECT COALESCE(MAX(received_at), 0) || '-' || COUNT(*) FROM tasks) AS tasks,
        (SELECT COALESCE(MAX(updated_at), 0) || '-' || COUNT(*) FROM clients) AS clients,
        (SELECT COALESCE(MAX(received_at), 0) || '-' || COUNT(*) FROM signins) AS signins`);
      return {
        accounts: String(r.accounts), tasks: String(r.tasks), clients: String(r.clients),
        // Each sign-in is linked to its client, so it changes when clients do.
        signins: `${r.signins}|${r.clients}`,
      };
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

    /** Newest tasks, without the long description. */
    recentTasks: (limit = 100) => sql.query(
      `SELECT slug, received_at, data - 'description' AS data FROM tasks ORDER BY received_at DESC, slug LIMIT $1`, [limit]),

    /**
     * New tasks and new clients per day, oldest first. `dayStart` is the viewer's
     * midnight today; a day is 24 h back from there.
     */
    async dailyStats(dayStart, days = 14) {
      const end = dayStart + DAY_MS, from = end - days * DAY_MS;
      const perDay = (table, col) => sql.query(
        `SELECT ((${col} - $1::bigint) / ${DAY_MS})::int AS d, COUNT(*) AS n FROM ${table}
         WHERE ${col} >= $1::bigint AND ${col} < $2::bigint GROUP BY 1`, [from, end]);
      const [tasks, clients] = [await perDay('tasks', 'received_at'), await perDay('clients', 'contacted_at')];
      const out = Array.from({ length: days }, (_, i) => ({ day: from + i * DAY_MS, tasks: 0, clients: 0 }));
      for (const r of tasks) out[r.d].tasks = r.n;
      for (const r of clients) out[r.d].clients = r.n;
      return out;
    },

    // ---------- clients ----------

    /** One page of clients without their notes. `stage` can also be 'due'. */
    listClients({ q = '', account = '', stage = '', today, limit = 100 }) {
      const { where, vals } = clientFilter(q, account);
      let order = 'contacted_at DESC, id DESC';
      if (stage === 'due') {
        vals.push(today);
        where.push(DUE(vals.length));
        order = 'follow_up, id';
      } else if (stage) {
        vals.push(stage);
        where.push(`stage = $${vals.length}`);
      }
      vals.push(limit);
      return sql.query(
        `SELECT id, account_id, name, country, title, stage, follow_up, contacted_at, updated_at
         FROM clients WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT $${vals.length}`, vals);
    },

    /** How many clients are in each stage, plus `due` and `all`. */
    async clientCounts({ q = '', account = '', today }) {
      const { where, vals } = clientFilter(q, account);
      vals.push(today);
      const rows = await sql.query(
        `SELECT stage, COUNT(*) AS n, COUNT(*) FILTER (WHERE ${DUE(vals.length)}) AS due
         FROM clients WHERE ${where.join(' AND ')} GROUP BY stage ORDER BY stage`, vals);
      const out = { all: 0, due: 0 };
      for (const r of rows) { out[r.stage] = r.n; out.all += r.n; out.due += r.due; }
      return out;
    },

    /** Everything about one client. */
    client: id => one('SELECT * FROM clients WHERE id = $1', [id]),

    async createClient(data) {
      const row = { contacted_at: now(), ...data, updated_at: now() };
      const cols = [...CLIENT_COLUMNS, 'updated_at'].filter(k => row[k] !== undefined);
      const r = await sql.query(
        `INSERT INTO clients (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
        cols.map(k => row[k]));
      return api.client(r[0].id);
    },

    async updateClient(id, patch) {
      const cols = CLIENT_COLUMNS.filter(k => patch[k] !== undefined);
      if (cols.length) {
        await sql.query(
          `UPDATE clients SET ${cols.map((k, i) => `${k} = $${i + 1}`).join(', ')}, updated_at = $${cols.length + 1}
           WHERE id = $${cols.length + 2}`, [...cols.map(k => patch[k]), now(), id]);
      }
      return api.client(id);
    },

    deleteClient: id => sql.query('DELETE FROM clients WHERE id = $1', [id]),

    // ---------- Client Watcher ----------
    watchers: () => sql.query(`SELECT ${WATCHER} FROM watchers ORDER BY account_id`),
    watcher: id => one(`SELECT ${WATCHER} FROM watchers WHERE account_id = $1`, [id]),
    watcherByKey: hash => one('SELECT account_id, key_hash FROM watchers WHERE key_hash = $1', [hash]),

    /** A new key replaces the old one. The settings stay. */
    connectWatcher: (id, hash) => one(
      `INSERT INTO watchers (account_id, key_hash) VALUES ($1, $2)
       ON CONFLICT (account_id) DO UPDATE SET key_hash = EXCLUDED.key_hash, status = NULL, seen_at = 0, check_at = 0
       RETURNING ${WATCHER}`, [id, hash]),
    deleteWatcher: id => sql.query('DELETE FROM watchers WHERE account_id = $1', [id]),

    /** Null until the browser has sent its settings for the first time. */
    changeWatcher: (id, patch) => one(
      `UPDATE watchers SET settings = settings || $2::jsonb, changed_at = $3
       WHERE account_id = $1 AND settings IS NOT NULL RETURNING ${WATCHER}`, [id, JSON.stringify(patch), now()]),
    requestCheck: id => one(
      `UPDATE watchers SET check_at = $2 WHERE account_id = $1 AND seen_at > 0 RETURNING ${WATCHER}`, [id, now()]),

    /** Merged in one statement, so a report and a dashboard change cannot undo each other. */
    saveReport: ({ account_id: id, key_hash: hash }, { first, edits, status }) => one(
      `UPDATE watchers SET settings = COALESCE(settings, $3::jsonb) || $4::jsonb,
         status = COALESCE($5::jsonb, status), seen_at = $6
       WHERE account_id = $1 AND key_hash = $2 RETURNING ${WATCHER}`,
      [id, hash, JSON.stringify(first), JSON.stringify(edits), status && JSON.stringify(status), now()]),

    /** A browser that got no answer sends the same sign-in again; it is stored once. */
    addSignin: (account, e) => sql.query(
      `INSERT INTO signins (account_id, id, name, project, url, at, received_at) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (account_id, id) DO NOTHING`, [account, e.id, e.name, e.project, e.url, e.at, now()]),

    /**
     * Newest sign-ins, each with the client record it belongs to, if there is one. Names
     * repeat between people, so the project must match too, or the account when a project is missing.
     */
    recentSignins: (limit = 100) => sql.query(
      `SELECT s.*, c.id AS client_id FROM (SELECT * FROM signins ORDER BY received_at DESC, id LIMIT $1) s
       LEFT JOIN LATERAL (
         SELECT id FROM clients
         WHERE lower(name) = lower(s.name) AND (lower(title) = lower(s.project)
           OR ((title = '' OR s.project = '') AND account_id = s.account_id))
         ORDER BY (account_id = s.account_id) DESC, id DESC LIMIT 1) c ON TRUE
       ORDER BY s.at DESC, s.id`, [limit]),

    // ---------- meta ----------
    getMeta: async k => (await one('SELECT value FROM meta WHERE key = $1', [k]))?.value ?? null,
    setMeta: (k, v) => sql.query('INSERT INTO meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [k, String(v)]),
  };
  return api;
}

function clientFilter(q, account) {
  const where = ['TRUE'], vals = [];
  if (q) {
    vals.push(q);
    where.push(`strpos(lower(concat_ws(' ', name, title, country, notes)), lower($${vals.length})) > 0`);
  }
  if (account) {
    vals.push(account);
    where.push(`account_id = $${vals.length}`);
  }
  return { where, vals };
}

// SQLite store (node:sqlite, built into Node 22.13+): posts, one target per post x account x occurrence,
// attempt log, OAuth tokens, key/value state. Claiming a target is one atomic UPDATE ... RETURNING,
// so two schedulers sharing a database never publish the same target twice.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS posts (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  variants TEXT, media TEXT, link TEXT, link_title TEXT, hashtags TEXT,
  targets_spec TEXT, campaign TEXT, tags TEXT, thread INTEGER DEFAULT 1, lang TEXT,
  state TEXT NOT NULL DEFAULT 'scheduled',
  scheduled_at INTEGER NOT NULL,
  repeat_every TEXT, repeat_times INTEGER,
  source TEXT, base_dir TEXT, note TEXT, content_hash TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS posts_time ON posts(scheduled_at);
CREATE INDEX IF NOT EXISTS posts_hash ON posts(content_hash);
CREATE TABLE IF NOT EXISTS targets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  occurrence INTEGER NOT NULL DEFAULT 0,
  run_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  lease_until INTEGER,
  ambiguous INTEGER NOT NULL DEFAULT 0,
  progress TEXT,
  remote_id TEXT, remote_url TEXT,
  error TEXT, error_kind TEXT,
  published_at INTEGER,
  UNIQUE(post_id, account_id, occurrence)
);
CREATE INDEX IF NOT EXISTS targets_due ON targets(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS targets_account ON targets(account_id, published_at);
CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  kind TEXT, message TEXT, ms INTEGER
);
CREATE TABLE IF NOT EXISTS tokens (
  account_id TEXT PRIMARY KEY,
  access_token TEXT, refresh_token TEXT, expires_at INTEGER, refresh_expires_at INTEGER,
  author TEXT, name TEXT, updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);
`;

const POST_JSON = ['variants', 'media', 'hashtags', 'tags'];
const n = (v) => (v === undefined ? null : v);

function rowToPost(r) {
  if (!r) return null;
  const p = { ...r };
  for (const k of POST_JSON) p[k] = r[k] ? JSON.parse(r[k]) : k === 'variants' ? {} : [];
  p.thread = r.thread !== 0;
  return p;
}
function rowToTarget(r) {
  if (!r) return null;
  return { ...r, progress: r.progress ? JSON.parse(r.progress) : null, ambiguous: !!r.ambiguous };
}

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);

  const tx = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  };

  const api = {
    raw: db,
    close: () => db.close(),
    tx,

    insertPost(post, targets) {
      return tx(() => {
        db.prepare(`INSERT INTO posts (id,text,variants,media,link,link_title,hashtags,targets_spec,campaign,tags,thread,lang,state,scheduled_at,repeat_every,repeat_times,source,base_dir,note,content_hash,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          post.id, post.text, JSON.stringify(post.variants || {}), JSON.stringify(post.media || []), n(post.link), n(post.link_title),
          JSON.stringify(post.hashtags || []), n(post.targets_spec), n(post.campaign), JSON.stringify(post.tags || []), post.thread === false ? 0 : 1,
          n(post.lang), post.state, post.scheduled_at, n(post.repeat_every), n(post.repeat_times), n(post.source), n(post.base_dir), n(post.note),
          n(post.content_hash), post.created_at, post.created_at,
        );
        const ins = db.prepare('INSERT INTO targets (post_id,account_id,platform,occurrence,run_at,next_attempt_at) VALUES (?,?,?,?,?,?)');
        for (const t of targets) ins.run(post.id, t.account_id, t.platform, t.occurrence, t.run_at, t.run_at);
        return post.id;
      });
    },

    getPost(id) {
      const exact = db.prepare('SELECT * FROM posts WHERE id = ?').get(id);
      if (exact) return rowToPost(exact);
      const pref = db.prepare('SELECT * FROM posts WHERE id LIKE ? LIMIT 2').all(`${id}%`);
      return pref.length === 1 ? rowToPost(pref[0]) : null;
    },

    listPosts({ state, from, to, limit = 200, campaign } = {}) {
      const where = [];
      const args = [];
      if (state) { where.push('state = ?'); args.push(state); }
      if (campaign) { where.push('campaign = ?'); args.push(campaign); }
      if (from != null) { where.push('scheduled_at >= ?'); args.push(from); }
      if (to != null) { where.push('scheduled_at < ?'); args.push(to); }
      const sql = `SELECT * FROM posts ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY scheduled_at LIMIT ?`;
      return db.prepare(sql).all(...args, limit).map(rowToPost);
    },

    updatePost(id, fields) {
      const f = { ...fields, updated_at: Date.now() };
      for (const k of POST_JSON) if (k in f) f[k] = JSON.stringify(f[k]);
      const keys = Object.keys(f);
      db.prepare(`UPDATE posts SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => n(f[k])), id);
    },

    deletePost(id) { db.prepare('DELETE FROM targets WHERE post_id = ?').run(id); db.prepare('DELETE FROM posts WHERE id = ?').run(id); },

    findByHash(hash) { return rowToPost(db.prepare("SELECT * FROM posts WHERE content_hash = ? AND state != 'cancelled' LIMIT 1").get(hash)); },

    targetsFor(postId) { return db.prepare('SELECT * FROM targets WHERE post_id = ? ORDER BY occurrence, id').all(postId).map(rowToTarget); },
    getTarget(id) { return rowToTarget(db.prepare('SELECT * FROM targets WHERE id = ?').get(id)); },

    listTargets({ from, to, status, limit = 500 } = {}) {
      const where = [];
      const args = [];
      if (from != null) { where.push('t.run_at >= ?'); args.push(from); }
      if (to != null) { where.push('t.run_at < ?'); args.push(to); }
      if (status) { where.push(`t.status IN (${status.map(() => '?').join(',')})`); args.push(...status); }
      return db.prepare(`SELECT t.*, p.text AS post_text, p.campaign AS campaign, p.state AS post_state FROM targets t JOIN posts p ON p.id = t.post_id
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY t.run_at, t.id LIMIT ?`).all(...args, limit).map(rowToTarget);
    },

    /** Atomically lease due targets of approved posts. */
    claimDue(now, leaseMs, limit = 50) {
      return db.prepare(`UPDATE targets SET status = 'publishing', lease_until = ?
        WHERE id IN (
          SELECT t.id FROM targets t JOIN posts p ON p.id = t.post_id
          WHERE p.state = 'scheduled' AND t.status IN ('pending','retry') AND t.next_attempt_at <= ?
          ORDER BY t.next_attempt_at, t.id LIMIT ?)
        RETURNING *`).all(now + leaseMs, now, limit).map(rowToTarget).sort((a, b) => a.next_attempt_at - b.next_attempt_at || a.id - b.id);
    },

    /** Targets whose lease ran out mid-publish (process crashed or was killed). */
    staleLeases(now) {
      return db.prepare("SELECT * FROM targets WHERE status = 'publishing' AND lease_until < ?").all(now).map(rowToTarget);
    },

    updateTarget(id, fields) {
      const f = { ...fields };
      if ('progress' in f) f.progress = f.progress ? JSON.stringify(f.progress) : null;
      if ('ambiguous' in f) f.ambiguous = f.ambiguous ? 1 : 0;
      const keys = Object.keys(f);
      db.prepare(`UPDATE targets SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => n(f[k])), id);
    },

    setTargetsWhere(postId, fromStatuses, fields) {
      const keys = Object.keys(fields);
      db.prepare(`UPDATE targets SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE post_id = ? AND status IN (${fromStatuses.map(() => '?').join(',')})`)
        .run(...keys.map((k) => n(fields[k])), postId, ...fromStatuses);
    },

    publishedSince(accountId, since) {
      return db.prepare("SELECT published_at FROM targets WHERE account_id = ? AND status = 'published' AND published_at >= ? ORDER BY published_at").all(accountId, since).map((r) => r.published_at);
    },
    lastPublishedAt(accountId) {
      return db.prepare("SELECT MAX(published_at) AS t FROM targets WHERE account_id = ? AND status = 'published'").get(accountId)?.t ?? null;
    },

    logAttempt(targetId, at, ok, kind, message, ms) {
      db.prepare('INSERT INTO attempts (target_id, at, ok, kind, message, ms) VALUES (?,?,?,?,?,?)').run(targetId, at, ok ? 1 : 0, n(kind), n(message), n(ms));
    },
    attemptsFor(targetId) { return db.prepare('SELECT * FROM attempts WHERE target_id = ? ORDER BY id').all(targetId); },
    recentAttempts(limit = 30) {
      return db.prepare(`SELECT a.*, t.account_id, t.platform, t.post_id FROM attempts a JOIN targets t ON t.id = a.target_id ORDER BY a.id DESC LIMIT ?`).all(limit);
    },

    counts() {
      const rows = db.prepare('SELECT status, COUNT(*) AS c FROM targets GROUP BY status').all();
      return Object.fromEntries(rows.map((r) => [r.status, r.c]));
    },

    tokens: {
      get(accountId) { return db.prepare('SELECT * FROM tokens WHERE account_id = ?').get(accountId) || null; },
      set(accountId, t) {
        db.prepare(`INSERT INTO tokens (account_id, access_token, refresh_token, expires_at, refresh_expires_at, author, name, updated_at) VALUES (?,?,?,?,?,?,?,?)
          ON CONFLICT(account_id) DO UPDATE SET access_token=excluded.access_token, refresh_token=COALESCE(excluded.refresh_token, tokens.refresh_token),
          expires_at=excluded.expires_at, refresh_expires_at=COALESCE(excluded.refresh_expires_at, tokens.refresh_expires_at),
          author=COALESCE(excluded.author, tokens.author), name=COALESCE(excluded.name, tokens.name), updated_at=excluded.updated_at`)
          .run(accountId, n(t.access_token), n(t.refresh_token), n(t.expires_at), n(t.refresh_expires_at), n(t.author), n(t.name), Date.now());
      },
      all() { return db.prepare('SELECT * FROM tokens').all(); },
    },

    kv: {
      get(key) { const r = db.prepare('SELECT value FROM kv WHERE key = ?').get(key); return r ? JSON.parse(r.value) : null; },
      set(key, value) { db.prepare('INSERT INTO kv (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run(key, JSON.stringify(value), Date.now()); },
    },
  };
  return api;
}

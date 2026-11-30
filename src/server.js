// Small HTTP API next to the scheduler: health check, live calendar, and POST /api/posts so a Google Sheet,
// Notion, Airtable, Zapier, Make or n8n flow can drop posts into the queue.
import http from 'node:http';
import crypto from 'node:crypto';
import { importRows } from './posts.js';
import { buildReport } from './report.js';
import { postStatus } from './posts.js';

const MAX_BODY = 1_000_000;

export function createServer({ db, cfg, runNow, log = () => {}, now = () => Date.now() }) {
  const token = cfg.server?.apiToken || '';
  const authorized = (req, url) => {
    if (!token) return true;
    const given = (String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')) || url.searchParams.get('token') || '';
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const json = (res, status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data, null, 2)); };

  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        const last = db.kv.get('lastRun');
        const stale = last && now() - last.at > 15 * 60_000;
        return json(res, stale ? 503 : 200, { ok: !stale, lastRun: last, targets: db.counts(), accounts: cfg.accounts.map((a) => a.id) });
      }
      if (!authorized(req, url)) return json(res, 401, { error: 'missing or wrong API token (Authorization: Bearer <API_TOKEN>)' });

      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/calendar')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(buildReport({ db, cfg, now: now() }));
      }
      if (req.method === 'GET' && url.pathname === '/api/posts') {
        const posts = db.listPosts({ from: now() - 7 * 86400_000, limit: 500 }).map((p) => {
          const targets = db.targetsFor(p.id);
          return { id: p.id, scheduled_at: new Date(p.scheduled_at).toISOString(), status: postStatus(p, targets), text: p.text,
            targets: targets.map((t) => ({ account: t.account_id, status: t.status, url: t.remote_url, error: t.error, run_at: new Date(t.run_at).toISOString() })) };
        });
        return json(res, 200, { posts });
      }
      if (req.method === 'POST' && url.pathname === '/api/posts') {
        const body = await readJson(req);
        const rows = Array.isArray(body) ? body : Array.isArray(body?.posts) ? body.posts : [body];
        const r = importRows(rows, { cfg, db, now: now(), baseDir: cfg.baseDir, source: 'api' });
        const out = {
          added: r.added.map((a) => ({ id: a.post.id, state: a.post.state, scheduled_at: new Date(a.post.scheduled_at).toISOString(), accounts: [...new Set(a.targets.map((t) => t.account_id))], warnings: a.warnings })),
          skipped: r.skipped, errors: r.errors,
        };
        log(`[api] ${out.added.length} post(s) added, ${r.errors.length} rejected`);
        return json(res, r.added.length || r.skipped.length ? 201 : 400, out);
      }
      if (req.method === 'POST' && url.pathname === '/api/run') {
        const s = await runNow();
        return json(res, 200, s ? { published: s.published.length, retry: s.retry.length, failed: s.failed.length, deferred: s.deferred.length } : { busy: true });
      }
      return json(res, 404, { error: 'not found' });
    } catch (e) {
      return json(res, e.status || 500, { error: e.message });
    }
  });
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw Object.assign(new Error('body too large'), { status: 413 });
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw Object.assign(new Error('invalid JSON body'), { status: 400 }); }
}

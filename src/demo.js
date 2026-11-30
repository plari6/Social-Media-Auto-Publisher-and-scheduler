// Offline end-to-end demo: a fake API for all 7 platforms, a week-one launch calendar, simulated clock,
// injected failures (503, rate limit, timeout after the post went live), approval flow, HTML calendar.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakeApi, fakeAccounts } from './fakeapi.js';
import { DEFAULTS, buildAccounts, PROJECT_DIR } from './config.js';
import { openDb } from './db.js';
import { importRows } from './posts.js';
import { runDue } from './publisher.js';
import { buildReport } from './report.js';
import { MIN, formatLocal } from './util.js';

export async function runDemo({ out, log = console.log, minutes = 200 } = {}) {
  const dir = out ? path.resolve(out) : fs.mkdtempSync(path.join(os.tmpdir(), 'postpilot-demo-'));
  fs.mkdirSync(dir, { recursive: true });
  const dbFile = path.join(dir, 'demo.db');
  for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) fs.rmSync(f, { force: true });

  const fake = await startFakeApi();
  const db = openDb(dbFile);
  const cfg = {
    ...DEFAULTS,
    timezone: 'Europe/London',
    timeoutMs: 1500,
    utm: { ...DEFAULTS.utm, domains: ['acme.example'] },
    accounts: buildAccounts(fakeAccounts(fake.base)),
    baseDir: path.join(PROJECT_DIR, 'examples'),
    alerts: {},
  };
  try {
    const t0 = Math.ceil(Date.now() / MIN) * MIN;
    const rows = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'examples', 'demo-posts.json'), 'utf8'));
    log(`Demo clock starts ${formatLocal(t0, cfg.timezone)} (${cfg.timezone}). Fake APIs at ${fake.base}\n`);
    const imp = importRows(rows, { cfg, db, now: t0, baseDir: cfg.baseDir, source: 'demo' });
    log(`Imported ${imp.added.length} posts (${imp.added.reduce((n, a) => n + a.targets.length, 0)} deliveries), ${imp.errors.length} rejected:`);
    for (const e of imp.errors) log(`  ✗ row ${e.line}: ${e.error}`);
    for (const a of imp.added) {
      log(`  • ${a.post.id}  ${formatLocal(a.post.scheduled_at, cfg.timezone)}  ${a.post.state.padEnd(9)} -> ${[...new Set(a.targets.map((t) => t.account_id))].join(', ')}`);
      for (const w of [...new Set(a.warnings)].slice(0, 4)) log(`      ⚠ ${w}`);
    }

    // Failures a real week brings: X answers 503 once, LinkedIn hits a rate limit, a Mastodon post goes live
    // but the answer times out (ambiguous) - the Idempotency-Key makes the retry safe.
    fake.failNext({ match: 'POST /2/tweets', status: 503, body: { title: 'Service Unavailable' } });
    fake.failNext({ match: 'POST /rest/posts', status: 429, headers: { 'retry-after': '300' }, body: { message: 'Throttled' } });
    fake.failNext({ match: 'POST /api/v1/statuses', afterCreate: true, delayMs: 2500 });

    log('\nRunning the scheduler minute by minute...');
    const totals = { published: 0, retry: 0, failed: 0 };
    for (let m = 0; m <= minutes; m++) {
      const now = t0 + m * MIN;
      if (m === 90) {
        const draft = db.listPosts({ state: 'draft' })[0];
        if (draft) { db.updatePost(draft.id, { state: 'scheduled' }); log(`\n[${formatLocal(now, cfg.timezone).slice(11)}] client approved draft ${draft.id}`); }
      }
      const s = await runDue({ db, cfg, now, fetchImpl: fetch, log: (l) => log(`[${formatLocal(now, cfg.timezone).slice(11)}] ${l}`) });
      totals.published += s.published.length; totals.retry += s.retry.length; totals.failed += s.failed.length;
    }

    const html = buildReport({ db, cfg, now: t0 + minutes * MIN, title: 'ACME launch week - social calendar (demo)' });
    const reportFile = path.join(dir, 'calendar.html');
    fs.writeFileSync(reportFile, html);
    const counts = db.counts();
    log(`\nDone. Published ${totals.published} deliveries, ${totals.retry} retried, ${totals.failed} failed. Still planned: ${(counts.pending || 0) + (counts.retry || 0)} (repeat posts in the coming weeks).`);
    log(`Fake platforms received: ${Object.entries(fake.state.posts.reduce((a, p) => ({ ...a, [p.platform]: (a[p.platform] || 0) + 1 }), {})).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    log(`Calendar report: ${reportFile}`);
    return { dir, reportFile, totals, posts: fake.state.posts, counts };
  } finally {
    db.close();
    await fake.close();
  }
}

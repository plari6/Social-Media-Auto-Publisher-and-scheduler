// The scheduler tick: lease due targets, publish them (one account at a time, accounts in parallel),
// retry what can be retried, never post twice, and tell the owner about anything that needs a human.
import { getPlatform } from './platforms/index.js';
import { render } from './render.js';
import { createMediaLoader } from './media.js';
import { PublishError } from './http.js';
import { mapLimit, MIN, DAY, formatLocal } from './util.js';

const BACKOFF = [1, 5, 15, 30, 60, 120].map((m) => m * MIN);
const short = (s, n = 70) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

export async function runDue({
  db, cfg, now = Date.now(), fetchImpl = fetch, log = () => {}, notifier, dryRun = false, limit = 100, only,
} = {}) {
  const accounts = new Map(cfg.accounts.map((a) => [a.id, a]));
  const leaseMs = (cfg.leaseMinutes || 10) * MIN;
  const summary = { published: [], retry: [], deferred: [], failed: [], skipped: [], unknown: [], dryRun: [] };
  const problems = [];

  // 1. Targets left in "publishing" by a crashed run.
  for (const t of db.staleLeases(now)) {
    const p = safePlatform(t.platform);
    if (p?.safeRetry) {
      db.updateTarget(t.id, { status: 'retry', ambiguous: true, lease_until: null, next_attempt_at: now, error: 'previous run stopped mid-publish; retrying (platform rejects duplicates)' });
    } else {
      db.updateTarget(t.id, { status: 'unknown', ambiguous: true, lease_until: null, error: 'previous run stopped mid-publish: check the account, then `postpilot retry` if the post is missing' });
      summary.unknown.push(t);
      problems.push(`❓ ${t.account_id}: post ${t.post_id} may or may not be live (run stopped mid-publish)`);
    }
  }

  // 2. Lease everything due. Targets for a single post can be restricted with `only`.
  let due = db.claimDue(now, leaseMs, limit);
  if (only) {
    const keep = due.filter((t) => t.post_id === only);
    for (const t of due) if (t.post_id !== only) db.updateTarget(t.id, { status: t.attempts ? 'retry' : 'pending', lease_until: null });
    due = keep;
  }
  const byAccount = new Map();
  for (const t of due) {
    if (!byAccount.has(t.account_id)) byAccount.set(t.account_id, []);
    byAccount.get(t.account_id).push(t);
  }

  await mapLimit([...byAccount.entries()], cfg.concurrency || 4, async ([accountId, targets]) => {
    for (const t of targets) {
      const outcome = await publishTarget({ t, account: accounts.get(accountId), db, cfg, now, fetchImpl, log, dryRun, leaseMs });
      summary[outcome.result].push({ ...t, ...outcome });
      if (outcome.problem) problems.push(outcome.problem);
    }
  });

  db.kv.set('lastRun', { at: now, published: summary.published.length, failed: summary.failed.length, retry: summary.retry.length, deferred: summary.deferred.length });

  if (notifier && !dryRun) {
    if (problems.length) {
      await notifier.send(`⚠️ postpilot: ${problems.length} post(s) need attention\n${problems.join('\n')}`, { now });
    }
    if (cfg.alerts?.onPublish && summary.published.length) {
      await notifier.send(`✅ Published ${summary.published.length}:\n${summary.published.map((x) => `• ${x.account_id}: ${x.url || x.remote_id || 'ok'}`).join('\n')}`, { now });
    }
  }
  return summary;
}

function safePlatform(name) { try { return getPlatform(name); } catch { return null; } }

async function publishTarget({ t, account, db, cfg, now, fetchImpl, log, dryRun, leaseMs }) {
  const post = db.getPost(t.post_id);
  const release = (fields) => db.updateTarget(t.id, { lease_until: null, ...fields });
  if (!post) { release({ status: 'failed', error: 'post deleted' }); return { result: 'failed' }; }
  const tag = `${t.account_id} ${post.id}${t.occurrence ? `#${t.occurrence + 1}` : ''}`;

  if (!account || !account.enabled) {
    const error = account ? 'account disabled' : `account "${t.account_id}" is no longer configured`;
    release({ status: 'failed', error, error_kind: 'config' });
    return { result: 'failed', error, problem: `❌ ${tag}: ${error}` };
  }
  const p = getPlatform(account.platform);

  // Missed while the scheduler was offline: a stale "Happy Monday!" on Wednesday does more harm than good.
  const lateMs = now - t.run_at;
  // Only first tries on the original time: retries, cap deferrals and manual retries are expected to be late.
  const firstTry = t.attempts === 0 && t.next_attempt_at === t.run_at;
  if (firstTry && cfg.maxLateMinutes >= 0 && lateMs > cfg.maxLateMinutes * MIN) {
    const error = `skipped: due ${formatLocal(t.run_at, cfg.timezone)}, ${Math.round(lateMs / 3600_000)} h late (scheduler was offline; limit ${cfg.maxLateMinutes} min)`;
    release({ status: 'skipped', error, error_kind: 'late' });
    return { result: 'skipped', error, problem: `⏭️ ${tag}: ${error}. Reschedule with: postpilot reschedule ${post.id} --at "..."` };
  }

  // Per-account caps (X free tier: 17 per 24 h) and minimum spacing between posts.
  if (account.dailyCap) {
    const recent = db.publishedSince(account.id, now - DAY);
    if (recent.length >= account.dailyCap) {
      const next = recent[recent.length - account.dailyCap] + DAY + MIN;
      release({ status: t.attempts ? 'retry' : 'pending', next_attempt_at: next, error: `daily cap ${account.dailyCap} reached: moved to ${formatLocal(next, cfg.timezone)}` });
      log(`↷ ${tag}: daily cap reached, next try ${formatLocal(next, cfg.timezone)}`);
      return { result: 'deferred' };
    }
  }
  if (account.minGapMs) {
    const last = db.lastPublishedAt(account.id);
    if (last && now - last < account.minGapMs) {
      const next = last + account.minGapMs;
      release({ status: t.attempts ? 'retry' : 'pending', next_attempt_at: next });
      log(`↷ ${tag}: spacing posts, next try ${formatLocal(next, cfg.timezone)}`);
      return { result: 'deferred' };
    }
  }

  const rendered = render(post, account, cfg);
  if (dryRun) {
    release({ status: t.attempts ? 'retry' : 'pending' });
    log(`[dry-run] ${tag} -> ${p.label}: ${rendered.parts.length} part(s), ${rendered.media.length} image(s): ${short(rendered.parts[0])}`);
    return { result: 'dryRun', rendered };
  }

  const attempts = t.attempts + 1;
  const started = Date.now();
  const ctx = {
    fetchImpl, timeoutMs: cfg.timeoutMs, mediaTimeoutMs: Math.max(60_000, cfg.timeoutMs), tokens: db.tokens, log,
    loadMedia: createMediaLoader({ baseDir: post.base_dir || cfg.baseDir, fetchImpl }),
  };
  try {
    const res = await p.publish({
      account, rendered, ctx, post, progress: t.progress, idempotencyKey: `pp-${t.id}`,
      saveProgress: (progress) => db.updateTarget(t.id, { progress, lease_until: Date.now() + leaseMs }),
    });
    release({ status: 'published', attempts, remote_id: res.remoteId || null, remote_url: res.url || null, published_at: now, error: null, error_kind: null, progress: res.ids ? { ids: res.ids } : t.progress });
    db.logAttempt(t.id, now, true, null, res.url || res.remoteId, Date.now() - started);
    log(`✓ ${tag} -> ${p.label}${rendered.parts.length > 1 ? ` (${rendered.parts.length}-part thread)` : ''}: ${res.url || res.remoteId}`);
    return { result: 'published', url: res.url, remote_id: res.remoteId };
  } catch (err) {
    const e = err instanceof PublishError ? err : new PublishError(err?.message || String(err), { kind: 'transient' });
    db.logAttempt(t.id, now, false, e.kind, e.message, Date.now() - started);
    if (e.kind === 'duplicate' && t.ambiguous) {
      // An earlier attempt timed out after the platform had already accepted the post.
      release({ status: 'published', attempts, published_at: now, error: 'confirmed live by the platform duplicate check (earlier attempt timed out)', error_kind: null });
      log(`✓ ${tag}: already live (duplicate check after an ambiguous attempt)`);
      return { result: 'published' };
    }
    if (e.kind === 'ambiguous') {
      if (p.safeRetry && attempts < cfg.maxAttempts) {
        const next = now + MIN;
        release({ status: 'retry', attempts, ambiguous: true, next_attempt_at: next, error: e.message, error_kind: e.kind });
        log(`… ${tag}: ${e.message} -> safe retry`);
        return { result: 'retry', error: e.message };
      }
      release({ status: 'unknown', attempts, ambiguous: true, error: `${e.message} (may be live; not retried to avoid a double post)`, error_kind: e.kind });
      return { result: 'unknown', error: e.message, problem: `❓ ${tag}: ${short(e.message, 140)}. Check ${p.label}; run \`postpilot retry ${post.id}\` if it is missing` };
    }
    if (e.kind === 'rate_limit') {
      const next = now + Math.max(e.retryAfterMs || 0, MIN);
      // Rate limits do not use up attempts: the post goes out when the window resets.
      release({ status: 'retry', attempts: t.attempts, next_attempt_at: next, error: e.message, error_kind: e.kind });
      log(`… ${tag}: rate limited, next try ${formatLocal(next, cfg.timezone)}`);
      return { result: 'retry', error: e.message };
    }
    if (e.kind === 'transient' && attempts < cfg.maxAttempts) {
      const next = now + BACKOFF[Math.min(attempts - 1, BACKOFF.length - 1)];
      release({ status: 'retry', attempts, next_attempt_at: next, error: e.message, error_kind: e.kind });
      log(`… ${tag}: ${short(e.message, 120)} -> retry ${formatLocal(next, cfg.timezone)}`);
      return { result: 'retry', error: e.message };
    }
    release({ status: 'failed', attempts, error: e.message, error_kind: e.kind });
    log(`✗ ${tag}: ${e.message}`);
    const hint = e.kind === 'auth' ? ' (token expired or missing permission: run `postpilot accounts --verify`)'
      : e.kind === 'duplicate' ? ' (identical text was already posted: edit the copy)' : '';
    return { result: 'failed', error: e.message, problem: `❌ ${tag}: ${short(e.message, 160)}${hint}` };
  }
}

/** Put targets of a post back in the queue (after a fix). */
export function retryPost(db, postId, now = Date.now()) {
  const targets = db.targetsFor(postId).filter((t) => ['failed', 'unknown', 'skipped'].includes(t.status));
  for (const t of targets) {
    db.updateTarget(t.id, { status: 'retry', next_attempt_at: now, attempts: 0, error: null, error_kind: null, ambiguous: false, lease_until: null });
  }
  return targets.length;
}

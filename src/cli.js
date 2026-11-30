// postpilot CLI: plan, preview, approve, publish and monitor social posts across platforms.
import fs from 'node:fs';
import path from 'node:path';
import { loadDotEnv, loadConfig, PROJECT_DIR } from './config.js';
import { openDb } from './db.js';
import { getPlatform, missingFields } from './platforms/index.js';
import { buildPost, importRows, readCalendar, postStatus, nextFreeSlot } from './posts.js';
import { render } from './render.js';
import { runDue, retryPost } from './publisher.js';
import { createNotifier } from './notify.js';
import { buildReport } from './report.js';
import { adaptPost } from './adapt.js';
import { linkedinLogin, refreshExpiring } from './auth.js';
import { createServer } from './server.js';
import { runDemo } from './demo.js';
import { createRouterFromEnv, simulateOutage, createProvidersFromEnv } from './ai/index.js';
import { formatLocal, parseWhen, DAY } from './util.js';

const HELP = `postpilot - schedule and auto-publish social posts (LinkedIn, X, Bluesky, Mastodon, Telegram, Facebook, webhook)

Setup
  init                               copy config, .env and calendar examples into this folder
  accounts [--verify]                list connected accounts (--verify calls each API)
  auth linkedin [--account id] [--port 8765]   LinkedIn OAuth login, stores the 60-day token
  doctor [--ping] [--simulate-outage gemini]    check config, tokens, AI fallback chain
  notify-test                        send a test alert to the owner channels

Plan
  add --text "..." -p linkedin,x [--at "2026-12-01 09:00"|"tomorrow 09:30"|"+2h"|"now"]
      [--media img.png --alt "..."] [--link URL] [--hashtags a,b] [--campaign name]
      [--repeat 7d --times 4] [--draft] [--no-thread] [--adapt]    (no --at = next free queue slot)
  import <calendar.csv|.json> [--dry-run] [--adapt] [--draft]
  preview <id> | preview --text "..." -p x,bluesky   exactly what each platform will receive
  adapt <id> [--save]                AI rewrite per platform (multi-model fallback, rule fallback)
  edit <id> [--text "..."] [--platform x --text "..."]   change master text or one platform's version
  approve <id|all> | cancel <id> | delete <id> | reschedule <id> --at "..." | retry <id>
  slots [--count 10]                 next free queue slots

Publish
  run [--dry-run]                    publish everything due now (for cron / Task Scheduler)
  publish <id>                       publish one post right now
  start [--cron "* * * * *"] [--port 8080] [--no-server]   scheduler daemon + HTTP API

Monitor
  list [--days 30] [--status draft|scheduled|cancelled] [--campaign x] [--json]
  show <id>                          deliveries, links, errors, attempts
  status | history [--limit 30]
  report [--out calendar.html] [--days 30]   HTML content calendar for the client
  demo [--out dir]                   offline end-to-end demo with fake APIs

Global: --config <file> (default ./postpilot.config.json) --db <file> (default ./data/postpilot.db) --json --verbose`;

export function parseArgs(argv) {
  const flags = {};
  const pos = [];
  const multi = new Set(['media', 'alt']);
  const short = { p: 'platforms', t: 'text', h: 'help' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1)); break; }
    const m = a.match(/^--?([\w-]+)(?:=(.*))?$/);
    if (!m || /^-\d/.test(a)) { pos.push(a); continue; }
    let key = short[m[1]] || m[1];
    let value = m[2];
    if (key.startsWith('no-')) { flags[key.slice(3)] = false; continue; }
    if (value === undefined) {
      const next = argv[i + 1];
      if (next !== undefined && !/^--?[a-z]/i.test(next)) { value = next; i++; } else value = true;
    }
    if (multi.has(key)) (flags[key] ||= []).push(value);
    else flags[key] = value;
  }
  return { flags, pos };
}

function table(rows, cols) {
  if (!rows.length) return '(none)';
  const w = cols.map((c) => Math.min(c.max || 60, Math.max(c.title.length, ...rows.map((r) => String(r[c.key] ?? '').length))));
  const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  const line = (vals) => vals.map((v, i) => cut(String(v ?? ''), w[i]).padEnd(w[i])).join('  ').trimEnd();
  return [line(cols.map((c) => c.title)), line(w.map((n) => '-'.repeat(n))), ...rows.map((r) => line(cols.map((c) => r[c.key])))].join('\n');
}

const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

export async function main(argv, { out = console.log, err = console.error, env = process.env } = {}) {
  const { flags, pos } = parseArgs(argv);
  const cmd = pos.shift() || (flags.help ? 'help' : 'help');
  if (cmd === 'help' || flags.help) { out(HELP); return 0; }
  loadDotEnv();

  if (cmd === 'init') return init(out);
  if (cmd === 'demo') { await runDemo({ out: flags.out, log: out }); return 0; }

  let cfg;
  try { cfg = loadConfig({ file: flags.config, env }); } catch (e) { err(`Config error: ${e.message}`); return 2; }
  if (typeof flags.timezone === 'string') cfg.timezone = flags.timezone;
  const dbFile = flags.db || env.POSTPILOT_DB || path.join(cfg.baseDir, 'data', 'postpilot.db');
  const db = openDb(dbFile);
  const log = (l) => out(l);
  const verbose = flags.verbose ? log : () => {};
  const tz = cfg.timezone;
  const notifier = createNotifier({ alerts: cfg.alerts, db, log });

  const needPost = () => {
    const id = pos[0];
    if (!id) throw new Error(`Usage: postpilot ${cmd} <post id>`);
    const p = db.getPost(id);
    if (!p) throw new Error(`No post "${id}" (see: postpilot list)`);
    return p;
  };

  try {
    switch (cmd) {
      case 'accounts': {
        if (!cfg.accounts.length) { out('No accounts configured. Fill .env (see .env.example) or "accounts" in postpilot.config.json.'); return 1; }
        const rows = [];
        let bad = 0;
        for (const a of cfg.accounts) {
          const p = getPlatform(a.platform);
          const miss = missingFields(a);
          const tok = db.tokens.get(a.id);
          const row = { id: a.id, platform: p.label, label: a.label, cap: a.dailyCap ? `${a.dailyCap}/24h` : '-', state: !a.enabled ? 'disabled' : miss.length && !tok ? `missing ${miss.join(', ')}` : 'ready' };
          if (tok?.expires_at) row.state += ` (token until ${formatLocal(tok.expires_at, tz).slice(0, 10)})`;
          if (flags.verify && a.enabled) {
            try {
              const who = await p.verify(a, { fetchImpl: fetch, timeoutMs: cfg.timeoutMs, tokens: db.tokens });
              row.state = `✓ ${who.name || who.id}`;
            } catch (e) { row.state = `✗ ${e.message}`; bad++; }
          }
          rows.push(row);
        }
        out(flags.json ? JSON.stringify(rows, null, 2) : table(rows, [{ key: 'id', title: 'ACCOUNT' }, { key: 'platform', title: 'PLATFORM' }, { key: 'label', title: 'LABEL', max: 28 }, { key: 'cap', title: 'CAP' }, { key: 'state', title: 'STATE', max: 90 }]));
        return bad ? 1 : 0;
      }

      case 'auth': {
        if ((pos[0] || '').toLowerCase() !== 'linkedin') throw new Error('Usage: postpilot auth linkedin [--account id] (other platforms use keys in .env)');
        const accountId = flags.account || cfg.accounts.find((a) => a.platform === 'linkedin')?.id || 'linkedin';
        const rec = await linkedinLogin({ db, accountId, env, port: Number(flags.port) || 8765, log, openBrowser: flags.open !== false });
        out(`✓ LinkedIn connected for "${accountId}" as ${rec.name || rec.author}. Token valid until ${rec.expires_at ? formatLocal(rec.expires_at, tz) : '?'}${rec.refresh_token ? ' (auto-refresh enabled)' : ' - run this again before then'}.`);
        if (!cfg.accounts.some((a) => a.id === accountId)) out('Add LINKEDIN_CLIENT_ID to .env (already set) - the account is picked up automatically.');
        return 0;
      }

      case 'add': {
        const text = flags.file ? fs.readFileSync(flags.file, 'utf8') : flags.text;
        const media = (flags.media || []).map((m, i) => ({ src: m, alt: flags.alt?.[i] || '' }));
        const row = {
          text, platforms: flags.platforms || 'all', at: flags.at === true ? undefined : flags.at, media,
          link: flags.link, link_title: flags['link-title'], hashtags: flags.hashtags, campaign: flags.campaign,
          repeat: flags.repeat, times: flags.times, status: flags.draft ? 'draft' : flags.approved ? 'approved' : '', thread: flags.thread,
          lang: flags.lang, id: flags.id,
        };
        const b = buildPost(row, { cfg, db, baseDir: process.cwd(), source: 'cli' });
        if (b.duplicateOf) { out(`Same post already scheduled as ${b.duplicateOf}; nothing added.`); return 0; }
        if (flags.adapt) await applyAdapt(b.post, b.targets, cfg, env, log);
        db.insertPost(b.post, b.targets);
        out(`✓ ${b.post.state === 'draft' ? 'Draft saved' : 'Scheduled'} ${b.post.id} for ${formatLocal(b.post.scheduled_at, tz)} (${tz}) -> ${[...new Set(b.targets.map((t) => t.account_id))].join(', ')}${b.post.repeat_every ? `, ${b.post.repeat_times}x every ${b.post.repeat_every}` : ''}`);
        for (const w of new Set(b.warnings)) out(`  ⚠ ${w}`);
        if (b.post.state === 'draft') out(`  Approve with: postpilot approve ${b.post.id}`);
        return 0;
      }

      case 'import': {
        const file = pos[0];
        if (!file) throw new Error('Usage: postpilot import <calendar.csv|calendar.json>');
        const rows = readCalendar(file).map((r) => (flags.draft ? { ...r, status: 'draft' } : r));
        const r = importRows(rows, { cfg, db, baseDir: path.dirname(path.resolve(file)), source: path.basename(file), dryRun: true });
        if (flags.adapt && !flags['dry-run']) {
          for (const a of r.added) await applyAdapt(a.post, a.targets, cfg, env, log);
        }
        if (!flags['dry-run']) for (const a of r.added) db.insertPost(a.post, a.targets);
        const rows2 = r.added.map((a) => ({ line: a.line, id: a.post.id, when: formatLocal(a.post.scheduled_at, tz), state: a.post.state, to: [...new Set(a.targets.map((t) => t.account_id))].join(','), text: oneLine(a.post.text) }));
        if (flags.json) { out(JSON.stringify({ added: rows2, skipped: r.skipped, errors: r.errors }, null, 2)); return r.errors.length ? 1 : 0; }
        out(table(rows2, [{ key: 'line', title: 'ROW' }, { key: 'id', title: 'ID' }, { key: 'when', title: `WHEN (${tz})` }, { key: 'state', title: 'STATE' }, { key: 'to', title: 'ACCOUNTS', max: 40 }, { key: 'text', title: 'TEXT', max: 50 }]));
        const warn = r.added.flatMap((a) => [...new Set(a.warnings)].map((w) => `row ${a.line}: ${w}`));
        for (const w of warn) out(`  ⚠ ${w}`);
        for (const s of r.skipped) out(`  ↷ row ${s.line}: ${s.reason}`);
        for (const e of r.errors) out(`  ✗ row ${e.line}: ${e.error}`);
        out(`${flags['dry-run'] ? '[dry-run] would add' : 'Added'} ${r.added.length}, skipped ${r.skipped.length}, rejected ${r.errors.length}.`);
        return r.errors.length ? 1 : 0;
      }

      case 'preview': {
        let post, accountIds;
        if (flags.text) {
          const b = buildPost({ text: flags.text, platforms: flags.platforms || 'all', at: 'now', link: flags.link, hashtags: flags.hashtags, media: flags.media }, { cfg, db });
          post = b.post; accountIds = [...new Set(b.targets.map((t) => t.account_id))];
        } else {
          post = needPost(); accountIds = [...new Set(db.targetsFor(post.id).map((t) => t.account_id))];
        }
        for (const id of accountIds) {
          const account = cfg.accounts.find((a) => a.id === id);
          if (!account) { out(`\n== ${id}: account no longer configured`); continue; }
          const r = render(post, account, cfg);
          out(`\n== ${id} (${getPlatform(account.platform).label}) - ${r.parts.length} part(s), ${r.media.length} image(s)${r.cardLink ? `, link card ${r.cardLink}` : ''}`);
          r.parts.forEach((p, i) => out(`--- part ${i + 1}  [${r.measure[i]}/${r.max}]\n${p}`));
          for (const w of r.warnings) out(`  ⚠ ${w}`);
        }
        return 0;
      }

      case 'adapt': {
        const post = needPost();
        const targets = db.targetsFor(post.id);
        const res = await applyAdapt(post, targets, cfg, env, log, { force: true });
        for (const [k, v] of Object.entries(res.variants)) out(`\n== ${k} [${getPlatform(k).measure(v)}/${getPlatform(k).maxLength}]\n${v}`);
        if (flags.save && Object.keys(res.variants).length) { db.updatePost(post.id, { variants: { ...post.variants, ...res.variants } }); out(`\n✓ Saved ${Object.keys(res.variants).length} variant(s) to ${post.id}`); }
        else if (Object.keys(res.variants).length) out(`\nRun again with --save to keep these versions.`);
        return 0;
      }

      case 'edit': {
        const post = needPost();
        const live = db.targetsFor(post.id).some((t) => t.status === 'published' || t.status === 'publishing');
        if (live && !flags.force) throw new Error('Some deliveries are already live; edit anyway with --force (only the remaining ones change)');
        if (typeof flags.text !== 'string') throw new Error('Usage: postpilot edit <id> --text "..." [--platform x]');
        if (flags.platform) db.updatePost(post.id, { variants: { ...post.variants, [String(flags.platform)]: flags.text } });
        else db.updatePost(post.id, { text: flags.text });
        out(`✓ Updated ${post.id}${flags.platform ? ` (${flags.platform} version)` : ''}. Check with: postpilot preview ${post.id}`);
        return 0;
      }

      case 'approve': {
        const list = pos[0] === 'all' ? db.listPosts({ state: 'draft', limit: 5000 }) : [needPost()];
        for (const p of list) { db.updatePost(p.id, { state: 'scheduled' }); out(`✓ Approved ${p.id} (${formatLocal(p.scheduled_at, tz)})`); }
        if (!list.length) out('No drafts waiting for approval.');
        return 0;
      }
      case 'cancel': {
        const p = needPost();
        db.updatePost(p.id, { state: 'cancelled' });
        db.setTargetsWhere(p.id, ['pending', 'retry'], { status: 'cancelled' });
        out(`✓ Cancelled ${p.id}; nothing more will be published (live posts stay live).`);
        return 0;
      }
      case 'delete': {
        const p = needPost();
        db.deletePost(p.id);
        out(`✓ Deleted ${p.id} from the calendar.`);
        return 0;
      }
      case 'reschedule': {
        const p = needPost();
        if (!flags.at || flags.at === true) throw new Error('Usage: postpilot reschedule <id> --at "2026-12-02 10:00"');
        const at = parseWhen(flags.at, tz);
        const shift = at - p.scheduled_at;
        db.tx(() => {
          db.updatePost(p.id, { scheduled_at: at, state: p.state === 'cancelled' ? 'scheduled' : p.state });
          for (const t of db.targetsFor(p.id)) {
            if (['published', 'publishing'].includes(t.status)) continue;
            db.updateTarget(t.id, { run_at: t.run_at + shift, next_attempt_at: t.run_at + shift, status: 'pending', attempts: 0, error: null, error_kind: null, ambiguous: false });
          }
        });
        out(`✓ ${p.id} moved to ${formatLocal(at, tz)}`);
        return 0;
      }
      case 'retry': {
        const p = needPost();
        const n = retryPost(db, p.id);
        out(n ? `✓ ${n} delivery(ies) of ${p.id} queued again; they go out on the next run.` : 'Nothing to retry (no failed, skipped or unknown deliveries).');
        return 0;
      }

      case 'slots': {
        const n = Number(flags.count) || 10;
        const after = Date.now();
        const taken = new Set();
        for (let i = 0; i < n; i++) { const t = nextFreeSlot({ cfg, db, after, taken }); taken.add(t); out(formatLocal(t, tz) + `  (${new Date(t).toLocaleDateString('en-GB', { weekday: 'short', timeZone: tz })})`); }
        return 0;
      }

      case 'run': {
        await refreshTokensAndWarn({ db, cfg, env, notifier, log: verbose });
        const s = await runDue({ db, cfg, fetchImpl: fetch, log, notifier, dryRun: !!flags['dry-run'] });
        const total = Object.values(s).reduce((n, l) => n + l.length, 0);
        if (!total) out(`Nothing due. ${nextDueLine(db, tz)}`);
        else out(`Run: ${s.published.length} published, ${s.retry.length} retrying, ${s.deferred.length} deferred, ${s.failed.length} failed, ${s.skipped.length} skipped, ${s.unknown.length} unknown${s.dryRun.length ? `, ${s.dryRun.length} dry-run` : ''}.`);
        return s.failed.length || s.unknown.length ? 1 : 0;
      }
      case 'publish': {
        const p = needPost();
        if (p.state === 'cancelled') throw new Error('Post is cancelled');
        const now = Date.now();
        db.tx(() => {
          db.updatePost(p.id, { state: 'scheduled' });
          for (const t of db.targetsFor(p.id)) {
            if (t.occurrence === 0 && ['pending', 'retry'].includes(t.status)) db.updateTarget(t.id, { run_at: now, next_attempt_at: now });
          }
        });
        const s = await runDue({ db, cfg, fetchImpl: fetch, log, notifier, now, only: p.id });
        out(`${s.published.length} published, ${s.retry.length} retrying, ${s.failed.length} failed.`);
        return s.failed.length ? 1 : 0;
      }

      case 'start': return await startDaemon({ db, cfg, env, flags, log, notifier });

      case 'list': {
        const days = Number(flags.days) || 30;
        const from = flags.all ? undefined : Date.now() - 2 * DAY;
        const posts = db.listPosts({ state: typeof flags.status === 'string' ? flags.status : undefined, campaign: flags.campaign, from, to: flags.all ? undefined : Date.now() + days * DAY, limit: 1000 });
        const rows = posts.map((p) => {
          const targets = db.targetsFor(p.id);
          const next = targets.filter((t) => ['pending', 'retry'].includes(t.status)).sort((a, b) => a.next_attempt_at - b.next_attempt_at)[0];
          return { id: p.id, when: formatLocal(p.scheduled_at, tz), status: postStatus(p, targets), to: [...new Set(targets.map((t) => t.account_id))].join(','), repeat: p.repeat_every ? `${p.repeat_times}x/${p.repeat_every}` : '', next: next ? formatLocal(next.next_attempt_at, tz) : '', text: oneLine(p.text) };
        });
        if (flags.json) { out(JSON.stringify(rows, null, 2)); return 0; }
        out(table(rows, [{ key: 'id', title: 'ID' }, { key: 'when', title: `WHEN (${tz})` }, { key: 'status', title: 'STATUS' }, { key: 'to', title: 'ACCOUNTS', max: 36 }, { key: 'repeat', title: 'REPEAT' }, { key: 'text', title: 'TEXT', max: 48 }]));
        return 0;
      }
      case 'show': {
        const p = needPost();
        const targets = db.targetsFor(p.id);
        if (flags.json) { out(JSON.stringify({ post: p, targets }, null, 2)); return 0; }
        out(`${p.id}  ${postStatus(p, targets)}  ${formatLocal(p.scheduled_at, tz)} (${tz})${p.campaign ? `  campaign: ${p.campaign}` : ''}`);
        out(`\n${p.text}\n`);
        if (p.link) out(`link: ${p.link}`);
        if (p.media.length) out(`media: ${p.media.map((m) => `${m.src}${m.alt ? ` (alt: ${m.alt})` : ' (no alt text)'}`).join(', ')}`);
        if (Object.keys(p.variants).length) out(`platform versions: ${Object.keys(p.variants).join(', ')}`);
        out('');
        out(table(targets.map((t) => ({ acc: t.account_id, occ: t.occurrence + 1, when: formatLocal(t.run_at, tz), status: t.status, tries: t.attempts, result: t.remote_url || t.error || (t.status === 'retry' || t.status === 'pending' ? `next ${formatLocal(t.next_attempt_at, tz)}` : '') })),
          [{ key: 'acc', title: 'ACCOUNT' }, { key: 'occ', title: '#' }, { key: 'when', title: 'WHEN' }, { key: 'status', title: 'STATUS' }, { key: 'tries', title: 'TRIES' }, { key: 'result', title: 'LINK / ERROR', max: 90 }]));
        return 0;
      }
      case 'status': {
        const c = db.counts();
        const last = db.kv.get('lastRun');
        out(`Time zone: ${tz}   accounts: ${cfg.accounts.map((a) => a.id).join(', ') || '(none)'}`);
        out(`Deliveries: ${Object.entries(c).map(([k, v]) => `${k} ${v}`).join(', ') || 'none yet'}`);
        out(`Drafts waiting for approval: ${db.listPosts({ state: 'draft', limit: 5000 }).length}`);
        out(`Last run: ${last ? `${formatLocal(last.at, tz)} (${last.published} published, ${last.failed} failed)` : 'never'}`);
        out(nextDueLine(db, tz));
        for (const t of db.tokens.all()) if (t.expires_at) out(`LinkedIn token ${t.account_id}: valid until ${formatLocal(t.expires_at, tz)}${t.expires_at - Date.now() < 7 * DAY ? '  ⚠ renew: postpilot auth linkedin' : ''}`);
        const problems = db.listTargets({ status: ['failed', 'unknown', 'skipped'], limit: 20 });
        if (problems.length) { out('\nNeeds attention:'); for (const t of problems) out(`  ${t.status.padEnd(8)} ${t.account_id} ${t.post_id}: ${oneLine(t.error)}`); }
        return 0;
      }
      case 'history': {
        const rows = db.recentAttempts(Number(flags.limit) || 30).map((a) => ({ at: formatLocal(a.at, tz), acc: a.account_id, post: a.post_id, ok: a.ok ? '✓' : `✗ ${a.kind}`, ms: a.ms, msg: oneLine(a.message) }));
        out(table(rows, [{ key: 'at', title: 'AT' }, { key: 'acc', title: 'ACCOUNT' }, { key: 'post', title: 'POST' }, { key: 'ok', title: 'RESULT' }, { key: 'ms', title: 'MS' }, { key: 'msg', title: 'DETAIL', max: 80 }]));
        return 0;
      }
      case 'report': {
        const file = path.resolve(typeof flags.out === 'string' ? flags.out : 'calendar.html');
        fs.writeFileSync(file, buildReport({ db, cfg, futureDays: Number(flags.days) || 30, title: typeof flags.title === 'string' ? flags.title : 'Social media calendar' }));
        out(`✓ Calendar written to ${file}`);
        return 0;
      }

      case 'doctor': return await doctor({ db, cfg, env, flags, out });
      case 'notify-test': {
        if (!notifier.configured) { out('No alert channel set (ALERT_WEBHOOK_URL or ALERT_TELEGRAM_BOT_TOKEN + ALERT_TELEGRAM_CHAT_ID). Alerts go to the console.'); return 1; }
        const ok = await notifier.send('✅ postpilot test alert: failures, expiring tokens and skipped posts will arrive here.');
        out(ok ? `✓ Sent to ${notifier.channels.join(', ')}` : '✗ Could not deliver (see errors above)');
        return ok ? 0 : 1;
      }
      default:
        err(`Unknown command "${cmd}". Run: postpilot help`);
        return 2;
    }
  } catch (e) {
    err(`Error: ${e.message}`);
    if (flags.verbose) err(e.stack);
    return 1;
  } finally {
    if (cmd !== 'start') db.close();
  }
}

function nextDueLine(db, tz) {
  const next = db.listTargets({ status: ['pending', 'retry'], from: 0, limit: 5000 }).filter((t) => t.post_state === 'scheduled').sort((a, b) => a.next_attempt_at - b.next_attempt_at)[0];
  return next ? `Next: ${next.account_id} ${next.post_id} at ${formatLocal(next.next_attempt_at, tz)}` : 'Nothing scheduled.';
}

async function applyAdapt(post, targets, cfg, env, log, { force = false } = {}) {
  const platforms = [...new Set(targets.map((t) => t.platform))];
  if (!force && Object.keys(post.variants || {}).length) return { variants: {} };
  const res = await adaptPost(post, platforms, { brand: cfg.brand, env, log });
  log(res.source.startsWith('ai:') ? `  ✨ AI versions by ${res.source.slice(3)} for ${Object.keys(res.variants).join(', ')}` : `  (AI unavailable: rule-based formatting is used)`);
  if (!force) post.variants = { ...res.variants, ...(post.variants || {}) };
  return res;
}

async function refreshTokensAndWarn({ db, cfg, env, notifier, log }) {
  const res = await refreshExpiring({ db, env, log });
  for (const r of res) {
    if (r.refreshed) continue;
    const msg = r.expired ? `❌ LinkedIn token for ${r.account} has EXPIRED: posts to it will fail. Run: postpilot auth linkedin --account ${r.account}`
      : `⚠️ LinkedIn token for ${r.account} expires ${formatLocal(r.expiresAt, cfg.timezone)}. Renew: postpilot auth linkedin --account ${r.account}`;
    await notifier.send(msg, { key: `token:${r.account}` });
  }
}

async function startDaemon({ db, cfg, env, flags, log, notifier }) {
  const { default: cron } = await import('node-cron');
  const expr = typeof flags.cron === 'string' ? flags.cron : cfg.cron;
  if (!cron.validate(expr)) throw new Error(`Invalid cron expression "${expr}"`);
  let busy = null;
  const runNow = async () => {
    if (busy) return null;
    busy = (async () => {
      try {
        const s = await runDue({ db, cfg, fetchImpl: fetch, log, notifier });
        return s;
      } catch (e) { log(`run failed: ${e.message}`); return null; } finally { busy = null; }
    })();
    return busy;
  };
  cron.schedule(expr, () => { runNow(); }, { timezone: cfg.timezone });
  cron.schedule('0 8 * * *', () => refreshTokensAndWarn({ db, cfg, env, notifier, log }).catch((e) => log(`token check failed: ${e.message}`)), { timezone: cfg.timezone });
  await refreshTokensAndWarn({ db, cfg, env, notifier, log });
  log(`postpilot scheduler running: "${expr}" (${cfg.timezone}), accounts: ${cfg.accounts.map((a) => a.id).join(', ') || 'none'}`);
  log(nextDueLine(db, cfg.timezone));
  if (flags.server !== false) {
    const port = Number(flags.port) || cfg.server.port;
    const server = createServer({ db, cfg, runNow, log });
    await new Promise((r) => server.listen(port, () => r(undefined)));
    log(`HTTP: http://localhost:${port}/calendar  /health  POST /api/posts${cfg.server.apiToken ? ' (Bearer API_TOKEN)' : '  ⚠ set API_TOKEN before exposing this port'}`);
  }
  await runNow();
  await new Promise((resolve) => {
    const stop = () => { log('stopping...'); resolve(undefined); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  if (busy) await busy;
  db.close();
  return 0;
}

async function doctor({ db, cfg, env, flags, out }) {
  let problems = 0;
  out(`Config: ${cfg.file || '(none - env only)'}   time zone: ${cfg.timezone}   approval: ${cfg.requireApproval ? 'required' : 'off'}`);
  out(`Slots: ${cfg.slots.join(', ')}   late limit: ${cfg.maxLateMinutes} min   retries: ${cfg.maxAttempts}`);
  out(`UTM: ${cfg.utm.enabled ? `on (source=${cfg.utm.source}, medium=${cfg.utm.medium}, own domains: ${cfg.utm.domains.join(', ') || 'post link only'})` : 'off'}`);
  out('\nAccounts:');
  if (!cfg.accounts.length) { out('  none - fill .env from .env.example'); problems++; }
  for (const a of cfg.accounts) {
    const miss = missingFields(a);
    const tok = db.tokens.get(a.id);
    const ok = !miss.length || tok;
    if (!ok) problems++;
    out(`  ${ok ? '✓' : '✗'} ${a.id} (${getPlatform(a.platform).label})${miss.length && !tok ? `: missing ${miss.join(', ')}` : ''}${tok?.expires_at ? `, token until ${formatLocal(tok.expires_at, cfg.timezone).slice(0, 10)}` : ''}`);
  }
  const alerts = createNotifier({ alerts: cfg.alerts });
  out(`\nAlerts: ${alerts.configured ? alerts.channels.join(', ') : 'console only (set ALERT_WEBHOOK_URL or ALERT_TELEGRAM_*)'}`);
  out(`\nAI (per-platform rewrites, ${cfg.aiAdapt ? 'auto on import' : 'on demand: --adapt / postpilot adapt'}):`);
  const simulate = typeof flags['simulate-outage'] === 'string' ? flags['simulate-outage'].split(',') : [];
  const providers = simulateOutage(createProvidersFromEnv(env), simulate);
  const ai = createRouterFromEnv(env, { providers });
  const st = ai.status();
  const enabled = st.filter((s) => s.enabled);
  out(`  chain: ${st.length} models, ${enabled.length} usable${enabled.length ? '' : ' (no AI key: rule-based formatting only, which still works)'}`);
  for (const s of st) {
    let line = `  ${s.enabled ? '•' : '-'} ${s.id}${s.enabled ? '' : `  (${s.disabledReason})`}`;
    if (flags.ping && s.enabled) {
      const t = Date.now();
      try {
        await ai.generate({ only: s.id, messages: [{ role: 'user', content: 'Reply with the word OK.' }], maxTokens: 1024, timeoutMs: 15_000 });
        line += `  ✓ ${Date.now() - t} ms`;
      } catch (e) { line += `  ✗ ${e.kind || ''} ${oneLine(e.message).slice(0, 80)}`; }
    }
    out(line);
  }
  if (simulate.length) {
    out(`\nSimulated outage of ${simulate.join(', ')}: testing the chain...`);
    try {
      const r = await ai.generate({ messages: [{ role: 'user', content: 'Reply with the word OK.' }], maxTokens: 1024 });
      out(`  ✓ answered by ${r.target} after ${r.attempts.filter((a) => !a.ok).length} failed attempt(s)`);
    } catch (e) { out(`  ✗ every model failed (${e.message}) -> rule-based fallback keeps publishing working`); }
  }
  out(problems ? `\n${problems} problem(s) found.` : '\nAll good.');
  return problems ? 1 : 0;
}

function init(out) {
  const copies = [
    ['postpilot.config.example.json', 'postpilot.config.json'],
    ['.env.example', '.env'],
    ['examples/calendar.csv', 'calendar.csv'],
  ];
  for (const [src, dst] of copies) {
    if (fs.existsSync(dst)) { out(`• ${dst} exists, kept`); continue; }
    fs.copyFileSync(path.join(PROJECT_DIR, src), dst);
    out(`✓ created ${dst}`);
  }
  if (!fs.existsSync('media')) {
    fs.cpSync(path.join(PROJECT_DIR, 'examples', 'media'), 'media', { recursive: true });
    out('✓ created media/ (sample images used by calendar.csv)');
  }
  out('\nNext: fill .env with your keys, then run:  postpilot accounts --verify  ->  postpilot import calendar.csv --dry-run  ->  postpilot start');
  return 0;
}


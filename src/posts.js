// Create posts from CLI flags, CSV/JSON calendars or the HTTP API. Validates everything before saving,
// so problems show up at import time and not at 9:00 on launch day.
import fs from 'node:fs';
import path from 'node:path';
import { resolveTargets } from './config.js';
import { parseMediaField, checkMedia } from './media.js';
import { render, hasErrors } from './render.js';
import { getPlatform } from './platforms/index.js';
import { parseWhen, parseDuration, zonedParts, zonedToUtc, addLocalDays, newId, sha256, parseCsv, DAY, MIN } from './util.js';

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** "Mon-Fri 09:00" | "daily 08:30" | "Sat,Sun 10:00" | "weekdays 12:00" | "09:00" -> { days:Set, h, mi } */
export function parseSlot(spec) {
  const m = String(spec).trim().toLowerCase().match(/^(?:([a-z,\- ]+)\s+)?(\d{1,2}):(\d{2})$/);
  if (!m) throw new Error(`Invalid slot "${spec}" (use "Mon-Fri 09:00", "daily 12:30", "Sat 10:00")`);
  const days = new Set();
  const dayPart = (m[1] || 'daily').replace(/\s+/g, '');
  for (const piece of dayPart.split(',')) {
    if (['daily', 'everyday', 'all'].includes(piece)) [0, 1, 2, 3, 4, 5, 6].forEach((d) => days.add(d));
    else if (piece === 'weekdays') [1, 2, 3, 4, 5].forEach((d) => days.add(d));
    else if (piece === 'weekends') [0, 6].forEach((d) => days.add(d));
    else {
      const [a, b] = piece.split('-').map((x) => DAY_NAMES.indexOf(x.slice(0, 3)));
      if (a < 0 || (b !== undefined && b < 0)) throw new Error(`Invalid day in slot "${spec}"`);
      if (b === undefined) days.add(a);
      else for (let d = a; ; d = (d + 1) % 7) { days.add(d); if (d === b) break; }
    }
  }
  return { days, h: Number(m[2]), mi: Number(m[3]) };
}

/** Next queue slot after `after` that no other post occupies. */
export function nextFreeSlot({ cfg, db, after, taken = new Set() }) {
  const slots = (cfg.slots || []).map(parseSlot);
  if (!slots.length) throw new Error('No posting slots configured (config "slots" or POST_SLOTS)');
  const busy = new Set(db.listPosts({ from: after, to: after + 120 * DAY, limit: 5000 }).filter((p) => p.state !== 'cancelled').map((p) => p.scheduled_at));
  const start = zonedParts(after, cfg.timezone);
  for (let d = 0; d < 120; d++) {
    const cands = [];
    for (const s of slots) {
      const t = zonedToUtc({ y: start.y, m: start.m, d: start.d + d, h: s.h, mi: s.mi, s: 0 }, cfg.timezone);
      if (s.days.has(zonedParts(t, cfg.timezone).weekday)) cands.push(t);
    }
    for (const t of cands.sort((a, b) => a - b)) if (t > after && !busy.has(t) && !taken.has(t)) return t;
  }
  throw new Error('No free slot in the next 120 days');
}

const pick = (row, ...keys) => {
  for (const k of keys) if (row[k] != null && String(row[k]).trim() !== '') return row[k];
  return undefined;
};

/**
 * Normalise one input row (CLI, CSV, JSON, API) into a post + targets. Throws on hard errors.
 * Returns { post, targets, renders, warnings, duplicateOf }.
 */
export function buildPost(row, { cfg, db, now = Date.now(), baseDir = process.cwd(), source = 'cli', taken, allowPast = false }) {
  const text = String(pick(row, 'text', 'content', 'message', 'post', 'copy') ?? '').trim();
  const variants = { ...(typeof row.variants === 'object' && row.variants ? row.variants : {}) };
  for (const [k, v] of Object.entries(row)) {
    const m = k.match(/^(?:text|copy)[_:.-](\w[\w-]*)$/i);
    if (m && String(v).trim()) variants[m[1].toLowerCase()] = String(v).trim();
  }
  if (!text && !Object.keys(variants).length) throw new Error('Post has no text');

  const spec = pick(row, 'platforms', 'channels', 'accounts', 'targets', 'networks') ?? 'all';
  const accountIds = resolveTargets(spec, cfg.accounts);

  let at;
  const when = pick(row, 'at', 'when', 'scheduled_at', 'publish_at', 'datetime');
  const date = pick(row, 'date');
  if (when != null) at = typeof when === 'number' ? when : parseWhen(when, cfg.timezone, now);
  else if (date) at = parseWhen(`${date} ${pick(row, 'time') || '09:00'}`, cfg.timezone, now);
  else at = nextFreeSlot({ cfg, db, after: now, taken });
  if (!allowPast && at < now - 5 * MIN) throw new Error(`Time is in the past (${new Date(at).toISOString()}); use "now" to post immediately`);

  const media = parseMediaField(row.media ?? row.images ?? row.image);
  const mediaProblems = checkMedia(media, baseDir);
  if (mediaProblems.length) throw new Error(mediaProblems.join('; '));

  const hashtags = Array.isArray(row.hashtags) ? row.hashtags : String(row.hashtags || '').split(/[\s,]+/).filter(Boolean);
  const tags = Array.isArray(row.tags) ? row.tags : String(row.tags || '').split(/[,;]+/).map((s) => s.trim()).filter(Boolean);
  const repeatEvery = pick(row, 'repeat', 'every', 'repeat_every');
  const repeatTimes = repeatEvery ? Math.min(52, Math.max(1, Number(pick(row, 'times', 'repeat_times') ?? 4))) : null;
  if (repeatEvery) parseDuration(repeatEvery);
  const status = String(pick(row, 'status', 'state') || '').toLowerCase();
  const threadVal = pick(row, 'thread');

  const post = {
    id: String(pick(row, 'id') || newId('p')),
    text: text || Object.values(variants)[0],
    variants,
    media,
    link: pick(row, 'link', 'url') ? String(pick(row, 'link', 'url')).trim() : null,
    link_title: pick(row, 'link_title', 'title') ?? null,
    hashtags,
    targets_spec: Array.isArray(spec) ? spec.join(',') : String(spec),
    campaign: pick(row, 'campaign') ?? null,
    tags,
    thread: threadVal === undefined ? true : !/^(0|false|no|off)$/i.test(String(threadVal)),
    lang: pick(row, 'lang', 'language') ?? null,
    state: status === 'draft' || (cfg.requireApproval && status !== 'approved' && status !== 'scheduled') ? 'draft' : 'scheduled',
    scheduled_at: at,
    repeat_every: repeatEvery ?? null,
    repeat_times: repeatTimes,
    source,
    base_dir: baseDir,
    note: pick(row, 'note', 'notes') ?? null,
    created_at: now,
  };
  post.content_hash = sha256(JSON.stringify([post.text, variants, [...accountIds].sort(), at, media.map((m) => m.src)]));

  const occurrences = [at];
  if (repeatEvery) {
    const ms = parseDuration(repeatEvery);
    for (let i = 1; i < repeatTimes; i++) {
      const prev = occurrences[i - 1];
      occurrences.push(ms % DAY === 0 ? addLocalDays(prev, ms / DAY, cfg.timezone) : prev + ms);
    }
  }
  const targets = [];
  const renders = [];
  const warnings = [];
  for (const id of accountIds) {
    const account = cfg.accounts.find((a) => a.id === id);
    const r = render(post, account, cfg);
    renders.push(r);
    for (const w of r.warnings) warnings.push(`${id}: ${w}`);
    if (hasErrors(r)) throw new Error(r.warnings.filter((w) => w.startsWith('ERROR')).map((w) => `${id}: ${w.slice(6)}`).join('; '));
    occurrences.forEach((runAt, occurrence) => targets.push({ account_id: id, platform: getPlatform(account.platform).name, occurrence, run_at: runAt }));
  }
  const dup = db.findByHash(post.content_hash);
  return { post, targets, renders, warnings, duplicateOf: dup ? dup.id : null };
}

/** Read a calendar file (CSV, JSON array, or { posts: [...] }). */
export function readCalendar(file) {
  const text = fs.readFileSync(file, 'utf8');
  const ext = path.extname(file).toLowerCase();
  if (ext === '.json') {
    const data = JSON.parse(text);
    return Array.isArray(data) ? data : data.posts || [];
  }
  if (ext === '.jsonl' || ext === '.ndjson') return text.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
  return parseCsv(text);
}

/** Import many rows; each row is validated on its own so one bad row does not block the rest. */
export function importRows(rows, { cfg, db, now = Date.now(), baseDir, source = 'import', dryRun = false, onRow }) {
  const result = { added: [], skipped: [], errors: [] };
  const taken = new Set();
  rows.forEach((row, i) => {
    const line = i + 2;
    try {
      const b = buildPost(row, { cfg, db, now, baseDir, source, taken });
      if (b.duplicateOf) { result.skipped.push({ line, reason: `already imported as ${b.duplicateOf}` }); return; }
      if (db.getPost(b.post.id) && row.id) { result.skipped.push({ line, reason: `id ${b.post.id} exists` }); return; }
      taken.add(b.post.scheduled_at);
      if (!dryRun) db.insertPost(b.post, b.targets);
      result.added.push({ line, ...b });
      onRow?.({ line, ...b });
    } catch (e) {
      result.errors.push({ line, error: e.message });
    }
  });
  return result;
}

/** Overall state of a post from its targets. */
export function postStatus(post, targets) {
  if (post.state === 'draft') return 'draft';
  if (post.state === 'cancelled') return 'cancelled';
  const s = targets.map((t) => t.status);
  if (s.every((x) => x === 'published')) return 'published';
  if (s.some((x) => x === 'publishing')) return 'publishing';
  const open = s.some((x) => x === 'pending' || x === 'retry');
  const bad = s.some((x) => ['failed', 'unknown', 'skipped'].includes(x));
  if (open) return s.some((x) => x === 'published') ? 'partly published' : bad ? 'needs attention' : 'scheduled';
  return s.some((x) => x === 'published') ? 'partial' : 'failed';
}

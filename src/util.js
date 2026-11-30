// Small helpers: time zones without a library, durations, ids, CSV, concurrency.
import crypto from 'node:crypto';

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

/** "90s" | "15m" | "2h" | "7d" | "2w" | number(ms) -> ms */
export function parseDuration(value) {
  if (typeof value === 'number') return value;
  const m = String(value || '').trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|min|h|d|w)?$/i);
  if (!m) throw new Error(`Invalid duration "${value}" (use 30m, 2h, 7d, 2w)`);
  const n = Number(m[1]);
  const unit = (m[2] || 'm').toLowerCase();
  const mult = { ms: 1, s: 1000, m: MIN, min: MIN, h: HOUR, d: DAY, w: 7 * DAY }[unit];
  return Math.round(n * mult);
}

const dtfCache = new Map();
function dtf(tz) {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short',
    });
    dtfCache.set(tz, f);
  }
  return f;
}

export function isValidTimeZone(tz) {
  try { dtf(tz); return true; } catch { return false; }
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** UTC ms -> wall-clock parts in a time zone. */
export function zonedParts(ms, tz) {
  const p = Object.fromEntries(dtf(tz).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return {
    y: Number(p.year), m: Number(p.month), d: Number(p.day),
    h: Number(p.hour), mi: Number(p.minute), s: Number(p.second),
    weekday: WEEKDAYS.indexOf(p.weekday),
  };
}

export function tzOffsetMs(tz, ms) {
  const p = zonedParts(ms, tz);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Wall-clock time in a zone -> UTC ms. Times inside a DST gap move forward; repeated times take the first one. */
export function zonedToUtc({ y, m, d, h = 0, mi = 0, s = 0 }, tz) {
  const guess = Date.UTC(y, m - 1, d, h, mi, s);
  const t1 = guess - tzOffsetMs(tz, guess);
  const t2 = guess - tzOffsetMs(tz, t1);
  const ok = (t) => t + tzOffsetMs(tz, t) === guess;
  const good = [t1, t2].filter(ok);
  // Repeated hour: take the first instant. DST gap: nothing round-trips, take the later one.
  return good.length ? Math.min(...good) : Math.max(t1, t2);
}

/** Add calendar days keeping the same wall-clock time in tz (DST safe). */
export function addLocalDays(ms, days, tz) {
  const p = zonedParts(ms, tz);
  return zonedToUtc({ ...p, d: p.d + days }, tz);
}

export function formatLocal(ms, tz, { seconds = false } = {}) {
  if (ms == null) return '-';
  const p = zonedParts(ms, tz);
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.y}-${pad(p.m)}-${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}${seconds ? ':' + pad(p.s) : ''}`;
}

/**
 * Parse a user-written time.
 * Accepts: ISO with Z/offset; "2026-12-01 09:00" / "2026-12-01T09:00" / "2026-12-01" (in tz);
 * "now"; "+30m" / "in 2h"; "today 17:00"; "tomorrow 09:30"; "mon 09:00" (next Monday).
 */
export function parseWhen(input, tz, now = Date.now()) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new Error('Empty date/time');
  const s = raw.toLowerCase();
  if (s === 'now') return now;
  let m = s.match(/^(?:\+|in\s+)(\d+(?:\.\d+)?\s*(?:s|m|min|h|d|w))$/);
  if (m) return now + parseDuration(m[1].replace(/\s+/g, ''));
  if (/(z|[+-]\d{2}:?\d{2})$/i.test(raw) && /^\d{4}-\d{2}-\d{2}t/i.test(raw)) {
    const t = Date.parse(raw);
    if (Number.isNaN(t)) throw new Error(`Invalid date "${raw}"`);
    return t;
  }
  m = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    const [, y, mo, d, h = '9', mi = '0', sec = '0'] = m;
    const parts = { y: +y, m: +mo, d: +d, h: +h, mi: +mi, s: +sec };
    if (parts.m < 1 || parts.m > 12 || parts.d < 1 || parts.d > 31 || parts.h > 23 || parts.mi > 59) {
      throw new Error(`Invalid date "${raw}"`);
    }
    return zonedToUtc(parts, tz);
  }
  m = s.match(/^(today|tomorrow|sun|mon|tue|wed|thu|fri|sat)[a-z]*\s+(\d{1,2}):(\d{2})$/);
  if (m) {
    const p = zonedParts(now, tz);
    let add = 0;
    if (m[1] === 'tomorrow') add = 1;
    else if (m[1] !== 'today') {
      const want = WEEKDAYS.findIndex((w) => w.toLowerCase() === m[1]);
      add = (want - p.weekday + 7) % 7;
      const sameDayLater = add === 0 && zonedToUtc({ ...p, h: +m[2], mi: +m[3], s: 0 }, tz) > now;
      if (add === 0 && !sameDayLater) add = 7;
    }
    return zonedToUtc({ y: p.y, m: p.m, d: p.d + add, h: +m[2], mi: +m[3], s: 0 }, tz);
  }
  throw new Error(`Cannot read date "${raw}" (try "2026-12-01 09:00", "tomorrow 09:30", "+2h" or an ISO time)`);
}

export function newId(prefix = 'p') {
  return `${prefix}_${Date.now().toString(36).slice(-5)}${crypto.randomBytes(3).toString('hex')}`;
}

export function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

/** RFC 4180 CSV with delimiter detection (, ; tab). Returns array of objects keyed by lower-cased header. */
export function parseCsv(text) {
  text = String(text).replace(/^﻿/, '');
  const firstLine = text.split(/\r?\n/, 1)[0] || '';
  const counts = [',', ';', '\t'].map((d) => [d, firstLine.split(d).length]);
  const delim = counts.sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else q = false;
      } else field += c;
    } else if (c === '"' && field === '') q = true;
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const nonEmpty = rows.filter((r) => r.some((v) => v.trim() !== ''));
  if (!nonEmpty.length) return [];
  const header = nonEmpty[0].map((h) => h.trim().toLowerCase());
  return nonEmpty.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()])));
}

export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** "${VAR}" / "${VAR:-default}" interpolation in strings inside any JSON value. */
export function interpolateEnv(value, env = process.env) {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/gi, (_, k, def) => env[k] ?? def ?? '');
  }
  if (Array.isArray(value)) return value.map((v) => interpolateEnv(v, env));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolateEnv(v, env)]));
  }
  return value;
}

export function truthy(v) {
  return /^(1|true|yes|on)$/i.test(String(v ?? '').trim());
}

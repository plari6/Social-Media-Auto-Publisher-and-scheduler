import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zonedToUtc, addLocalDays, parseWhen, parseDuration, parseCsv, formatLocal, interpolateEnv, DAY, HOUR } from '../src/util.js';
import { oauth1Header } from '../src/oauth1.js';
import { parseSlot } from '../src/posts.js';
import { retryAfterFrom, classifyStatus } from '../src/http.js';

test('zonedToUtc handles DST gaps and repeated hours', () => {
  assert.equal(new Date(zonedToUtc({ y: 2026, m: 7, d: 1, h: 9 }, 'Europe/London')).toISOString(), '2026-07-01T08:00:00.000Z');
  assert.equal(new Date(zonedToUtc({ y: 2026, m: 1, d: 1, h: 9 }, 'Asia/Dubai')).toISOString(), '2026-01-01T05:00:00.000Z');
  // 02:30 does not exist in New York on 2026-03-08 -> moves forward to 03:30 EDT
  assert.equal(new Date(zonedToUtc({ y: 2026, m: 3, d: 8, h: 2, mi: 30 }, 'America/New_York')).toISOString(), '2026-03-08T07:30:00.000Z');
  // 01:30 happens twice on 2026-11-01 -> first one (EDT)
  assert.equal(new Date(zonedToUtc({ y: 2026, m: 11, d: 1, h: 1, mi: 30 }, 'America/New_York')).toISOString(), '2026-11-01T05:30:00.000Z');
});

test('addLocalDays keeps wall-clock time across DST', () => {
  const before = zonedToUtc({ y: 2026, m: 10, d: 20, h: 9 }, 'Europe/London');
  const after = addLocalDays(before, 7, 'Europe/London');
  assert.equal(formatLocal(after, 'Europe/London'), '2026-10-27 09:00');
  assert.equal(after - before, 7 * DAY + HOUR);
});

test('parseWhen understands common formats', () => {
  const tz = 'Europe/London';
  const now = Date.parse('2026-11-30T10:00:00Z'); // Monday
  assert.equal(parseWhen('2026-12-01 09:00', tz, now), Date.parse('2026-12-01T09:00:00Z'));
  assert.equal(parseWhen('2026-12-01T09:00:00+04:00', tz, now), Date.parse('2026-12-01T05:00:00Z'));
  assert.equal(parseWhen('+90m', tz, now), now + 90 * 60_000);
  assert.equal(parseWhen('in 2h', tz, now), now + 2 * HOUR);
  assert.equal(parseWhen('now', tz, now), now);
  assert.equal(formatLocal(parseWhen('tomorrow 08:30', tz, now), tz), '2026-12-01 08:30');
  assert.equal(formatLocal(parseWhen('fri 17:00', tz, now), tz), '2026-12-04 17:00');
  assert.equal(formatLocal(parseWhen('mon 09:00', tz, now), tz), '2026-12-07 09:00'); // already past today
  assert.equal(formatLocal(parseWhen('2026-12-24', tz, now), tz), '2026-12-24 09:00');
  assert.throws(() => parseWhen('next blue moon', tz, now), /Cannot read date/);
  assert.throws(() => parseWhen('2026-13-01 09:00', tz, now), /Invalid date/);
});

test('parseDuration and parseSlot', () => {
  assert.equal(parseDuration('7d'), 7 * DAY);
  assert.equal(parseDuration('30m'), 30 * 60_000);
  assert.throws(() => parseDuration('soon'));
  assert.deepEqual([...parseSlot('Mon-Fri 09:00').days].sort(), [1, 2, 3, 4, 5]);
  assert.deepEqual([...parseSlot('Fri-Mon 10:00').days].sort(), [0, 1, 5, 6]);
  assert.deepEqual([...parseSlot('12:30').days].length, 7);
  assert.throws(() => parseSlot('someday 9'));
});

test('parseCsv: quotes, embedded newlines, semicolons, BOM', () => {
  const rows = parseCsv('﻿date;text\n2026-12-01;"Hello; ""world""\nline 2"\n\n');
  assert.deepEqual(rows, [{ date: '2026-12-01', text: 'Hello; "world"\nline 2' }]);
});

test('interpolateEnv fills ${VAR} and defaults', () => {
  assert.deepEqual(interpolateEnv({ a: '${X}', b: ['${Y:-def}'] }, { X: '1' }), { a: '1', b: ['def'] });
});

test('OAuth 1.0a signature matches the X documentation example', () => {
  const h = oauth1Header({
    method: 'POST',
    url: 'https://api.twitter.com/1.1/statuses/update.json?include_entities=true',
    params: { status: 'Hello Ladies + Gentlemen, a signed OAuth request!' },
    consumerKey: 'xvz1evFS4wEEPTGEFPHBog', consumerSecret: 'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw',
    token: '370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb', tokenSecret: 'LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE',
    nonce: 'kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg', timestamp: 1318622958,
  });
  assert.match(h, /oauth_signature="hCtSmYh%2BiHYCEqBWrE7C7hYmtUk%3D"/);
});

test('rate limit reset parsing and status classification', () => {
  const now = 1_000_000_000_000;
  assert.equal(retryAfterFrom(new Headers({ 'retry-after': '120' }), null, now), 120_000);
  assert.equal(retryAfterFrom(new Headers({ 'x-rate-limit-reset': String(now / 1000 + 900) }), null, now), 900_000);
  assert.equal(retryAfterFrom(new Headers({ 'x-user-limit-24hour-remaining': '0', 'x-user-limit-24hour-reset': String(now / 1000 + 3600), 'x-rate-limit-reset': String(now / 1000 + 60) }), null, now), 3_600_000);
  assert.equal(retryAfterFrom(new Headers(), { parameters: { retry_after: 7 } }, now), 7000);
  assert.equal(classifyStatus(403, '{"detail":"You are not allowed to create a Tweet with duplicate content."}'), 'duplicate');
  assert.equal(classifyStatus(403, 'forbidden'), 'auth');
  assert.equal(classifyStatus(401, ''), 'auth');
  assert.equal(classifyStatus(503, ''), 'transient');
  assert.equal(classifyStatus(422, 'bad'), 'invalid');
  assert.equal(classifyStatus(429, ''), 'rate_limit');
});

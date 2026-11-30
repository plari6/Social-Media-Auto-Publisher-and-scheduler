import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeApi, fakeAccounts } from '../src/fakeapi.js';
import { DEFAULTS, buildAccounts } from '../src/config.js';
import { openDb } from '../src/db.js';
import { buildPost, importRows, nextFreeSlot, postStatus } from '../src/posts.js';
import { runDue, retryPost } from '../src/publisher.js';
import { createNotifier } from '../src/notify.js';
import { buildReport } from '../src/report.js';
import { signWebhook } from '../src/platforms/webhook.js';
import { MIN, HOUR, DAY, formatLocal } from '../src/util.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

const EXAMPLES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'examples');
const T0 = Date.parse('2026-12-01T09:00:00Z');
let fake, db, cfg;

before(async () => { fake = await startFakeApi(); });
after(async () => { await fake.close(); });
beforeEach(() => {
  fake.reset();
  db?.close();
  db = openDb(':memory:');
  cfg = { ...DEFAULTS, timezone: 'Europe/London', timeoutMs: 800, utm: { ...DEFAULTS.utm, domains: ['acme.example'] }, accounts: buildAccounts(fakeAccounts(fake.base)), baseDir: EXAMPLES, alerts: {} };
});

const add = (row, now = T0 - MIN) => {
  const b = buildPost(row, { cfg, db, now, baseDir: EXAMPLES });
  db.insertPost(b.post, b.targets);
  return b;
};
const run = (now = T0, extra = {}) => runDue({ db, cfg, now, fetchImpl: fetch, ...extra });

test('publishes one post to all seven platforms with UTM, threads, images and link cards', async () => {
  add({
    id: 'p1', at: '2026-12-01 09:00', platforms: 'all', campaign: 'launch',
    text: 'Launching ACME Insights today: one dashboard that shows which marketing channel brings revenue, not just clicks. ' +
      'We built it after 40 founder interviews. Early-bird pricing (30% off) until Friday. Try it free for 14 days with no card needed, and tell us what you think.',
    link: 'https://acme.example/insights', hashtags: 'marketing,analytics,startup',
    media: 'media/launch.png|Dashboard screenshot',
  });
  const early = await run(T0 - 30_000);
  assert.equal(early.published.length, 0, 'nothing before its time');
  const s = await run(T0);
  assert.equal(s.published.length, 7, JSON.stringify(s.failed));

  const x = fake.postsFor('x');
  assert.equal(x.length, 2, 'X gets a 2-part thread');
  assert.equal(x[1].reply_to, x[0].id, 'part 2 replies to part 1');
  assert.equal(x[0].media.length, 1, 'image on the first tweet');
  assert.ok(x.some((t) => t.text.includes('utm_source=x&utm_medium=social&utm_campaign=launch')));
  assert.ok((x.map((t) => t.text).join(' ').match(/#\w+/g) || []).length <= 2, 'X hashtag cap');

  const li = fake.postsFor('linkedin');
  assert.equal(li.length, 1);
  assert.equal(li[0].author, 'urn:li:organization:12345');
  assert.ok(li[0].content.media.id.startsWith('urn:li:image:'), 'image uploaded first');
  assert.ok(li[0].text.includes('\\(30% off\\)'), 'little-text escaping');
  assert.ok(li[0].text.includes('{hashtag|\\#|marketing}'));

  const bsky = fake.postsFor('bluesky');
  assert.ok(bsky.length >= 2);
  assert.equal(bsky[0].embed.$type, 'app.bsky.embed.images');
  assert.ok(bsky.some((p) => p.facets.some((f) => f.features[0].$type === 'app.bsky.richtext.facet#link')));

  const wh = fake.postsFor('webhook')[0];
  assert.equal(wh.network, 'instagram');
  assert.match(wh.signature, /^sha256=[0-9a-f]{64}$/);

  const targets = db.targetsFor('p1');
  assert.ok(targets.every((t) => t.status === 'published' && t.remote_id));
  assert.equal(postStatus(db.getPost('p1'), targets), 'published');

  const again = await run(T0 + 5 * MIN);
  assert.equal(again.published.length, 0, 'never posted twice');
  assert.equal(fake.state.posts.length, x.length + li.length + bsky.length + 4);
});

test('a text-only LinkedIn post with a link becomes an article card', async () => {
  add({ id: 'card', at: '2026-12-01 09:00', platforms: 'linkedin', text: 'Our guide is out.', link: 'https://acme.example/guide', link_title: 'The guide' });
  await run();
  const li = fake.postsFor('linkedin')[0];
  assert.equal(li.content.article.title, 'The guide');
  assert.match(li.content.article.source, /utm_source=linkedin/);
  assert.ok(!li.text.includes('http'), 'link not duplicated in the text');
});

test('503 is retried with backoff, 429 waits for the reset, auth errors stop and alert', async () => {
  add({ id: 'r1', at: '2026-12-01 09:00', platforms: 'x,linkedin,bluesky', text: 'Retry test post' });
  fake.failNext({ match: 'POST /2/tweets', status: 503 });
  fake.failNext({ match: 'POST /rest/posts', status: 429, headers: { 'retry-after': '600' } });
  cfg.accounts.find((a) => a.id === 'acme-bluesky').appPassword = 'wrong';
  const alerts = [];
  const notifier = { send: async (t) => { alerts.push(t); return true; } };

  const s1 = await run(T0, { notifier });
  assert.equal(s1.retry.length, 2);
  assert.equal(s1.failed.length, 1);
  assert.equal(db.targetsFor('r1').find((t) => t.account_id === 'acme-bluesky').error_kind, 'auth');
  assert.match(alerts.join('\n'), /acme-bluesky.*Invalid identifier or password/s);

  const s2 = await run(T0 + MIN);
  assert.equal(s2.published.map((t) => t.account_id).join(), 'acme-x', 'X retried after 1 min');
  const li = db.targetsFor('r1').find((t) => t.account_id === 'acme-linkedin');
  assert.equal(li.status, 'retry');
  assert.equal(li.attempts, 0, 'rate limits do not use up attempts');
  assert.equal(li.next_attempt_at, T0 + 10 * MIN);
  assert.equal((await run(T0 + 9 * MIN)).published.length, 0);
  assert.equal((await run(T0 + 10 * MIN)).published.length, 1);
  assert.equal(postStatus(db.getPost('r1'), db.targetsFor('r1')), 'partial');
});

test('gives up after maxAttempts transient failures', async () => {
  cfg.maxAttempts = 2;
  add({ id: 'gu', at: '2026-12-01 09:00', platforms: 'mastodon', text: 'Server down test' });
  fake.failNext({ match: 'POST /api/v1/statuses', status: 502, times: 5 });
  await run(T0);
  const s = await run(T0 + MIN);
  assert.equal(s.failed.length, 1);
  assert.equal(db.targetsFor('gu')[0].attempts, 2);
  assert.equal(retryPost(db, 'gu', T0 + 2 * MIN), 1);
  fake.state.rules.length = 0;
  assert.equal((await run(T0 + 2 * MIN)).published.length, 1, 'manual retry works even when late');
});

test('timeout after the post went live: X duplicate check confirms it instead of posting twice', async () => {
  add({ id: 'amb', at: '2026-12-01 09:00', platforms: 'x', text: 'Ambiguous timeout test' });
  fake.failNext({ match: 'POST /2/tweets', afterCreate: true, delayMs: 1500 });
  const s1 = await run(T0);
  assert.equal(s1.retry.length, 1);
  assert.equal(db.targetsFor('amb')[0].ambiguous, true);
  const s2 = await run(T0 + MIN);
  assert.equal(s2.published.length, 1);
  assert.equal(fake.postsFor('x').length, 1, 'only one tweet exists');
  assert.match(db.targetsFor('amb')[0].error, /duplicate check/);
});

test('timeout on a platform without duplicate protection is marked unknown, not retried', async () => {
  add({ id: 'unk', at: '2026-12-01 09:00', platforms: 'telegram', text: 'Telegram timeout test' });
  fake.failNext({ match: '/sendMessage', afterCreate: true, delayMs: 1500 });
  const alerts = [];
  const s = await run(T0, { notifier: { send: async (t) => { alerts.push(t); return true; } } });
  assert.equal(s.unknown.length, 1);
  assert.equal((await run(T0 + 5 * MIN)).published.length, 0);
  assert.equal(fake.postsFor('telegram').length, 1);
  assert.match(alerts[0], /may or may not be live|Check Telegram/);
});

test('crash mid-publish: lease expiry retries safe platforms and flags the others', async () => {
  add({ id: 'crash', at: '2026-12-01 09:00', platforms: 'mastodon,facebook', text: 'Crash recovery test' });
  const leased = db.claimDue(T0, 10 * MIN);
  assert.equal(leased.length, 2);
  assert.equal(db.claimDue(T0, 10 * MIN).length, 0, 'a second scheduler cannot take leased work');
  const s = await run(T0 + 11 * MIN);
  assert.equal(s.unknown.map((t) => t.account_id).join(), 'acme-facebook');
  assert.equal(s.published.map((t) => t.account_id).join(), 'acme-mastodon');
});

test('thread resumes from the last posted part after a failure in the middle', async () => {
  const long = Array.from({ length: 10 }, (_, i) => `Point ${i + 1}: a useful sentence about planning content ahead.`).join(' ');
  add({ id: 'th', at: '2026-12-01 09:00', platforms: 'x', text: long });
  // first tweet succeeds, second fails with 503
  let calls = 0;
  const flaky = async (url, init) => {
    if (String(url).endsWith('/2/tweets') && ++calls === 2) return new Response('{"title":"Service Unavailable"}', { status: 503 });
    return fetch(url, init);
  };
  const s1 = await runDue({ db, cfg, now: T0, fetchImpl: flaky });
  assert.equal(s1.retry.length, 1);
  assert.equal(db.targetsFor('th')[0].progress.ids.length, 1);
  await run(T0 + MIN);
  const x = fake.postsFor('x');
  assert.ok(x.length >= 3);
  for (let i = 1; i < x.length; i++) assert.equal(x[i].reply_to, x[i - 1].id, 'chain intact');
  assert.equal(new Set(x.map((t) => t.text)).size, x.length, 'no part posted twice');
});

test('late posts are skipped after maxLateMinutes; daily caps defer to the next window', async () => {
  add({ id: 'late', at: '2026-12-01 09:00', platforms: 'mastodon', text: 'Happy Monday!' });
  const s = await run(T0 + 7 * HOUR, { notifier: { send: async () => true } });
  assert.equal(s.skipped.length, 1);
  assert.match(db.targetsFor('late')[0].error, /7 h late/);

  const x = cfg.accounts.find((a) => a.id === 'acme-x');
  x.dailyCap = 2;
  for (let i = 0; i < 3; i++) add({ id: `cap${i}`, at: `2026-12-01 10:0${i}`, platforms: 'x', text: `Cap test ${i}` });
  await run(Date.parse('2026-12-01T10:00:00Z'));
  await run(Date.parse('2026-12-01T10:01:00Z'));
  const s3 = await run(Date.parse('2026-12-01T10:02:00Z'));
  assert.equal(s3.deferred.length, 1);
  const deferred = db.targetsFor('cap2')[0];
  assert.equal(deferred.next_attempt_at, Date.parse('2026-12-02T10:01:00Z'), '24 h after the oldest post in the window');
  const s4 = await run(deferred.next_attempt_at);
  assert.equal(s4.published.length, 1, 'deferred post is not treated as late');
});

test('minimum gap between posts on one account', async () => {
  cfg.accounts.find((a) => a.id === 'acme-mastodon').minGapMs = 30 * MIN;
  add({ id: 'g1', at: '2026-12-01 09:00', platforms: 'mastodon', text: 'First' });
  add({ id: 'g2', at: '2026-12-01 09:05', platforms: 'mastodon', text: 'Second' });
  await run(T0);
  const s = await run(T0 + 5 * MIN);
  assert.equal(s.deferred.length, 1);
  assert.equal(db.targetsFor('g2')[0].next_attempt_at, T0 + 30 * MIN);
});

test('drafts wait for approval; cancelled posts never go out', async () => {
  cfg.requireApproval = true;
  add({ id: 'd1', at: '2026-12-01 09:00', platforms: 'x', text: 'Needs approval' });
  add({ id: 'c1', at: '2026-12-01 09:00', platforms: 'x', text: 'Will be cancelled', status: 'approved' });
  db.updatePost('c1', { state: 'cancelled' });
  assert.equal((await run()).published.length, 0);
  db.updatePost('d1', { state: 'scheduled' });
  assert.equal((await run(T0 + MIN)).published.length, 1);
});

test('repeating posts create one delivery per occurrence on the same local time', async () => {
  add({ id: 'rep', at: '2026-10-20 09:00', platforms: 'linkedin', text: 'Weekly tip', repeat: '7d', times: 3 }, Date.parse('2026-10-20T07:00:00Z'));
  const t = db.targetsFor('rep');
  assert.deepEqual(t.map((x) => formatLocal(x.run_at, 'Europe/London')), ['2026-10-20 09:00', '2026-10-27 09:00', '2026-11-03 09:00']);
});

test('import validates rows independently and is idempotent', () => {
  const rows = [
    { date: '2026-12-07', time: '09:00', platforms: 'x', text: 'Good row' },
    { date: '2026-12-07', time: '09:00', platforms: 'myspace', text: 'Bad platform' },
    { date: '2026-12-07', platforms: 'x', text: 'Missing media', media: 'nope.png' },
    { platforms: 'linkedin', text: 'No date: goes to the next free slot' },
    { platforms: 'linkedin', text: 'Second without date: the slot after' },
  ];
  const r = importRows(rows, { cfg, db, now: T0, baseDir: EXAMPLES });
  assert.equal(r.added.length, 3);
  assert.deepEqual(r.errors.map((e) => e.line), [3, 4]);
  assert.match(r.errors[0].error, /Unknown platform or account "myspace"/);
  assert.match(r.errors[1].error, /file not found/);
  const [a, b] = r.added.slice(1).map((x) => x.post.scheduled_at);
  assert.equal(formatLocal(a, 'Europe/London'), '2026-12-01 13:00', 'next default slot after 09:00');
  assert.equal(formatLocal(b, 'Europe/London'), '2026-12-01 17:30');
  const again = importRows(rows.slice(0, 1), { cfg, db, now: T0, baseDir: EXAMPLES });
  assert.equal(again.added.length, 0);
  assert.equal(again.skipped.length, 1, 'same row imported twice is skipped');
});

test('nextFreeSlot skips weekends with Mon-Fri slots', () => {
  cfg.slots = ['Mon-Fri 09:00'];
  const fri = Date.parse('2026-12-04T12:00:00Z');
  assert.equal(formatLocal(nextFreeSlot({ cfg, db, after: fri }), 'Europe/London'), '2026-12-07 09:00');
});

test('Bluesky image over 1 MB is rejected at import, not at 9am', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-'));
  fs.writeFileSync(path.join(dir, 'big.png'), Buffer.alloc(1_200_000));
  const ok = buildPost({ text: 'img', platforms: 'bluesky', at: '2026-12-02 09:00', media: path.join(EXAMPLES, 'media/tip.png') }, { cfg, db, now: T0, baseDir: dir });
  assert.equal(ok.targets.length, 1);
  assert.throws(() => buildPost({ text: 'img', platforms: 'bluesky,x', at: '2026-12-02 09:00', media: 'big.png' }, { cfg, db, now: T0, baseDir: dir }), /acme-bluesky: big\.png is 1\.20 MB/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('notifier throttles repeated alerts by key', async () => {
  const sent = [];
  const n = createNotifier({ alerts: { webhookUrl: 'https://hooks.slack.com/services/x' }, db, fetchImpl: async (u, init) => { sent.push(JSON.parse(init.body)); return new Response('ok'); } });
  assert.equal(await n.send('token expiring', { key: 'tok', now: T0 }), true);
  assert.equal(await n.send('token expiring', { key: 'tok', now: T0 + HOUR }), false);
  assert.equal(await n.send('token expiring', { key: 'tok', now: T0 + 7 * HOUR }), true);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].text, 'token expiring');
});

test('report renders statuses, links and errors', async () => {
  add({ id: 'rp', at: '2026-12-01 09:00', platforms: 'x,mastodon', text: 'Report <b>test</b>' });
  fake.failNext({ match: 'POST /api/v1/statuses', status: 400, body: { error: 'Validation failed' } });
  await run();
  const html = buildReport({ db, cfg, now: T0 + MIN });
  assert.ok(html.includes('Report &lt;b&gt;test&lt;/b&gt;'), 'escaped');
  assert.ok(html.includes('https://x.com/i/web/status/'));
  assert.ok(html.includes('Validation failed'));
  assert.ok(html.includes('partial'));
});

test('webhook signature can be verified by the receiver', () => {
  const body = '{"a":1}';
  const sig = signWebhook('secret', 1700000000, body);
  const expected = 'sha256=' + crypto.createHmac('sha256', 'secret').update(`1700000000.${body}`).digest('hex');
  assert.equal(sig, expected);
  assert.ok(DAY > 0);
});

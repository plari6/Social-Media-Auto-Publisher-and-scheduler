import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startFakeApi, fakeAccounts } from '../src/fakeapi.js';
import { createServer } from '../src/server.js';
import { openDb } from '../src/db.js';
import { DEFAULTS, buildAccounts } from '../src/config.js';
import { parseArgs } from '../src/cli.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'postpilot.js');
let fake, dir;

before(async () => {
  fake = await startFakeApi();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'postpilot-cli-'));
  fs.cpSync(path.join(ROOT, 'examples', 'media'), path.join(dir, 'media'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'postpilot.config.json'), JSON.stringify({
    timezone: 'Europe/London', accounts: fakeAccounts(fake.base).slice(0, 3), utm: { domains: ['acme.example'] },
  }));
});
after(async () => { await fake.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const cli = (...args) => new Promise((resolve) => {
  const p = spawn(process.execPath, [BIN, ...args], { cwd: dir, env: { ...process.env, POSTPILOT_SKIP_DOTENV: '1', POSTPILOT_CONFIG: '', GEMINI_API_KEY: '', GROQ_API_KEY: '', NVIDIA_API_KEY: '', OPENROUTER_API_KEY: '' } });
  let stdout = '', stderr = '';
  p.stdout.on('data', (d) => (stdout += d));
  p.stderr.on('data', (d) => (stderr += d));
  p.on('close', (status) => resolve({ status, stdout, stderr }));
});

test('parseArgs handles short flags, repeats, negation and values', () => {
  const { flags, pos } = parseArgs(['add', '-p', 'x,linkedin', '--text', 'hi', '--media', 'a.png', '--media', 'b.png', '--no-thread', '--at=+2h']);
  assert.deepEqual(pos, ['add']);
  assert.deepEqual(flags, { platforms: 'x,linkedin', text: 'hi', media: ['a.png', 'b.png'], thread: false, at: '+2h' });
});

test('CLI: accounts --verify, add, preview, run, show, list, report', async () => {
  let r = await cli('accounts', '--verify');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /✓ Demo Marketer/);
  assert.match(r.stdout, /✓ @demo_brand/);

  r = await cli('add', '--id', 'cli1', '-t', 'Hello from the CLI. '.repeat(8) + 'And a link to our launch page and a lot more words so that X needs a thread because this sentence keeps going and going well past the limit of two hundred and eighty characters that X allows for a single post on the free tier.', '-p', 'x,linkedin', '--at', 'now', '--link', 'https://acme.example/launch', '--media', 'media/launch.png', '--alt', 'Launch banner');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Scheduled cli1/);
  assert.match(r.stdout, /2-part thread/);

  r = await cli('preview', 'cli1');
  assert.match(r.stdout, /== acme-x .* 2 part\(s\)/);
  assert.match(r.stdout, /utm_source=linkedin/);

  r = await cli('run');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /2 published/);

  r = await cli('show', 'cli1');
  assert.match(r.stdout, /published/);
  assert.match(r.stdout, /linkedin\.com\/feed\/update/);

  r = await cli('add', '-t', 'Draft for later', '-p', 'bluesky', '--at', '2099-01-01 09:00', '--draft');
  assert.match(r.stdout, /Draft saved/);
  r = await cli('list', '--json', '--all');
  const list = JSON.parse(r.stdout);
  assert.equal(list.length, 2);
  assert.ok(list.some((p) => p.status === 'draft'));

  r = await cli('report', '--out', 'cal.html');
  assert.equal(r.status, 0);
  assert.ok(fs.readFileSync(path.join(dir, 'cal.html'), 'utf8').includes('Social media calendar'));

  r = await cli('add', '-t', 'x', '-p', 'tiktok');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Unknown platform or account "tiktok"/);
});

test('CLI: import dry-run reports bad rows and exits 1', async () => {
  fs.writeFileSync(path.join(dir, 'cal.csv'), 'date,time,platforms,text\n2099-02-01,09:00,x,Fine\n2099-02-01,09:00,snapchat,Bad\n');
  const r = await cli('import', 'cal.csv', '--dry-run');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /would add 1, skipped 0, rejected 1/);
});

test('HTTP API: token required, POST /api/posts schedules, /health reports', async () => {
  const db = openDb(':memory:');
  const cfg = { ...DEFAULTS, timezone: 'UTC', accounts: buildAccounts(fakeAccounts(fake.base)), server: { apiToken: 'tok' }, baseDir: dir };
  const server = createServer({ db, cfg, runNow: async () => null });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/api/posts`, { method: 'POST', body: '{}' })).status, 401);
    const res = await fetch(`${base}/api/posts`, {
      method: 'POST', headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
      body: JSON.stringify({ posts: [{ text: 'From Zapier', platforms: 'x', at: '2099-03-01 10:00' }, { text: 'bad', platforms: 'nope' }] }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.added.length, 1);
    assert.equal(body.errors.length, 1);
    const cal = await fetch(`${base}/calendar?token=tok`);
    assert.equal(cal.status, 200);
  } finally {
    server.close();
    db.close();
  }
});

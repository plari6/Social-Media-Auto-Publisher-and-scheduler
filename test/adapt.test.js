import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adaptPost, makeParser } from '../src/adapt.js';
import { createLLMRouter } from '../src/ai/index.js';

const post = { id: 'p', text: 'We cut reporting time by 80% for 120 stores. Read how: https://acme.example/case', link: '', campaign: 'case' };

function routerWith(replies) {
  const chain = replies.map((_, i) => ({ provider: `fake${i}`, model: 'm' }));
  const providers = Object.fromEntries(replies.map((r, i) => [`fake${i}`, {
    configured: true,
    complete: async () => { if (r instanceof Error) throw r; return { text: r }; },
  }]));
  return createLLMRouter({ chain, providers, timeoutMs: 1000, totalBudgetMs: 3000 });
}

const good = JSON.stringify({
  linkedin: 'Reporting used to eat whole afternoons.\n\nWe cut it by 80% for 120 stores. Here is how: https://acme.example/case\n\n#ecommerce #analytics',
  x: 'We cut reporting time by 80% across 120 stores. How: https://acme.example/case',
});

test('valid AI answer becomes per-platform variants', async () => {
  const r = await adaptPost(post, ['linkedin', 'x'], { ai: routerWith([good]) });
  assert.equal(r.source, 'ai:fake0:m');
  assert.ok(r.variants.linkedin.startsWith('Reporting'));
  assert.ok(r.variants.x.length < 280);
});

test('invented numbers, invented URLs or too-long text move on to the next model', async () => {
  const invented = JSON.stringify({ x: 'We cut reporting time by 95% for 120 stores https://acme.example/case' });
  const badUrl = JSON.stringify({ x: 'Cut reporting by 80% for 120 stores: https://evil.example' });
  const tooLong = JSON.stringify({ x: 'x'.repeat(400) });
  const fine = JSON.stringify({ x: 'Reporting time down 80% for 120 stores: https://acme.example/case' });
  const r = await adaptPost(post, ['x'], { ai: routerWith([invented, badUrl, tooLong, fine]) });
  assert.equal(r.source, 'ai:fake3:m');
  assert.equal(r.attempts.filter((x) => !x.ok).length, 3);
  assert.match(r.attempts[0].error, /invented number 95/);
  assert.match(r.attempts[1].error, /invented URL/);
  assert.match(r.attempts[2].error, /too long/);
});

test('every model failing falls back to rule-based formatting (empty variants)', async () => {
  const r = await adaptPost(post, ['x', 'bluesky'], { ai: routerWith([new Error('down'), 'not json']) });
  assert.equal(r.source, 'rules');
  assert.deepEqual(r.variants, {});
});

test('parser accepts fenced JSON and ignores webhook targets', async () => {
  const parse = makeParser(post, ['x']);
  assert.ok(parse('```json\n{"x":"80% faster reports for 120 stores"}\n```').x);
  const r = await adaptPost(post, ['webhook'], { ai: routerWith([good]) });
  assert.equal(r.source, 'none');
});

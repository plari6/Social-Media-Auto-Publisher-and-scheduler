import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  xLength, mastodonLength, graphemeLength, splitThread, truncate, applyUtm, appendHashtags,
  linkedinCommentary, blueskyFacets, findUrls, numbersIn,
} from '../src/content.js';

test('xLength: URLs count 23, CJK and emoji count 2', () => {
  assert.equal(xLength('hello'), 5);
  assert.equal(xLength('see https://example.com/a/very/long/path?with=query'), 4 + 23);
  assert.equal(xLength('日本'), 4);
  assert.equal(xLength('👍🏽'), 2); // one grapheme with a skin tone modifier
  assert.equal(xLength('👨‍👩‍👧'), 2); // ZWJ family is one grapheme
});

test('mastodonLength counts URLs as 23 and remote mentions by username', () => {
  assert.equal(mastodonLength('hi @bob@mastodon.social https://example.com/' + 'x'.repeat(100)), 'hi @bob '.length + 23);
});

test('graphemeLength (Bluesky) counts emoji clusters as one', () => {
  assert.equal(graphemeLength('a👨‍👩‍👧b'), 3);
});

test('splitThread fits every part and numbers it', () => {
  const text = Array.from({ length: 12 }, (_, i) => `Sentence number ${i + 1} explains one useful idea about scheduling.`).join(' ');
  const parts = splitThread(text, { max: 280, measure: xLength, numbering: true });
  assert.ok(parts.length >= 2);
  parts.forEach((p, i) => {
    assert.ok(xLength(p) <= 280, `part ${i + 1} is ${xLength(p)}`);
    assert.ok(p.endsWith(` ${i + 1}/${parts.length}`));
  });
  // nothing lost
  const joined = parts.map((p) => p.replace(/ \d+\/\d+$/, '')).join(' ');
  assert.equal(joined.replace(/\s+/g, ' '), text);
});

test('splitThread keeps line breaks and hard-cuts a giant word', () => {
  const parts = splitThread(`Line one.\n\nLine two is here.\n${'x'.repeat(50)}`, { max: 20, measure: (s) => s.length, numbering: false });
  assert.ok(parts.every((p) => p.length <= 20));
  assert.ok(parts.join('').includes('x'.repeat(10)));
  const kept = splitThread('First paragraph.\n\nSecond one.', { max: 20, measure: (s) => s.length, numbering: false });
  assert.deepEqual(kept, ['First paragraph.', 'Second one.']);
  const together = splitThread('Aa.\n\nBb.', { max: 100, measure: (s) => (s.length > 8 ? 101 : s.length), numbering: false });
  assert.deepEqual(together, ['Aa.\n\nBb.']);
});

test('truncate keeps a trailing URL and ends with an ellipsis', () => {
  const t = truncate(`${'word '.repeat(100)}https://example.com/x`, { max: 120, measure: xLength });
  assert.ok(xLength(t) <= 120);
  assert.ok(t.endsWith('… https://example.com/x'));
});

test('applyUtm tags the post link and own-domain URLs only, keeps existing utm', () => {
  const r = applyUtm(
    { text: 'Read https://acme.example/blog and https://other.com/x and https://acme.example/p?utm_source=keep', link: 'https://acme.example/blog' },
    { enabled: true, source: '{platform}', medium: 'social', campaign: '{campaign}', domains: ['acme.example'] },
    { platform: 'x', campaign: 'launch' },
  );
  assert.equal(r.link, 'https://acme.example/blog?utm_source=x&utm_medium=social&utm_campaign=launch');
  assert.ok(r.text.includes(r.link));
  assert.ok(r.text.includes('https://other.com/x '));
  assert.ok(r.text.includes('utm_source=keep') && !r.text.includes('keep&utm_source'));
});

test('appendHashtags respects the cap and skips tags already in the text', () => {
  assert.equal(appendHashtags('Hello #Marketing', ['marketing', 'seo', 'ads'], 2), 'Hello #Marketing\n\n#seo');
  assert.equal(appendHashtags('Hi', ['#a', 'b']), 'Hi\n\n#a #b');
});

test('linkedinCommentary escapes reserved characters and converts hashtags', () => {
  assert.equal(linkedinCommentary('Save 30% (today) #Sale @me a_b'), 'Save 30% \\(today\\) {hashtag|\\#|Sale} \\@me a\\_b');
});

test('blueskyFacets uses UTF-8 byte offsets', async () => {
  const text = 'Café 🎉 https://acme.example/x #launch @bob.bsky.social';
  const facets = await blueskyFacets(text, async (h) => `did:plc:${h.split('.')[0]}`);
  const bytes = Buffer.from(text);
  const slice = (f) => bytes.subarray(f.index.byteStart, f.index.byteEnd).toString();
  assert.deepEqual(facets.map(slice), ['https://acme.example/x', '#launch', '@bob.bsky.social']);
  assert.equal(facets[2].features[0].did, 'did:plc:bob');
});

test('findUrls trims trailing punctuation; numbersIn ignores URLs', () => {
  assert.deepEqual(findUrls('Go to https://a.com/x. Or (https://b.com/y)!'), ['https://a.com/x', 'https://b.com/y']);
  assert.deepEqual([...numbersIn('Save 30% on 1,500 items https://a.com/2024')], ['30', '1500']);
});

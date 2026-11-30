// Text rules per platform: weighted length (X), graphemes (Bluesky), URL counting,
// thread splitting, UTM tagging, hashtags, LinkedIn "little text" escaping, Bluesky facets.

export const URL_RE = /\bhttps?:\/\/[^\s<>"]+[^\s<>"'.,;:!?)\]}]/giu;
const HASHTAG_RE = /(^|[\s(])#([\p{L}\p{N}_]*\p{L}[\p{L}\p{N}_]*)/gu;
const MENTION_RE = /(^|[\s(])@([a-z0-9][a-z0-9.-]*\.[a-z]{2,})(?![\w.-]*@)/giu;

const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export const graphemes = (s) => Array.from(seg.segment(String(s)), (x) => x.segment);

export function findUrls(text) {
  return String(text).match(URL_RE) || [];
}

// twitter-text v3 config: these code point ranges weigh 1, everything else (CJK, emoji) weighs 2.
const LIGHT = [[0, 4351], [8192, 8205], [8208, 8223], [8242, 8247]];
const isLight = (cp) => LIGHT.some(([a, b]) => cp >= a && cp <= b);

/** X/Twitter weighted length: each URL counts 23, CJK and emoji count 2. */
export function xLength(text) {
  let n = 0;
  const rest = String(text).replace(URL_RE, () => { n += 23; return ''; });
  for (const g of graphemes(rest)) n += isLight(g.codePointAt(0) ?? 0) ? 1 : 2;
  return n;
}

/** Mastodon: every URL counts 23 characters, remote mentions count only the username. */
export function mastodonLength(text) {
  let n = 0;
  const rest = String(text)
    .replace(URL_RE, () => { n += 23; return ''; })
    .replace(/@(\w+)@[\w.-]+\w/g, '@$1');
  return n + [...rest].length;
}

export const graphemeLength = (text) => graphemes(text).length;
export const utf16Length = (text) => String(text).length;

/** Split text into thread parts that each fit `max` (including the " 1/3" numbering). */
export function splitThread(text, { max, measure, numbering = true }) {
  text = String(text).trim();
  if (measure(text) <= max) return [text];
  // Tokens: sentences and lines, each with the whitespace that preceded it (line breaks are kept).
  const sentences = [];
  let last = 0;
  let sep = '';
  for (const m of text.matchAll(/(?<=[.!?…])[ \t]+|[ \t]*\n\s*/g)) {
    const s = text.slice(last, m.index);
    if (s.trim()) sentences.push({ s, sep });
    sep = m[0].includes('\n') ? (m[0].split('\n').length > 2 ? '\n\n' : '\n') : ' ';
    last = (m.index ?? 0) + m[0].length;
  }
  if (text.slice(last).trim()) sentences.push({ s: text.slice(last), sep });
  let total = 2;
  for (let attempt = 0; attempt < 4; attempt++) {
    const suffixLen = numbering ? measure(` ${total}/${total}`) : 0;
    const limit = max - suffixLen;
    const parts = [];
    let cur = '';
    const push = () => { if (cur.trim()) parts.push(cur.trim()); cur = ''; };
    for (const { s: sentence, sep: before } of sentences) {
      const joined = cur ? `${cur}${before}${sentence}` : sentence;
      if (measure(joined) <= limit) { cur = joined; continue; }
      push();
      if (measure(sentence) <= limit) { cur = sentence; continue; }
      for (const word of sentence.split(/\s+/)) {
        const j = cur ? `${cur} ${word}` : word;
        if (measure(j) <= limit) { cur = j; continue; }
        push();
        if (measure(word) <= limit) { cur = word; continue; }
        // A single word longer than a whole post: hard cut by graphemes.
        let chunk = '';
        for (const g of graphemes(word)) {
          if (measure(chunk + g) > limit) { parts.push(chunk); chunk = ''; }
          chunk += g;
        }
        cur = chunk;
      }
    }
    push();
    if (!numbering || parts.length <= total) {
      return numbering ? parts.map((p, i) => `${p} ${i + 1}/${parts.length}`) : parts;
    }
    total = parts.length;
  }
  throw new Error('Could not split text into a thread');
}

/** Cut text to fit, ending with "…". A trailing URL is kept whole when it fits. */
export function truncate(text, { max, measure }) {
  text = String(text).trim();
  if (measure(text) <= max) return text;
  const urls = findUrls(text);
  const lastUrl = urls.length && text.endsWith(urls[urls.length - 1]) ? urls[urls.length - 1] : '';
  const body = lastUrl ? text.slice(0, -lastUrl.length).trim() : text;
  const tail = lastUrl ? `… ${lastUrl}` : '…';
  let out = '';
  for (const g of graphemes(body)) {
    if (measure(out + g + tail) > max) break;
    out += g;
  }
  const space = out.lastIndexOf(' ');
  if (space > out.length * 0.7) out = out.slice(0, space); // end on a whole word when it costs little
  return out.trimEnd() + tail;
}

/** Add UTM parameters to one URL unless it already has utm_source. */
export function addUtm(url, params) {
  try {
    const u = new URL(url);
    if (u.searchParams.has('utm_source')) return url;
    for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(`utm_${k}`, String(v));
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * Tag the post link, plus any URL in the text whose host is in `domains`.
 * Template values may use {platform}, {account}, {campaign}, {post}.
 */
export function applyUtm({ text, link }, utm, ctx) {
  if (!utm || utm.enabled === false) return { text, link };
  const fill = (v) => (v == null ? '' : String(v).replace(/\{(\w+)\}/g, (_, k) => ctx[k] ?? ''));
  const params = {
    source: fill(utm.source ?? '{platform}'),
    medium: fill(utm.medium ?? 'social'),
    campaign: fill(utm.campaign ?? '{campaign}'),
    content: fill(utm.content ?? ''),
    term: fill(utm.term ?? ''),
  };
  const domains = (utm.domains || []).map((d) => String(d).toLowerCase().replace(/^www\./, ''));
  const ownHost = (url) => {
    try {
      const h = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
      return domains.some((d) => h === d || h.endsWith('.' + d));
    } catch { return false; }
  };
  const newLink = link ? addUtm(link, params) : link;
  const newText = String(text).replace(URL_RE, (u) => (u === link ? newLink : ownHost(u) ? addUtm(u, params) : u));
  return { text: newText, link: newLink };
}

export function extractHashtags(text) {
  return [...String(text).matchAll(HASHTAG_RE)].map((m) => m[2]);
}

/** Append hashtags that are not already in the text, up to `max` in total. */
export function appendHashtags(text, tags, max = Infinity) {
  const present = new Set(extractHashtags(text).map((t) => t.toLowerCase()));
  const room = Math.max(0, max - present.size);
  const add = [];
  for (const raw of tags || []) {
    const t = String(raw).replace(/^#/, '').trim();
    if (!t || present.has(t.toLowerCase()) || add.length >= room) continue;
    present.add(t.toLowerCase());
    add.push('#' + t);
  }
  return add.length ? `${String(text).trimEnd()}\n\n${add.join(' ')}` : String(text);
}

/**
 * LinkedIn Posts API "little text": reserved characters must be backslash-escaped,
 * otherwise the post is cut at the first one. Hashtags become {hashtag|\#|tag} templates.
 */
export function linkedinCommentary(text) {
  const tags = [];
  const withMarks = String(text).replace(HASHTAG_RE, (_, pre, tag) => {
    tags.push(tag);
    return `${pre}\u0000${tags.length - 1}\u0000`;
  });
  const escaped = withMarks.replace(/[\\|{}@[\]()<>#*_~]/g, (c) => '\\' + c);
  return escaped.replace(/\u0000(\d+)\u0000/g, (_, i) => `{hashtag|\\#|${tags[Number(i)]}}`);
}

/** Bluesky rich-text facets (links, hashtags, mentions) with UTF-8 byte offsets. */
export async function blueskyFacets(text, resolveHandle) {
  const facets = [];
  const bytePos = (i) => Buffer.byteLength(text.slice(0, i), 'utf8');
  for (const m of text.matchAll(URL_RE)) {
    const start = m.index ?? 0;
    facets.push({
      index: { byteStart: bytePos(start), byteEnd: bytePos(start + m[0].length) },
      features: [{ $type: 'app.bsky.richtext.facet#link', uri: m[0] }],
    });
  }
  for (const m of text.matchAll(HASHTAG_RE)) {
    const start = (m.index ?? 0) + m[1].length;
    facets.push({
      index: { byteStart: bytePos(start), byteEnd: bytePos(start + 1 + m[2].length) },
      features: [{ $type: 'app.bsky.richtext.facet#tag', tag: m[2] }],
    });
  }
  if (resolveHandle) {
    for (const m of text.matchAll(MENTION_RE)) {
      const did = await resolveHandle(m[2]).catch(() => null);
      if (!did) continue;
      const start = (m.index ?? 0) + m[1].length;
      facets.push({
        index: { byteStart: bytePos(start), byteEnd: bytePos(start + 1 + m[2].length) },
        features: [{ $type: 'app.bsky.richtext.facet#mention', did }],
      });
    }
  }
  return facets.sort((a, b) => a.index.byteStart - b.index.byteStart);
}

/** Numbers that appear in a text ("20%", "1,500", "3.5") - used to ground AI rewrites. */
export function numbersIn(text) {
  return new Set((String(text).replace(URL_RE, ' ').match(/\d+(?:[.,]\d+)*/g) || []).map((n) => n.replace(/,/g, '')));
}

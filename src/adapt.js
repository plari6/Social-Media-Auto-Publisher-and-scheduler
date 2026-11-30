// AI rewrite of one master post into a native version per platform, over the multi-model fallback chain.
// Every answer is checked: each variant must fit its platform, keep the same links, and invent no numbers.
// If all models fail, the rule engine (render.js: threads / truncation) still produces valid posts.
import { createRouterFromEnv } from './ai/index.js';
import { getPlatform } from './platforms/index.js';
import { findUrls, numbersIn } from './content.js';

const STYLE = {
  linkedin: 'professional and warm, a strong first line (hook) before the "see more" cut at ~200 characters, short paragraphs with blank lines, 3-5 relevant hashtags at the end, end with a question or call to action',
  x: 'punchy, one idea, conversational, max 1-2 hashtags, no hashtag spam',
  bluesky: 'conversational and genuine, no marketing buzzwords, max 1-2 hashtags',
  mastodon: 'friendly and informative, CamelCase hashtags (accessibility) at the end, no hype',
  telegram: 'channel announcement: clear headline line, short body, emoji allowed sparingly',
  facebook: 'friendly, community tone, short paragraphs, 0-3 hashtags',
  webhook: 'neutral',
};

export function buildPrompt(post, platforms, brand = {}) {
  const urls = findUrls(post.text);
  const lines = platforms.map((name) => {
    const p = getPlatform(name);
    const limit = p.name === 'x' ? 'max 270 characters (every URL counts as 23)' : Number.isFinite(p.maxLength) ? `max ${Math.floor(p.maxLength * 0.95)} characters` : 'any length';
    return `- "${p.name}": ${limit}; style: ${STYLE[p.name] || 'native to the platform'}`;
  });
  const system = [
    'You are a senior social media copywriter for a marketing agency.',
    'Rewrite the master post into one native version per platform.',
    'Rules: keep every fact, offer, date and number exactly as given; do not invent statistics, prices, quotes or claims;',
    'copy every URL exactly as written, do not shorten or add URLs; same language as the master post; no markdown formatting.',
    brand.voice ? `Brand voice: ${brand.voice}.` : '',
    brand.avoid?.length ? `Never use these words: ${brand.avoid.join(', ')}.` : '',
    'Reply with JSON only: an object whose keys are the platform names and whose values are the post texts.',
  ].filter(Boolean).join(' ');
  const user = [
    `Platforms:\n${lines.join('\n')}`,
    post.link ? `Link that will be attached separately (do not include it in the text): ${post.link}` : '',
    urls.length ? `URLs in the post: ${urls.join(' ')}` : '',
    post.campaign ? `Campaign: ${post.campaign}` : '',
    `Master post:\n"""\n${post.text}\n"""`,
  ].filter(Boolean).join('\n\n');
  return { system, user };
}

/** Validator used as the router's `parse`: a bad answer moves on to the next model. */
export function makeParser(post, platforms) {
  const srcUrls = new Set(findUrls(post.text).concat(post.link ? [post.link] : []));
  const srcNumbers = numbersIn(`${post.text} ${post.campaign || ''}`);
  return (text) => {
    const cleaned = String(text).trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
    const data = JSON.parse(cleaned);
    const out = {};
    for (const name of platforms) {
      const p = getPlatform(name);
      const v = data[name] ?? data[p.label];
      if (typeof v !== 'string' || !v.trim()) throw new Error(`missing "${name}"`);
      const variant = v.trim();
      if (p.measure(variant) > p.maxLength) throw new Error(`"${name}" too long (${p.measure(variant)}/${p.maxLength})`);
      for (const u of findUrls(variant)) if (!srcUrls.has(u)) throw new Error(`"${name}" invented URL ${u}`);
      for (const num of numbersIn(variant)) if (!srcNumbers.has(num)) throw new Error(`"${name}" invented number ${num}`);
      out[name] = variant;
    }
    return out;
  };
}

/**
 * Returns { variants, source, attempts, error }. `variants` is {} when AI is unavailable:
 * the caller then keeps the master text and the rule engine fits it per platform.
 */
export async function adaptPost(post, platforms, { ai, brand, env = process.env, log = () => {} } = {}) {
  const names = [...new Set(platforms.map((n) => getPlatform(n).name))].filter((n) => n !== 'webhook');
  if (!names.length) return { variants: {}, source: 'none' };
  const router = ai || createRouterFromEnv(env, { onEvent: (e) => e.type === 'failure' && log(`[ai] ${e.target} ${e.kind} -> next model`) });
  const { system, user } = buildPrompt(post, names, brand);
  try {
    const r = await router.generate({
      system, messages: [{ role: 'user', content: user }], json: true, temperature: 0.6, maxTokens: 2048,
      parse: makeParser(post, names),
    });
    return { variants: r.data, source: `ai:${r.target}`, attempts: r.attempts };
  } catch (e) {
    log(`[ai] no model produced a valid rewrite (${e.message}); using rule-based formatting`);
    return { variants: {}, source: 'rules', error: e.message, attempts: e.attempts };
  }
}

import linkedin from './linkedin.js';
import x from './x.js';
import bluesky from './bluesky.js';
import mastodon from './mastodon.js';
import telegram from './telegram.js';
import facebook from './facebook.js';
import webhook from './webhook.js';

/** @type {Record<string, any>} */
export const PLATFORMS = { linkedin, x, bluesky, mastodon, telegram, facebook, webhook };

const ALIASES = { twitter: 'x', li: 'linkedin', bsky: 'bluesky', fb: 'facebook', tg: 'telegram' };

export function platformName(name) {
  const n = String(name || '').toLowerCase().trim();
  return ALIASES[n] || n;
}

export function getPlatform(name) {
  const p = PLATFORMS[platformName(name)];
  if (!p) throw new Error(`Unknown platform "${name}" (known: ${Object.keys(PLATFORMS).join(', ')})`);
  return p;
}

/** Fields an account still needs before it can post. */
export function missingFields(account) {
  const p = getPlatform(account.platform);
  if (p.missing) return p.missing(account);
  return (p.required || []).filter((k) => !account[k]);
}

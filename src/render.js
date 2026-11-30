// Turn one master post into what a given account will actually publish:
// variant text -> UTM links -> link card or inline link -> hashtags -> fit (thread or truncate) -> media limits.
import fs from 'node:fs';
import path from 'node:path';
import { getPlatform } from './platforms/index.js';
import { applyUtm, appendHashtags, splitThread, truncate } from './content.js';

export function render(post, account, cfg) {
  const p = getPlatform(account.platform);
  const max = account.maxLength || p.maxLength;
  const variant = post.variants?.[account.id] ?? post.variants?.[p.name];
  const warnings = [];
  let text = String(variant ?? post.text).trim();

  const utmCtx = { platform: p.name, account: account.id, campaign: post.campaign || '', post: post.id || '' };
  const tagged = applyUtm({ text, link: post.link || '' }, cfg.utm, utmCtx);
  text = tagged.text;
  const link = tagged.link || '';

  let media = post.media || [];
  let cardLink = '';
  if (link && !text.includes(link)) {
    if (p.linkMode === 'card' && !media.length) cardLink = link;
    else text = `${text}\n\n${link}`;
  }

  if (!variant && post.hashtags?.length) {
    const maxTags = cfg.hashtags?.[p.name] ?? p.maxHashtags;
    text = appendHashtags(text, post.hashtags, maxTags);
  }

  if (media.length > p.maxImages) {
    warnings.push(`${p.label} takes at most ${p.maxImages} image(s): ${media.length - p.maxImages} dropped`);
    media = media.slice(0, p.maxImages);
  }
  if (media.some((m) => !m.alt)) warnings.push('image without alt text (hurts accessibility and reach)');
  const baseDir = post.base_dir || cfg.baseDir || process.cwd();
  for (const m of media) {
    if (/^https?:/i.test(m.src) || !Number.isFinite(p.maxImageBytes)) continue;
    try {
      const size = fs.statSync(path.resolve(baseDir, m.src)).size;
      if (size > p.maxImageBytes) warnings.push(`ERROR ${m.src} is ${(size / 1e6).toFixed(2)} MB, ${p.label} limit is ${(p.maxImageBytes / 1e6).toFixed(2)} MB`);
    } catch { /* missing files are reported by checkMedia */ }
  }

  const length = p.measure(text);
  let parts;
  if (length <= max) parts = [text];
  else if (p.threads && post.thread !== false) {
    parts = splitThread(text, { max, measure: p.measure, numbering: p.numbering });
    warnings.push(`${length}/${max} characters: posted as a ${parts.length}-part thread`);
  } else {
    parts = [truncate(text, { max, measure: p.measure })];
    warnings.push(`${length}/${max} characters: truncated (write a shorter "${p.name}" variant to control the cut)`);
  }
  if (!parts[0]?.trim() && !media.length) warnings.push('ERROR empty post');

  return {
    platform: p.name, account: account.id, parts, media, link, cardLink,
    linkTitle: post.link_title || '', lang: post.lang || '',
    length, max, warnings, measure: parts.map((x) => p.measure(x)),
  };
}

export const hasErrors = (rendered) => rendered.warnings.some((w) => w.startsWith('ERROR'));

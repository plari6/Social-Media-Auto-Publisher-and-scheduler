// Media items: { path | url, alt }. Loaded once per publish, checked against platform limits.
import fs from 'node:fs';
import path from 'node:path';
import { PublishError } from './http.js';

export const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

/** "img/a.png|Alt text; https://x/b.jpg" -> [{ src, alt }] */
export function parseMediaField(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((m) => (typeof m === 'string' ? { src: m, alt: '' } : { src: m.src || m.path || m.url, alt: m.alt || '' }));
  return String(value).split(/\s*;\s*|\n/).filter(Boolean).map((part) => {
    const [src, ...alt] = part.split('|');
    return { src: src.trim(), alt: alt.join('|').trim() };
  });
}

export function mediaType(src) {
  const ext = path.extname(String(src).split('?')[0]).toLowerCase();
  return IMAGE_TYPES[ext] || null;
}

/** Resolve local paths relative to baseDir, check they exist. Returns problems (strings). */
export function checkMedia(media, baseDir) {
  const problems = [];
  for (const m of media) {
    if (!mediaType(m.src)) problems.push(`${m.src}: only images are supported (png, jpg, gif, webp)`);
    if (/^https?:\/\//i.test(m.src)) continue;
    const p = path.resolve(baseDir, m.src);
    if (!fs.existsSync(p)) problems.push(`${m.src}: file not found (${p})`);
  }
  return problems;
}

export function createMediaLoader({ baseDir = process.cwd(), fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
  const cache = new Map();
  return async function load(item) {
    const key = item.src;
    if (cache.has(key)) return cache.get(key);
    const type = mediaType(item.src) || 'application/octet-stream';
    let bytes;
    if (/^https?:\/\//i.test(item.src)) {
      const res = await fetchImpl(item.src, { signal: AbortSignal.timeout(timeoutMs) }).catch((e) => {
        throw new PublishError(`media download failed: ${item.src}: ${e.message}`, { kind: 'transient' });
      });
      if (!res.ok) throw new PublishError(`media download ${res.status}: ${item.src}`, { kind: res.status >= 500 ? 'transient' : 'invalid' });
      bytes = Buffer.from(await res.arrayBuffer());
    } else {
      const p = path.resolve(baseDir, item.src);
      if (!fs.existsSync(p)) throw new PublishError(`media file not found: ${p}`, { kind: 'invalid' });
      bytes = fs.readFileSync(p);
    }
    const out = { bytes, type, alt: item.alt || '', name: path.basename(item.src.split('?')[0]) };
    cache.set(key, out);
    return out;
  };
}

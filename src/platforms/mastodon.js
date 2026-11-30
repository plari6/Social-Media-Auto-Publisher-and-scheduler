// Mastodon (any instance): /api/v1/statuses with Idempotency-Key, media via /api/v2/media, threads.
import { request, PublishError } from '../http.js';
import { mastodonLength } from '../content.js';

export default {
  name: 'mastodon',
  label: 'Mastodon',
  maxLength: 500,
  measure: mastodonLength,
  threads: true,
  numbering: true,
  maxImages: 4,
  maxImageBytes: 8 * 1024 * 1024,
  maxHashtags: 5,
  linkMode: 'inline',
  safeRetry: true, // Idempotency-Key makes a retry return the same status
  required: ['instance', 'accessToken'],

  fromEnv(env) {
    if (!env.MASTODON_URL) return null;
    return { id: 'mastodon', platform: 'mastodon', instance: env.MASTODON_URL, accessToken: env.MASTODON_TOKEN || '' };
  },

  base(account) { return String(account.apiBase || account.instance || '').replace(/\/+$/, ''); },
  headers(account) {
    if (!account.accessToken) throw new PublishError(`mastodon account "${account.id}": missing accessToken`, { kind: 'auth', platform: 'mastodon' });
    return { authorization: `Bearer ${account.accessToken}` };
  },

  async verify(account, ctx) {
    const r = await request(`${this.base(account)}/api/v1/accounts/verify_credentials`, { headers: this.headers(account), fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs, platform: 'mastodon' });
    return { name: '@' + r.data?.acct, id: r.data?.id };
  },

  async publish({ account, rendered, ctx, progress, saveProgress, idempotencyKey }) {
    const ids = [...(progress?.ids || [])];
    let firstUrl = progress?.url || '';
    for (let i = ids.length; i < rendered.parts.length; i++) {
      const body = { status: rendered.parts[i], visibility: account.visibility || 'public' };
      if (rendered.lang) body.language = rendered.lang;
      if (i === 0 && rendered.media.length) {
        body.media_ids = [];
        for (const item of rendered.media) {
          const img = await ctx.loadMedia(item);
          const fd = new FormData();
          fd.append('file', new Blob([img.bytes], { type: img.type }), img.name);
          if (img.alt) fd.append('description', img.alt);
          const up = await request(`${this.base(account)}/api/v2/media`, { method: 'POST', headers: this.headers(account), body: fd, fetchImpl: ctx.fetchImpl, timeoutMs: ctx.mediaTimeoutMs || 60_000, platform: 'mastodon' });
          body.media_ids.push(up.data.id);
        }
      }
      if (ids.length) body.in_reply_to_id = ids[ids.length - 1];
      const r = await request(`${this.base(account)}/api/v1/statuses`, {
        method: 'POST', headers: { ...this.headers(account), 'idempotency-key': `${idempotencyKey}-${i}` }, json: body,
        fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs, platform: 'mastodon', mutating: true,
      });
      ids.push(r.data.id);
      if (i === 0) firstUrl = r.data.url || '';
      await saveProgress?.({ ids, url: firstUrl });
    }
    return { remoteId: ids[0], ids, url: firstUrl };
  },
};

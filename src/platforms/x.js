// X (Twitter) API v2: POST /2/tweets, media via /2/media/upload, threads via reply.in_reply_to_tweet_id.
// Auth: OAuth 1.0a user context (4 keys from the developer portal) or an OAuth 2.0 user access token.
import { request, PublishError } from '../http.js';
import { oauth1Header } from '../oauth1.js';
import { xLength } from '../content.js';

export default {
  name: 'x',
  label: 'X (Twitter)',
  maxLength: 280,
  measure: xLength,
  threads: true,
  numbering: true,
  maxImages: 4,
  maxImageBytes: 5 * 1024 * 1024,
  maxHashtags: 2,
  linkMode: 'inline',
  safeRetry: true, // X refuses identical text with "duplicate content"
  defaultDailyCap: 17, // free tier: 17 posts per user per 24 h
  required: [],

  fromEnv(env) {
    if (!(env.X_API_KEY || env.TWITTER_API_KEY || env.X_OAUTH2_TOKEN)) return null;
    return {
      id: 'x', platform: 'x',
      apiKey: env.X_API_KEY || env.TWITTER_API_KEY || '',
      apiSecret: env.X_API_SECRET || env.TWITTER_API_SECRET || '',
      accessToken: env.X_ACCESS_TOKEN || env.TWITTER_ACCESS_TOKEN || '',
      accessSecret: env.X_ACCESS_SECRET || env.TWITTER_ACCESS_SECRET || '',
      oauth2Token: env.X_OAUTH2_TOKEN || '',
    };
  },

  missing(account) {
    if (account.oauth2Token) return [];
    return ['apiKey', 'apiSecret', 'accessToken', 'accessSecret'].filter((k) => !account[k]);
  },

  auth(account, method, url, params = {}) {
    if (account.oauth2Token) return `Bearer ${account.oauth2Token}`;
    const missing = this.missing(account);
    if (missing.length) throw new PublishError(`x account "${account.id}": missing ${missing.join(', ')}`, { kind: 'auth', platform: 'x' });
    return oauth1Header({
      method, url, params,
      consumerKey: account.apiKey, consumerSecret: account.apiSecret,
      token: account.accessToken, tokenSecret: account.accessSecret,
    });
  },

  base(account) { return account.apiBase || 'https://api.x.com'; },

  async verify(account, ctx) {
    const url = `${this.base(account)}/2/users/me`;
    const r = await request(url, { headers: { authorization: this.auth(account, 'GET', url) }, fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs, platform: 'x' });
    return { name: '@' + (r.data?.data?.username || '?'), id: r.data?.data?.id };
  },

  async uploadImage(account, img, ctx) {
    const url = `${this.base(account)}/2/media/upload`;
    const fd = new FormData();
    fd.append('media', new Blob([img.bytes], { type: img.type }), img.name);
    fd.append('media_category', img.type === 'image/gif' ? 'tweet_gif' : 'tweet_image');
    fd.append('media_type', img.type);
    const r = await request(url, {
      method: 'POST', headers: { authorization: this.auth(account, 'POST', url) }, body: fd,
      fetchImpl: ctx.fetchImpl, timeoutMs: ctx.mediaTimeoutMs || 60_000, platform: 'x',
    });
    const id = r.data?.data?.id || r.data?.media_id_string;
    if (!id) throw new PublishError('x: media upload returned no id', { kind: 'transient', platform: 'x' });
    if (img.alt) {
      const murl = `${this.base(account)}/2/media/metadata`;
      await request(murl, {
        method: 'POST', headers: { authorization: this.auth(account, 'POST', murl) },
        json: { id, metadata: { alt_text: { text: img.alt.slice(0, 1000) } } },
        fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs, platform: 'x',
      }).catch((e) => ctx.log?.(`x: alt text not saved (${e.message})`));
    }
    return id;
  },

  async publish({ account, rendered, ctx, progress, saveProgress }) {
    const url = `${this.base(account)}/2/tweets`;
    const ids = [...(progress?.ids || [])];
    for (let i = ids.length; i < rendered.parts.length; i++) {
      const body = { text: rendered.parts[i] };
      if (i === 0 && rendered.media.length) {
        const mediaIds = [];
        for (const item of rendered.media) mediaIds.push(await this.uploadImage(account, await ctx.loadMedia(item), ctx));
        body.media = { media_ids: mediaIds };
      }
      if (ids.length) body.reply = { in_reply_to_tweet_id: ids[ids.length - 1] };
      const r = await request(url, {
        method: 'POST', headers: { authorization: this.auth(account, 'POST', url) }, json: body,
        fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs, platform: 'x', mutating: true,
      });
      const id = r.data?.data?.id;
      if (!id) throw new PublishError('x: create post returned no id', { kind: 'ambiguous', platform: 'x' });
      ids.push(id);
      await saveProgress?.({ ids });
    }
    return { remoteId: ids[0], ids, url: `https://x.com/i/web/status/${ids[0]}` };
  },
};

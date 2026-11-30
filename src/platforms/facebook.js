// Facebook Page via Graph API: /{page}/feed (text + link card), /{page}/photos (one or several images).
import { request, PublishError } from '../http.js';
import { utf16Length } from '../content.js';

export default {
  name: 'facebook',
  label: 'Facebook Page',
  maxLength: 63206,
  measure: utf16Length,
  threads: false,
  numbering: false,
  maxImages: 10,
  maxImageBytes: 10 * 1024 * 1024,
  maxHashtags: 3,
  linkMode: 'card',
  safeRetry: false,
  required: ['pageId', 'pageToken'],

  fromEnv(env) {
    if (!env.FACEBOOK_PAGE_ID) return null;
    return { id: 'facebook', platform: 'facebook', pageId: env.FACEBOOK_PAGE_ID, pageToken: env.FACEBOOK_PAGE_TOKEN || '', graphVersion: env.FACEBOOK_GRAPH_VERSION || '' };
  },

  base(account) {
    if (!account.pageId || !account.pageToken) throw new PublishError(`facebook account "${account.id}": set pageId and pageToken (Page access token with pages_manage_posts)`, { kind: 'auth', platform: 'facebook' });
    return `${account.apiBase || 'https://graph.facebook.com'}/${account.graphVersion || 'v23.0'}`;
  },

  async verify(account, ctx) {
    const r = await request(`${this.base(account)}/${account.pageId}?fields=id,name&access_token=${encodeURIComponent(account.pageToken)}`, { fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs, platform: 'facebook' });
    return { name: r.data?.name, id: r.data?.id };
  },

  async photo(account, ctx, img, extra) {
    const fd = new FormData();
    fd.append('source', new Blob([img.bytes], { type: img.type }), img.name);
    fd.append('access_token', account.pageToken);
    if (img.alt) fd.append('alt_text_custom', img.alt);
    for (const [k, v] of Object.entries(extra)) fd.append(k, v);
    return request(`${this.base(account)}/${account.pageId}/photos`, { method: 'POST', body: fd, fetchImpl: ctx.fetchImpl, timeoutMs: ctx.mediaTimeoutMs || 60_000, platform: 'facebook', mutating: extra.published !== 'false' });
  },

  async publish({ account, rendered, ctx }) {
    const message = rendered.parts[0];
    let id;
    if (rendered.media.length === 1) {
      const r = await this.photo(account, ctx, await ctx.loadMedia(rendered.media[0]), { caption: message });
      id = r.data.post_id || r.data.id;
    } else {
      /** @type {Record<string,string>} */
      const form = { message, access_token: account.pageToken };
      if (rendered.cardLink) form.link = rendered.cardLink;
      for (let i = 0; i < rendered.media.length; i++) {
        const up = await this.photo(account, ctx, await ctx.loadMedia(rendered.media[i]), { published: 'false' });
        form[`attached_media[${i}]`] = JSON.stringify({ media_fbid: up.data.id });
      }
      const r = await request(`${this.base(account)}/${account.pageId}/feed`, { method: 'POST', form, fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs, platform: 'facebook', mutating: true });
      id = r.data.id;
    }
    return { remoteId: id, url: id ? `https://www.facebook.com/${id}` : '' };
  },
};

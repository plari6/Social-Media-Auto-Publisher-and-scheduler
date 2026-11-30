// LinkedIn Posts API (/rest/posts, versioned). Member posts need w_member_social;
// company page posts need w_organization_social and an urn:li:organization:<id> author.
import { request, PublishError } from '../http.js';
import { linkedinCommentary, utf16Length } from '../content.js';

export default {
  name: 'linkedin',
  label: 'LinkedIn',
  maxLength: 3000,
  measure: utf16Length,
  threads: false,
  numbering: false,
  maxImages: 20,
  maxImageBytes: 8 * 1024 * 1024,
  maxHashtags: 5,
  linkMode: 'card', // a link without images becomes an article card instead of inline text
  safeRetry: true, // LinkedIn rejects an identical repost as a duplicate
  required: ['accessToken'],

  fromEnv(env) {
    if (!env.LINKEDIN_ACCESS_TOKEN && !env.LINKEDIN_CLIENT_ID) return null;
    return {
      id: 'linkedin', platform: 'linkedin',
      accessToken: env.LINKEDIN_ACCESS_TOKEN || '',
      author: env.LINKEDIN_AUTHOR || '',
      version: env.LINKEDIN_VERSION || '',
    };
  },

  async token(account, ctx) {
    const stored = ctx.tokens?.get(account.id);
    const token = account.accessToken || stored?.access_token;
    if (!token) throw new PublishError(`linkedin account "${account.id}": no access token (run: postpilot auth linkedin)`, { kind: 'auth', platform: 'linkedin' });
    if (!account.accessToken && stored?.expires_at && stored.expires_at < Date.now()) {
      throw new PublishError(`linkedin account "${account.id}": token expired ${new Date(stored.expires_at).toISOString().slice(0, 10)} (run: postpilot auth linkedin --account ${account.id})`, { kind: 'auth', platform: 'linkedin' });
    }
    return { token, author: account.author || stored?.author || '' };
  },

  headers(account, token) {
    return {
      authorization: `Bearer ${token}`,
      'linkedin-version': account.version || process.env.LINKEDIN_VERSION || '202610',
      'x-restli-protocol-version': '2.0.0',
    };
  },

  async resolveAuthor(account, token, ctx) {
    const base = account.apiBase || 'https://api.linkedin.com';
    const r = await request(`${base}/v2/userinfo`, { headers: { authorization: `Bearer ${token}` }, fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs, platform: 'linkedin' });
    if (!r.data?.sub) throw new PublishError('linkedin: /v2/userinfo returned no member id (token needs the openid + profile scopes, or set LINKEDIN_AUTHOR)', { kind: 'auth', platform: 'linkedin' });
    return { author: `urn:li:person:${r.data.sub}`, name: r.data.name || r.data.email || r.data.sub };
  },

  async verify(account, ctx) {
    const { token, author } = await this.token(account, ctx);
    const who = await this.resolveAuthor(account, token, ctx);
    return { name: who.name, id: author || who.author };
  },

  async uploadImage(account, token, author, img, ctx) {
    const base = account.apiBase || 'https://api.linkedin.com';
    const init = await request(`${base}/rest/images?action=initializeUpload`, {
      method: 'POST', headers: this.headers(account, token), json: { initializeUploadRequest: { owner: author } },
      fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs, platform: 'linkedin',
    });
    const { uploadUrl, image } = init.data?.value || {};
    if (!uploadUrl || !image) throw new PublishError('linkedin: initializeUpload returned no uploadUrl', { kind: 'transient', platform: 'linkedin' });
    await request(uploadUrl, {
      method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': img.type }, body: img.bytes,
      fetchImpl: ctx.fetchImpl, timeoutMs: ctx.mediaTimeoutMs || 60_000, platform: 'linkedin', okStatuses: [200, 201],
    });
    return image;
  },

  async publish({ account, rendered, ctx }) {
    const base = account.apiBase || 'https://api.linkedin.com';
    let { token, author } = await this.token(account, ctx);
    if (!author) author = (await this.resolveAuthor(account, token, ctx)).author;
    const body = {
      author,
      commentary: linkedinCommentary(rendered.parts[0]),
      visibility: account.visibility || 'PUBLIC',
      distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
    };
    if (rendered.media.length) {
      const images = [];
      for (const item of rendered.media) {
        const img = await ctx.loadMedia(item);
        images.push({ id: await this.uploadImage(account, token, author, img, ctx), altText: img.alt || undefined });
      }
      body.content = images.length === 1 ? { media: { id: images[0].id, altText: images[0].altText } } : { multiImage: { images } };
    } else if (rendered.cardLink) {
      body.content = { article: { source: rendered.cardLink, title: rendered.linkTitle || hostOf(rendered.cardLink) } };
    }
    const r = await request(`${base}/rest/posts`, {
      method: 'POST', headers: this.headers(account, token), json: body,
      fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs, platform: 'linkedin', mutating: true,
    });
    const urn = r.headers.get('x-restli-id') || r.data?.id || '';
    return { remoteId: urn, url: urn ? `https://www.linkedin.com/feed/update/${urn}/` : '' };
  },
};

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
}

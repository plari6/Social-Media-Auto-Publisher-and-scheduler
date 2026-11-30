// Bluesky (AT Protocol): app password session, uploadBlob, createRecord with rich-text facets, threads.
import { request, PublishError } from '../http.js';
import { graphemeLength, blueskyFacets } from '../content.js';

const sessions = new Map(); // per process: createSession is rate limited (30 / 5 min)

export default {
  name: 'bluesky',
  label: 'Bluesky',
  maxLength: 300,
  measure: graphemeLength,
  threads: true,
  numbering: true,
  maxImages: 4,
  maxImageBytes: 1_000_000,
  maxHashtags: 3,
  linkMode: 'inline',
  safeRetry: false,
  required: ['identifier', 'appPassword'],

  fromEnv(env) {
    if (!env.BLUESKY_HANDLE) return null;
    return { id: 'bluesky', platform: 'bluesky', identifier: env.BLUESKY_HANDLE, appPassword: env.BLUESKY_APP_PASSWORD || '', service: env.BLUESKY_SERVICE || '' };
  },

  base(account) { return account.service || 'https://bsky.social'; },

  async session(account, ctx, fresh = false) {
    const key = `${this.base(account)}|${account.identifier}|${account.appPassword}`;
    if (!fresh && sessions.has(key)) return sessions.get(key);
    if (!account.identifier || !account.appPassword) throw new PublishError(`bluesky account "${account.id}": set identifier + appPassword (Settings > App passwords)`, { kind: 'auth', platform: 'bluesky' });
    const r = await request(`${this.base(account)}/xrpc/com.atproto.server.createSession`, {
      method: 'POST', json: { identifier: account.identifier, password: account.appPassword },
      fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs, platform: 'bluesky',
    }).catch((e) => { if (e.status === 400 || e.status === 401) e.kind = 'auth'; throw e; });
    const s = { jwt: r.data.accessJwt, did: r.data.did, handle: r.data.handle };
    sessions.set(key, s);
    return s;
  },

  async xrpc(account, ctx, nsid, opts) {
    const call = async (s) => request(`${this.base(account)}/xrpc/${nsid}`, {
      ...opts, headers: { ...(opts.headers || {}), authorization: `Bearer ${s.jwt}` },
      fetchImpl: ctx.fetchImpl, timeoutMs: opts.timeoutMs || ctx.timeoutMs, platform: 'bluesky',
    });
    try {
      return await call(await this.session(account, ctx));
    } catch (e) {
      if (e.status === 400 && /ExpiredToken/i.test(e.body)) return call(await this.session(account, ctx, true));
      throw e;
    }
  },

  async verify(account, ctx) {
    const s = await this.session(account, ctx, true);
    return { name: '@' + s.handle, id: s.did };
  },

  async publish({ account, rendered, ctx, progress, saveProgress }) {
    const s = await this.session(account, ctx);
    const refs = [...(progress?.ids || [])].map((x) => { const [uri, cid] = x.split('|'); return { uri, cid }; });
    const resolveHandle = async (handle) => {
      const r = await request(`${this.base(account)}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`, { fetchImpl: ctx.fetchImpl, timeoutMs: 5000, platform: 'bluesky' });
      return r.data?.did;
    };
    for (let i = refs.length; i < rendered.parts.length; i++) {
      const text = rendered.parts[i];
      /** @type {any} */
      const record = { $type: 'app.bsky.feed.post', text, createdAt: new Date().toISOString() };
      const facets = await blueskyFacets(text, resolveHandle);
      if (facets.length) record.facets = facets;
      if (rendered.lang) record.langs = [rendered.lang];
      if (i === 0 && rendered.media.length) {
        const images = [];
        for (const item of rendered.media) {
          const img = await ctx.loadMedia(item);
          if (img.bytes.length > this.maxImageBytes) throw new PublishError(`bluesky: ${img.name} is ${(img.bytes.length / 1e6).toFixed(2)} MB (limit 1 MB)`, { kind: 'invalid', platform: 'bluesky' });
          const up = await this.xrpc(account, ctx, 'com.atproto.repo.uploadBlob', { method: 'POST', headers: { 'content-type': img.type }, body: img.bytes, timeoutMs: ctx.mediaTimeoutMs || 60_000 });
          images.push({ image: up.data.blob, alt: img.alt || '' });
        }
        record.embed = { $type: 'app.bsky.embed.images', images };
      }
      if (refs.length) record.reply = { root: refs[0], parent: refs[refs.length - 1] };
      const r = await this.xrpc(account, ctx, 'com.atproto.repo.createRecord', {
        method: 'POST', json: { repo: s.did, collection: 'app.bsky.feed.post', record }, mutating: true,
      });
      refs.push({ uri: r.data.uri, cid: r.data.cid });
      await saveProgress?.({ ids: refs.map((x) => `${x.uri}|${x.cid}`) });
    }
    const rkey = refs[0].uri.split('/').pop();
    return { remoteId: refs[0].uri, ids: refs.map((x) => x.uri), url: `https://bsky.app/profile/${s.handle || s.did}/post/${rkey}` };
  },
};

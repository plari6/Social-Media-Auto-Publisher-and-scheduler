// One local HTTP server that behaves like the LinkedIn, X, Bluesky, Mastodon, Telegram, Facebook and webhook
// endpoints postpilot uses. Powers `postpilot demo` and the tests (no network, no keys).
// Failures can be injected: fakeApi.failNext({ match: 'POST /2/tweets', status: 503, times: 1 }).
import http from 'node:http';
import { xLength, graphemeLength } from './content.js';

export async function startFakeApi({ port = 0, log = () => {} } = {}) {
  const state = { calls: [], posts: [], rules: [], seq: 100, idem: new Map(), texts: new Map() };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    const url = new URL(req.url || '/', 'http://fake');
    const route = `${req.method} ${url.pathname}`;
    let body = null;
    const ctype = String(req.headers['content-type'] || '');
    if (ctype.includes('json')) { try { body = JSON.parse(raw.toString('utf8')); } catch { body = null; } }
    else if (ctype.includes('x-www-form-urlencoded')) body = Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
    else if (ctype.includes('multipart')) body = multipartFields(raw);
    state.calls.push({ route, headers: req.headers, body, bytes: raw.length, query: Object.fromEntries(url.searchParams) });

    const send = (status, data, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(data === undefined ? '' : JSON.stringify(data));
    };

    const rule = state.rules.find((r) => r.times > 0 && route.includes(r.match));
    if (rule && !rule.afterCreate) {
      rule.times--;
      if (rule.delayMs) await new Promise((r) => setTimeout(r, rule.delayMs));
      return send(rule.status, rule.body ?? { error: 'injected failure' }, rule.headers);
    }
    const created = (platform, record) => {
      const post = { platform, at: Date.now(), ...record };
      state.posts.push(post);
      log(`  [fake ${platform}] ${String(record.text || '').replace(/\s+/g, ' ').slice(0, 80)}`);
      return post;
    };
    const finish = async (status, data, headers) => {
      if (rule && rule.afterCreate) {
        rule.times--;
        await new Promise((r) => setTimeout(r, rule.delayMs || 0)); // created, but the answer is too slow
        return send(rule.status || 504, rule.body ?? { error: 'gateway timeout' });
      }
      return send(status, data, headers);
    };
    const dupCheck = (platform, text) => {
      const key = `${platform}|${text}`;
      if (state.texts.has(key)) return true;
      state.texts.set(key, true);
      return false;
    };
    const id = () => String(++state.seq);

    try {
      // ---------- LinkedIn ----------
      if (route === 'GET /v2/userinfo') return send(200, { sub: 'abc123', name: 'Demo Marketer' });
      if (route === 'POST /rest/images') {
        if (!req.headers['linkedin-version']) return send(400, { message: 'missing LinkedIn-Version' });
        const n = id();
        return send(200, { value: { uploadUrl: `http://${req.headers.host}/upload/li/${n}`, image: `urn:li:image:D${n}` } });
      }
      if (req.method === 'PUT' && url.pathname.startsWith('/upload/li/')) return send(201, undefined);
      if (route === 'POST /rest/posts') {
        if (!req.headers['linkedin-version']) return send(400, { message: 'missing LinkedIn-Version' });
        if (!body?.author || !body?.commentary) return send(422, { message: 'author and commentary required' });
        if (dupCheck('linkedin', body.commentary)) return send(422, { message: 'Content is a duplicate of urn:li:share:1', code: 'DUPLICATE_POST' });
        const urn = `urn:li:share:7${id()}`;
        created('linkedin', { id: urn, text: body.commentary, author: body.author, content: body.content });
        return finish(201, undefined, { 'x-restli-id': urn });
      }
      // ---------- X ----------
      if (url.pathname.startsWith('/2/')) {
        const auth = String(req.headers.authorization || '');
        if (!/^(OAuth |Bearer )/.test(auth)) return send(401, { title: 'Unauthorized', detail: 'Unauthorized' });
        if (route === 'GET /2/users/me') return send(200, { data: { id: '42', username: 'demo_brand' } });
        if (route === 'POST /2/media/upload') return send(200, { data: { id: `m${id()}`, media_key: 'x' } });
        if (route === 'POST /2/media/metadata') return send(200, { data: { associated_metadata: true } });
        if (route === 'POST /2/tweets') {
          if (xLength(body.text) > 280) return send(400, { detail: 'Your Tweet text is too long.' });
          if (dupCheck('x', body.text)) return send(403, { detail: 'You are not allowed to create a Tweet with duplicate content.' });
          const tid = `18${id()}`;
          created('x', { id: tid, text: body.text, reply_to: body.reply?.in_reply_to_tweet_id || null, media: body.media?.media_ids || [] });
          return finish(201, { data: { id: tid, text: body.text } });
        }
      }
      // ---------- Bluesky ----------
      if (route === 'POST /xrpc/com.atproto.server.createSession') {
        if (!body?.password || body.password === 'wrong') return send(401, { error: 'AuthenticationRequired', message: 'Invalid identifier or password' });
        return send(200, { accessJwt: 'jwt-demo', refreshJwt: 'r', did: 'did:plc:demo123', handle: body.identifier });
      }
      if (route === 'GET /xrpc/com.atproto.identity.resolveHandle') return send(200, { did: `did:plc:${url.searchParams.get('handle')?.split('.')[0]}` });
      if (route === 'POST /xrpc/com.atproto.repo.uploadBlob') return send(200, { blob: { $type: 'blob', ref: { $link: `bafk${id()}` }, mimeType: ctype, size: raw.length } });
      if (route === 'POST /xrpc/com.atproto.repo.createRecord') {
        const rec = body?.record || {};
        if (graphemeLength(rec.text || '') > 300) return send(400, { error: 'InvalidRequest', message: 'Record/text must not be longer than 300 graphemes' });
        const rkey = `3k${id()}`;
        created('bluesky', { id: rkey, text: rec.text, reply_to: rec.reply?.parent?.uri || null, facets: rec.facets || [], embed: rec.embed || null });
        return finish(200, { uri: `at://did:plc:demo123/app.bsky.feed.post/${rkey}`, cid: `bafy${rkey}` });
      }
      // ---------- Mastodon ----------
      if (route === 'GET /api/v1/accounts/verify_credentials') return send(200, { id: '7', acct: 'demo' });
      if (route === 'POST /api/v2/media') return send(200, { id: `med${id()}`, type: 'image' });
      if (route === 'POST /api/v1/statuses') {
        const key = String(req.headers['idempotency-key'] || '');
        if (key && state.idem.has(key)) return send(200, state.idem.get(key));
        const sid = `11${id()}`;
        const out = { id: sid, url: `https://mastodon.example/@demo/${sid}` };
        if (key) state.idem.set(key, out);
        created('mastodon', { id: sid, text: body.status, reply_to: body.in_reply_to_id || null, media: body.media_ids || [] });
        return finish(200, out);
      }
      // ---------- Telegram ----------
      const tg = url.pathname.match(/^\/bot([^/]+)\/(\w+)$/);
      if (tg) {
        if (tg[1] === 'bad') return send(401, { ok: false, error_code: 401, description: 'Unauthorized' });
        const m = tg[2];
        if (m === 'getMe') return send(200, { ok: true, result: { id: 1, username: 'demo_bot' } });
        if (m === 'getChat') return send(200, { ok: true, result: { id: -1001, title: 'Demo Channel' } });
        if (['sendMessage', 'sendPhoto', 'sendMediaGroup'].includes(m)) {
          const mid = Number(id());
          created('telegram', { id: String(mid), method: m, text: body?.text ?? body?.caption ?? (body?.media ? JSON.parse(body.media)[0]?.caption : '') ?? '' });
          return finish(200, { ok: true, result: m === 'sendMediaGroup' ? [{ message_id: mid }] : { message_id: mid } });
        }
      }
      // ---------- Facebook ----------
      const fb = url.pathname.match(/^\/v[\d.]+\/([^/]+)(?:\/(feed|photos))?$/);
      if (fb) {
        if (req.method === 'GET') return send(200, { id: fb[1], name: 'Demo Page' });
        if (fb[2] === 'photos') {
          const pid = id();
          if (body?.published === 'false') return send(200, { id: `ph${pid}` });
          created('facebook', { id: `${fb[1]}_${pid}`, text: body?.caption || '' });
          return finish(200, { id: `ph${pid}`, post_id: `${fb[1]}_${pid}` });
        }
        if (fb[2] === 'feed') {
          const pid = `${fb[1]}_${id()}`;
          created('facebook', { id: pid, text: body?.message, link: body?.link || null });
          return finish(200, { id: pid });
        }
      }
      // ---------- Webhook ----------
      if (route === 'POST /hook') {
        const hid = `wh${id()}`;
        created('webhook', { id: hid, text: body?.text, signature: req.headers['x-postpilot-signature'] || null, network: body?.network });
        return finish(200, { id: hid });
      }
      return send(404, { error: `fake api: no route ${route}` });
    } catch (e) {
      return send(500, { error: e.message });
    }
  });

  await new Promise((r) => server.listen(port, '127.0.0.1', () => r(undefined)));
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());
  const base = `http://127.0.0.1:${addr.port}`;
  return {
    base,
    state,
    failNext(rule) { state.rules.push({ times: 1, ...rule }); },
    postsFor(platform) { return state.posts.filter((p) => p.platform === platform); },
    reset() { state.calls.length = 0; state.posts.length = 0; state.rules.length = 0; state.texts.clear(); state.idem.clear(); },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r(undefined)); }),
  };
}

/** Accounts for every platform pointing at the fake server. */
export function fakeAccounts(base) {
  return [
    { id: 'acme-linkedin', platform: 'linkedin', label: 'ACME on LinkedIn', apiBase: base, accessToken: 'li-token', author: 'urn:li:organization:12345' },
    { id: 'acme-x', platform: 'x', label: '@acme on X', apiBase: base, apiKey: 'ck', apiSecret: 'cs', accessToken: 'at', accessSecret: 'as' },
    { id: 'acme-bluesky', platform: 'bluesky', label: 'acme.bsky.social', service: base, identifier: 'acme.bsky.social', appPassword: 'app-pass' },
    { id: 'acme-mastodon', platform: 'mastodon', label: '@acme@mastodon.social', instance: base, accessToken: 'm-token' },
    { id: 'acme-telegram', platform: 'telegram', label: 'ACME channel', apiBase: base, botToken: '123:abc', chatId: '@acme_news' },
    { id: 'acme-facebook', platform: 'facebook', label: 'ACME Page', apiBase: base, pageId: '987', pageToken: 'fb-token' },
    { id: 'zapier-instagram', platform: 'webhook', label: 'Instagram via Zapier', url: `${base}/hook`, secret: 'whsec', network: 'instagram' },
  ];
}

function multipartFields(buf) {
  const s = buf.toString('latin1');
  const out = {};
  for (const m of s.matchAll(/name="([^"]+)"\r\n\r\n([\s\S]*?)\r\n--/g)) out[m[1]] = Buffer.from(m[2], 'latin1').toString('utf8');
  for (const m of s.matchAll(/name="([^"]+)"; filename="([^"]*)"/g)) out[m[1]] = { filename: m[2] };
  return out;
}

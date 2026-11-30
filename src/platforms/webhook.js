// Generic signed webhook: hand the post to Zapier / Make / n8n for any other network (Instagram, TikTok, Pinterest...).
// Signature: x-postpilot-signature: sha256=hex(HMAC_SHA256(secret, `${timestamp}.${body}`)).
import crypto from 'node:crypto';
import { request, PublishError } from '../http.js';
import { utf16Length } from '../content.js';

export function signWebhook(secret, timestamp, body) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

export default {
  name: 'webhook',
  label: 'Webhook (Zapier/Make/n8n)',
  maxLength: Infinity,
  measure: utf16Length,
  threads: false,
  numbering: false,
  maxImages: Infinity,
  maxImageBytes: Infinity,
  maxHashtags: Infinity,
  linkMode: 'inline',
  safeRetry: false,
  required: ['url'],

  fromEnv(env) {
    if (!env.PUBLISH_WEBHOOK_URL) return null;
    return { id: 'webhook', platform: 'webhook', url: env.PUBLISH_WEBHOOK_URL, secret: env.PUBLISH_WEBHOOK_SECRET || '' };
  },

  async verify(account) {
    if (!account.url) throw new PublishError('webhook: missing url', { kind: 'auth', platform: 'webhook' });
    return { name: new URL(account.url).host, id: account.url };
  },

  async publish({ account, rendered, ctx, post, idempotencyKey }) {
    if (!account.url) throw new PublishError('webhook: missing url', { kind: 'auth', platform: 'webhook' });
    const payload = {
      event: 'post.publish',
      id: idempotencyKey,
      post_id: post?.id,
      account: account.id,
      network: account.network || 'webhook',
      text: rendered.parts.join('\n\n'),
      parts: rendered.parts,
      link: rendered.link || null,
      media: rendered.media.map((m) => ({ src: m.src, alt: m.alt })),
      campaign: post?.campaign || null,
      scheduled_at: post?.scheduled_at ? new Date(post.scheduled_at).toISOString() : null,
    };
    const body = JSON.stringify(payload);
    const ts = Math.floor(Date.now() / 1000);
    const headers = { 'content-type': 'application/json', 'x-postpilot-timestamp': String(ts), 'x-postpilot-id': idempotencyKey };
    if (account.secret) headers['x-postpilot-signature'] = signWebhook(account.secret, ts, body);
    const r = await request(account.url, { method: 'POST', headers, body, fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs, platform: 'webhook', mutating: true });
    return { remoteId: r.data?.id ? String(r.data.id) : idempotencyKey, url: r.data?.url || '' };
  },
};

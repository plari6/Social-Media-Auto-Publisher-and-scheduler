// Telegram channel/group via Bot API: sendMessage, sendPhoto, sendMediaGroup. Long text -> several messages.
import { request, PublishError } from '../http.js';
import { utf16Length } from '../content.js';

const CAPTION_MAX = 1024;

export default {
  name: 'telegram',
  label: 'Telegram',
  maxLength: 4096,
  measure: utf16Length,
  threads: true,
  numbering: false,
  maxImages: 10,
  maxImageBytes: 10 * 1024 * 1024,
  maxHashtags: Infinity,
  linkMode: 'inline',
  safeRetry: false,
  required: ['botToken', 'chatId'],

  fromEnv(env) {
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHANNEL) return null;
    return { id: 'telegram', platform: 'telegram', botToken: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHANNEL };
  },

  url(account, method) {
    if (!account.botToken || !account.chatId) throw new PublishError(`telegram account "${account.id}": set botToken and chatId (@channel or -100...)`, { kind: 'auth', platform: 'telegram' });
    return `${account.apiBase || 'https://api.telegram.org'}/bot${account.botToken}/${method}`;
  },

  async verify(account, ctx) {
    const me = await request(this.url(account, 'getMe'), { fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs, platform: 'telegram' });
    const chat = await request(this.url(account, 'getChat') + `?chat_id=${encodeURIComponent(account.chatId)}`, { fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs, platform: 'telegram' });
    return { name: `@${me.data.result.username} -> ${chat.data.result.title || account.chatId}`, id: String(chat.data.result.id) };
  },

  async publish({ account, rendered, ctx, progress, saveProgress }) {
    const ids = [...(progress?.ids || [])];
    const call = (method, opts) => request(this.url(account, method), { method: 'POST', fetchImpl: ctx.fetchImpl, timeoutMs: ctx.timeoutMs, platform: 'telegram', mutating: true, ...opts });
    const parts = [...rendered.parts];
    let step = 0;
    if (rendered.media.length) {
      const captionFits = utf16Length(parts[0]) <= CAPTION_MAX;
      if (ids.length === 0) {
        const fd = new FormData();
        fd.append('chat_id', account.chatId);
        const imgs = [];
        for (const item of rendered.media) imgs.push(await ctx.loadMedia(item));
        if (imgs.length === 1) {
          fd.append('photo', new Blob([imgs[0].bytes], { type: imgs[0].type }), imgs[0].name);
          if (captionFits) fd.append('caption', parts[0]);
          const r = await call('sendPhoto', { body: fd });
          ids.push(String(r.data.result.message_id));
        } else {
          const media = imgs.map((img, i) => {
            fd.append(`f${i}`, new Blob([img.bytes], { type: img.type }), img.name);
            return { type: 'photo', media: `attach://f${i}`, ...(i === 0 && captionFits ? { caption: parts[0] } : {}) };
          });
          fd.append('media', JSON.stringify(media));
          const r = await call('sendMediaGroup', { body: fd });
          ids.push(String(r.data.result[0].message_id));
        }
        await saveProgress?.({ ids });
      }
      step = 1;
      if (captionFits) parts.shift();
    }
    for (let i = ids.length - step; i < parts.length; i++) {
      const r = await call('sendMessage', { json: { chat_id: account.chatId, text: parts[i], link_preview_options: { is_disabled: i > 0 } } });
      ids.push(String(r.data.result.message_id));
      await saveProgress?.({ ids });
    }
    const chat = String(account.chatId);
    const url = chat.startsWith('@') ? `https://t.me/${chat.slice(1)}/${ids[0]}` : '';
    return { remoteId: ids[0], ids, url };
  },
};

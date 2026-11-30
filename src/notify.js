// Owner alerts: Slack / Discord / Teams / any webhook (auto-detected by URL) and a Telegram chat.
// The same alert key is sent at most once per `throttleMs`, so a dead token does not spam the team.
import { HOUR } from './util.js';

export function createNotifier({ alerts = {}, db, fetchImpl = fetch, log = console.log, throttleMs = 6 * HOUR } = {}) {
  const channels = [];
  if (alerts.webhookUrl) channels.push({ name: 'webhook', send: (text) => postWebhook(alerts.webhookUrl, text, fetchImpl) });
  if (alerts.telegramBotToken && alerts.telegramChatId) {
    channels.push({
      name: 'telegram',
      send: async (text) => {
        const res = await fetchImpl(`https://api.telegram.org/bot${alerts.telegramBotToken}/sendMessage`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: alerts.telegramChatId, text: text.slice(0, 4000), link_preview_options: { is_disabled: true } }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new Error(`telegram ${res.status}`);
      },
    });
  }
  return {
    configured: channels.length > 0,
    channels: channels.map((c) => c.name),
    /** Returns true if delivered to at least one channel (or logged when none is configured). */
    async send(text, { key, now = Date.now() } = {}) {
      if (key && db) {
        const last = db.kv.get(`alert:${key}`);
        if (last && now - last < throttleMs) return false;
      }
      let ok = !channels.length;
      if (!channels.length) log(`[alert] ${text}`);
      for (const c of channels) {
        try { await c.send(text); ok = true; } catch (e) { log(`[alert] ${c.name} failed: ${e.message}`); }
      }
      if (ok && key && db) db.kv.set(`alert:${key}`, now);
      return ok;
    },
  };
}

async function postWebhook(url, text, fetchImpl) {
  const host = new URL(url).hostname;
  let body;
  if (/discord(app)?\.com$/.test(host)) body = { content: text.slice(0, 1990), flags: 4 };
  else if (/office\.com$|webhook\.office|logic\.azure\.com$/.test(host)) body = { text };
  else body = { text }; // Slack and most generic receivers
  const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`webhook ${res.status}`);
}

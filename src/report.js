// Self-contained HTML content calendar + delivery report (share with the client, or serve at /calendar).
import { formatLocal, zonedParts, DAY } from './util.js';
import { postStatus } from './posts.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const STATUS_CLASS = {
  published: 'ok', pending: 'wait', retry: 'warn', publishing: 'warn', failed: 'bad', unknown: 'bad', skipped: 'bad', cancelled: 'mute',
};
const PLATFORM_ICON = { linkedin: 'in', x: '𝕏', bluesky: '🦋', mastodon: 'M', telegram: 'TG', facebook: 'f', webhook: '↗' };

export function buildReport({ db, cfg, now = Date.now(), pastDays = 7, futureDays = 30, title = 'Social media calendar' }) {
  const posts = db.listPosts({ from: now - pastDays * DAY, to: now + futureDays * DAY, limit: 2000 });
  const allTargets = db.listTargets({ from: now - pastDays * DAY, to: now + futureDays * DAY, limit: 5000 });
  const byPost = new Map();
  for (const t of allTargets) { if (!byPost.has(t.post_id)) byPost.set(t.post_id, []); byPost.get(t.post_id).push(t); }

  // Group occurrences per day: a repeating post appears on each day it runs.
  const days = new Map();
  for (const t of allTargets) {
    const key = formatLocal(t.run_at, cfg.timezone).slice(0, 10);
    if (!days.has(key)) days.set(key, new Map());
    const slot = `${t.post_id}#${t.occurrence}`;
    const d = days.get(key);
    if (!d.has(slot)) d.set(slot, { postId: t.post_id, occurrence: t.occurrence, runAt: t.run_at, targets: [] });
    d.get(slot).targets.push(t);
  }
  const postsById = new Map(posts.map((p) => [p.id, p]));
  for (const p of db.listPosts({ limit: 5000 })) if (!postsById.has(p.id)) postsById.set(p.id, p);

  const counts = { published: 0, scheduled: 0, problems: 0 };
  for (const t of allTargets) {
    if (t.status === 'published') counts.published++;
    else if (['pending', 'retry'].includes(t.status) && t.post_state === 'scheduled') counts.scheduled++;
    else if (['failed', 'unknown', 'skipped'].includes(t.status)) counts.problems++;
  }
  const drafts = posts.filter((p) => p.state === 'draft').length;
  const perPlatform = {};
  for (const t of allTargets) {
    perPlatform[t.platform] ??= { published: 0, planned: 0 };
    if (t.status === 'published') perPlatform[t.platform].published++;
    else if (['pending', 'retry'].includes(t.status)) perPlatform[t.platform].planned++;
  }

  const todayKey = formatLocal(now, cfg.timezone).slice(0, 10);
  const dayHtml = [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, slots]) => {
    const p = zonedParts(slots.values().next().value.runAt, cfg.timezone);
    const label = new Date(Date.UTC(p.y, p.m - 1, p.d)).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' });
    const items = [...slots.values()].sort((a, b) => a.runAt - b.runAt).map((s) => {
      const post = postsById.get(s.postId);
      if (!post) return '';
      const status = postStatus(post, byPost.get(s.postId)?.filter((t) => t.occurrence === s.occurrence) || s.targets);
      const chips = s.targets.map((t) => {
        const cls = post.state === 'draft' ? 'mute' : STATUS_CLASS[t.status] || 'wait';
        const inner = `<span class="ic">${PLATFORM_ICON[t.platform] || '•'}</span>${esc(t.account_id)}`;
        const tip = esc(t.error || t.status);
        return t.remote_url ? `<a class="chip ${cls}" href="${esc(t.remote_url)}" target="_blank" rel="noopener" title="${tip}">${inner}</a>`
          : `<span class="chip ${cls}" title="${tip}">${inner}</span>`;
      }).join('');
      const errors = s.targets.filter((t) => t.error && t.status !== 'published').map((t) => `<div class="err">${esc(t.account_id)}: ${esc(t.error)}</div>`).join('');
      const repeat = post.repeat_every ? ` · repeats every ${esc(post.repeat_every)} (${s.occurrence + 1}/${post.repeat_times})` : '';
      return `<article class="post"><div class="time">${formatLocal(s.runAt, cfg.timezone).slice(11)}</div>
        <div class="body"><div class="meta"><span class="status s-${esc(status.replace(/\s+/g, '-'))}">${esc(status)}</span>
        ${post.campaign ? `<span class="camp">${esc(post.campaign)}</span>` : ''}<span class="id">${esc(post.id)}${repeat}</span></div>
        <p>${esc(post.text).replace(/\n/g, '<br>')}</p>
        ${post.media?.length ? `<div class="media">🖼 ${post.media.length} image(s)</div>` : ''}
        <div class="chips">${chips}</div>${errors}</div></article>`;
    }).join('');
    return `<section class="day${key === todayKey ? ' today' : ''}${key < todayKey ? ' past' : ''}"><h2>${esc(label)}${key === todayKey ? ' · today' : ''}</h2>${items}</section>`;
  }).join('') || '<p class="empty">Nothing scheduled in this window. Add posts with <code>postpilot add</code> or <code>postpilot import calendar.csv</code>.</p>';

  const platformRows = Object.entries(perPlatform).map(([p, c]) => `<span class="pp"><b>${PLATFORM_ICON[p] || ''} ${esc(p)}</b> ${c.published} live · ${c.planned} planned</span>`).join('');

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
:root{--bg:#f7f7f5;--card:#fff;--ink:#1d1d1f;--mute:#6b6b70;--line:#e4e4e0;--ok:#1a7f4b;--okb:#e3f4ea;--warn:#9a6700;--warnb:#fff4d6;--bad:#b42318;--badb:#fde7e5;--wait:#3a5ccc;--waitb:#e8edfc}
@media (prefers-color-scheme:dark){:root{--bg:#141416;--card:#1d1d20;--ink:#ececef;--mute:#9a9aa2;--line:#2e2e33;--okb:#163626;--ok:#6fd39c;--warnb:#3a2f10;--warn:#f0c56b;--badb:#3d1714;--bad:#ff8f84;--waitb:#1b2547;--wait:#9db3ff}}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--ink)}
header{padding:28px 32px 8px;max-width:1000px;margin:auto}h1{margin:0 0 4px;font-size:24px}.sub{color:var(--mute);font-size:13px}
.kpis{display:flex;gap:12px;flex-wrap:wrap;margin:18px 0 6px}.kpi{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 16px;min-width:130px}
.kpi b{display:block;font-size:24px;font-variant-numeric:tabular-nums}.kpi span{color:var(--mute);font-size:12px;text-transform:uppercase;letter-spacing:.04em}
.pps{display:flex;gap:14px;flex-wrap:wrap;font-size:13px;color:var(--mute);margin-top:8px}.pp b{color:var(--ink);font-weight:600}
main{max-width:1000px;margin:auto;padding:8px 32px 48px}.day h2{font-size:14px;text-transform:uppercase;letter-spacing:.05em;color:var(--mute);margin:26px 0 10px}
.day.today h2{color:var(--wait)}.day.past{opacity:.85}
.post{display:flex;gap:16px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin-bottom:10px}
.time{font-weight:600;font-variant-numeric:tabular-nums;min-width:48px}.body{flex:1;min-width:0}.body p{margin:6px 0 8px;white-space:normal;overflow-wrap:anywhere}
.meta{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:12px}.id{color:var(--mute)}.camp{background:var(--waitb);color:var(--wait);padding:1px 8px;border-radius:99px}
.status{padding:1px 8px;border-radius:99px;background:var(--waitb);color:var(--wait);font-weight:600}
.s-published{background:var(--okb);color:var(--ok)}.s-failed,.s-needs-attention,.s-partial{background:var(--badb);color:var(--bad)}.s-draft,.s-cancelled{background:var(--line);color:var(--mute)}.s-partly-published{background:var(--warnb);color:var(--warn)}
.chips{display:flex;gap:6px;flex-wrap:wrap}.chip{display:inline-flex;gap:6px;align-items:center;font-size:12px;padding:3px 9px;border-radius:8px;text-decoration:none;border:1px solid transparent}
.chip.ok{background:var(--okb);color:var(--ok)}.chip.warn{background:var(--warnb);color:var(--warn)}.chip.bad{background:var(--badb);color:var(--bad)}.chip.wait{background:var(--waitb);color:var(--wait)}.chip.mute{background:var(--line);color:var(--mute)}
a.chip:hover{border-color:currentColor}.ic{font-weight:700}.err{font-size:12px;color:var(--bad);margin-top:6px}.media{font-size:12px;color:var(--mute);margin-bottom:6px}.empty{color:var(--mute)}
</style></head><body><header><h1>${esc(title)}</h1>
<div class="sub">Times in ${esc(cfg.timezone)} · generated ${esc(formatLocal(now, cfg.timezone))} · last ${pastDays} days and next ${futureDays} days</div>
<div class="kpis"><div class="kpi"><b>${counts.published}</b><span>Published</span></div><div class="kpi"><b>${counts.scheduled}</b><span>Scheduled</span></div>
<div class="kpi"><b>${drafts}</b><span>Drafts to approve</span></div><div class="kpi"><b>${counts.problems}</b><span>Need attention</span></div></div>
<div class="pps">${platformRows}</div></header><main>${dayHtml}</main></body></html>`;
}

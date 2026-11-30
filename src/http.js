// fetch with timeout + error classification shared by every platform.

/**
 * Error kinds decide what the scheduler does next:
 *  auth       -> stop, alert (token expired / missing permission)
 *  invalid    -> stop, alert (content rejected: too long, bad media)
 *  duplicate  -> stop (platform says the same text was already posted)
 *  rate_limit -> retry after the platform's reset time
 *  transient  -> retry with backoff (5xx, network refused)
 *  ambiguous  -> request may have reached the platform (timeout / connection reset after sending)
 */
export class PublishError extends Error {
  constructor(message, { kind = 'transient', status = 0, retryAfterMs = 0, platform = '', body = '' } = {}) {
    super(message);
    this.name = 'PublishError';
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.platform = platform;
    this.body = body;
  }
}

const DUPLICATE_RE = /duplicate|already (been )?(posted|published)|same content|DUPLICATE_POST/i;

/** Rate limit reset from headers/body: Retry-After, x-rate-limit-reset, X 24h user cap, Telegram retry_after. */
export function retryAfterFrom(headers, data, now = Date.now()) {
  const get = (k) => (headers?.get ? headers.get(k) : headers?.[k]);
  const ra = get('retry-after');
  if (ra) {
    const secs = Number(ra);
    if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
    const at = Date.parse(ra);
    if (!Number.isNaN(at)) return Math.max(0, at - now);
  }
  const userLeft = get('x-user-limit-24hour-remaining');
  const userReset = userLeft != null && Number(userLeft) === 0 ? Number(get('x-user-limit-24hour-reset')) : NaN;
  const reset = Number.isFinite(userReset) ? userReset : Number(get('x-rate-limit-reset') || get('x-ratelimit-reset'));
  if (Number.isFinite(reset) && reset > 0) {
    const ms = reset > 1e12 ? reset : reset > 1e9 ? reset * 1000 : NaN; // epoch seconds or ms
    if (Number.isFinite(ms)) return Math.max(0, ms - now);
    return reset * 1000; // seconds until reset
  }
  const tg = data?.parameters?.retry_after;
  if (Number.isFinite(tg)) return tg * 1000;
  return 0;
}

export function classifyStatus(status, bodyText) {
  if (status === 429) return 'rate_limit';
  if (DUPLICATE_RE.test(bodyText || '') && [400, 403, 409, 422].includes(status)) return 'duplicate';
  if (status === 401) return 'auth';
  if (status === 403) return /rate|limit|too many/i.test(bodyText || '') ? 'rate_limit' : 'auth';
  if (status >= 500 || status === 408) return 'transient';
  return 'invalid';
}

/**
 * HTTP call that returns { status, headers, data, text } or throws PublishError.
 * `mutating: true` marks requests that create something: a timeout there is "ambiguous".
 */
export async function request(url, {
  method = 'GET', headers = {}, json, form, body, timeoutMs = 20_000,
  fetchImpl = fetch, platform = '', mutating = false, okStatuses,
} = {}) {
  const h = { 'user-agent': 'postpilot/1.0', ...headers };
  let payload = body;
  if (json !== undefined) { payload = JSON.stringify(json); h['content-type'] = 'application/json'; }
  else if (form !== undefined) { payload = new URLSearchParams(form).toString(); h['content-type'] = 'application/x-www-form-urlencoded'; }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(url, { method, headers: h, body: payload, signal: ac.signal });
  } catch (err) {
    clearTimeout(timer);
    const code = err?.cause?.code || err?.code || '';
    const refused = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET_BEFORE/.test(code);
    const timedOut = err?.name === 'AbortError';
    const kind = mutating && !refused ? 'ambiguous' : 'transient';
    throw new PublishError(`${platform} ${method} ${shortUrl(url)}: ${timedOut ? `timeout after ${timeoutMs} ms` : code || err.message}`, { kind, platform });
  }
  let text = '';
  try { text = await res.text(); } finally { clearTimeout(timer); }
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  const ok = okStatuses ? okStatuses.includes(res.status) : res.ok;
  if (!ok || (data && data.ok === false)) {
    const status = data && data.ok === false && res.ok ? (data.error_code || 400) : res.status;
    const kind = classifyStatus(status, text);
    const msg = errorMessage(data, text);
    throw new PublishError(`${platform} ${status}: ${msg}`, {
      kind, status, platform, body: text.slice(0, 1000),
      retryAfterMs: kind === 'rate_limit' ? retryAfterFrom(res.headers, data) || 60_000 : 0,
    });
  }
  return { status: res.status, headers: res.headers, data, text };
}

function errorMessage(data, text) {
  if (data) {
    const parts = [
      data.detail, data.title, data.message, data.error_description, data.description,
      typeof data.error === 'string' ? data.error : data.error?.message,
      data.errors?.[0]?.message, data.errors?.[0]?.detail,
    ].filter(Boolean);
    if (parts.length) return [...new Set(parts)].join(' - ').slice(0, 300);
  }
  return (text || '(empty body)').replace(/\s+/g, ' ').slice(0, 300);
}

function shortUrl(url) {
  try { const u = new URL(url); return u.host + u.pathname; } catch { return String(url).slice(0, 80); }
}

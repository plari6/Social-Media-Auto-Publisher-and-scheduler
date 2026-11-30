// OAuth 1.0a (HMAC-SHA1) request signing for the X API user context.
import crypto from 'node:crypto';

const enc = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

/**
 * Build the Authorization header. `params` = query/form params that are part of the signature
 * (JSON and multipart bodies are not signed, as the spec says).
 */
export function oauth1Header({ method, url, consumerKey, consumerSecret, token, tokenSecret, params = {}, nonce, timestamp }) {
  const u = new URL(url);
  const oauth = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: nonce || crypto.randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: String(timestamp ?? Math.floor(Date.now() / 1000)),
    oauth_token: token,
    oauth_version: '1.0',
  };
  const all = [];
  for (const [k, v] of u.searchParams) all.push([enc(k), enc(v)]);
  for (const [k, v] of Object.entries(params)) all.push([enc(k), enc(v)]);
  for (const [k, v] of Object.entries(oauth)) all.push([enc(k), enc(v)]);
  all.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
  const paramString = all.map(([k, v]) => `${k}=${v}`).join('&');
  const baseUrl = `${u.protocol}//${u.host}${u.pathname}`;
  const base = [method.toUpperCase(), enc(baseUrl), enc(paramString)].join('&');
  const key = `${enc(consumerSecret)}&${enc(tokenSecret || '')}`;
  const signature = crypto.createHmac('sha1', key).update(base).digest('base64');
  const header = { ...oauth, oauth_signature: signature };
  return 'OAuth ' + Object.entries(header).map(([k, v]) => `${enc(k)}="${enc(v)}"`).join(', ');
}

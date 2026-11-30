// LinkedIn 3-legged OAuth on localhost: opens the consent page, catches the callback, stores the token
// (60-day access token; refresh token only for apps LinkedIn approved for it) and the author URN.
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { request } from './http.js';
import { DAY } from './util.js';

const AUTH_URL = 'https://www.linkedin.com/oauth/v2/authorization';
const TOKEN_URL = 'https://www.linkedin.com/oauth/v2/accessToken';

export function linkedinAuthUrl({ clientId, redirectUri, scopes, state }) {
  const u = new URL(AUTH_URL);
  u.search = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: scopes, state }).toString();
  return u.toString();
}

export async function exchangeCode({ code, clientId, clientSecret, redirectUri, fetchImpl = fetch, tokenUrl = TOKEN_URL }) {
  const r = await request(tokenUrl, { method: 'POST', form: { grant_type: 'authorization_code', code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri }, fetchImpl, platform: 'linkedin' });
  return tokenRecord(r.data);
}

export async function refreshLinkedin({ refreshToken, clientId, clientSecret, fetchImpl = fetch, tokenUrl = TOKEN_URL }) {
  const r = await request(tokenUrl, { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret }, fetchImpl, platform: 'linkedin' });
  return tokenRecord(r.data);
}

function tokenRecord(d, now = Date.now()) {
  return {
    access_token: d.access_token,
    refresh_token: d.refresh_token || null,
    expires_at: d.expires_in ? now + d.expires_in * 1000 : null,
    refresh_expires_at: d.refresh_token_expires_in ? now + d.refresh_token_expires_in * 1000 : null,
  };
}

/** Interactive flow. Resolves with the stored token record. */
export async function linkedinLogin({ db, accountId = 'linkedin', env = process.env, port = 8765, log = console.log, openBrowser = true, timeoutMs = 5 * 60_000 }) {
  const clientId = env.LINKEDIN_CLIENT_ID;
  const clientSecret = env.LINKEDIN_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new Error('Set LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET (LinkedIn developer app > Auth tab)');
  const redirectUri = env.LINKEDIN_REDIRECT_URI || `http://localhost:${port}/callback`;
  const scopes = env.LINKEDIN_SCOPES || 'openid profile w_member_social';
  const state = crypto.randomBytes(12).toString('hex');
  const url = linkedinAuthUrl({ clientId, redirectUri, scopes, state });

  const code = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url || '/', redirectUri);
      if (!u.pathname.endsWith('/callback')) { res.writeHead(404).end(); return; }
      const err = u.searchParams.get('error');
      const ok = !err && u.searchParams.get('state') === state && u.searchParams.get('code');
      res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(ok ? '<h2>LinkedIn connected. You can close this tab.</h2>' : `<h2>Login failed: ${String(err || 'state mismatch').replace(/</g, '&lt;')}</h2>`);
      server.close();
      clearTimeout(timer);
      if (ok) resolve(u.searchParams.get('code'));
      else reject(new Error(`LinkedIn login failed: ${err || 'state mismatch'} ${u.searchParams.get('error_description') || ''}`));
    });
    const timer = setTimeout(() => { server.close(); reject(new Error('Timed out waiting for the LinkedIn callback')); }, timeoutMs);
    server.listen(port, () => {
      log(`Add this redirect URL to your LinkedIn app (Auth tab): ${redirectUri}`);
      log(`Open this page and approve access:\n${url}\n`);
      if (openBrowser && process.platform === 'win32') spawn('cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')], { stdio: 'ignore', detached: true }).unref();
      else if (openBrowser) spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
    });
    server.on('error', reject);
  });

  const token = await exchangeCode({ code, clientId, clientSecret, redirectUri });
  const who = await request('https://api.linkedin.com/v2/userinfo', { headers: { authorization: `Bearer ${token.access_token}` }, platform: 'linkedin' }).catch(() => null);
  const author = env.LINKEDIN_AUTHOR || (who?.data?.sub ? `urn:li:person:${who.data.sub}` : null);
  const record = { ...token, author, name: who?.data?.name || null };
  db.tokens.set(accountId, record);
  return record;
}

/** Refresh stored LinkedIn tokens that expire within 7 days (when LinkedIn issued a refresh token). */
export async function refreshExpiring({ db, env = process.env, now = Date.now(), fetchImpl = fetch, log = () => {} }) {
  const out = [];
  for (const t of db.tokens.all()) {
    if (!t.expires_at || t.expires_at - now > 7 * DAY) continue;
    if (t.refresh_token && env.LINKEDIN_CLIENT_ID && env.LINKEDIN_CLIENT_SECRET && (!t.refresh_expires_at || t.refresh_expires_at > now)) {
      try {
        const rec = await refreshLinkedin({ refreshToken: t.refresh_token, clientId: env.LINKEDIN_CLIENT_ID, clientSecret: env.LINKEDIN_CLIENT_SECRET, fetchImpl });
        db.tokens.set(t.account_id, rec);
        out.push({ account: t.account_id, refreshed: true });
        log(`LinkedIn token for ${t.account_id} refreshed`);
        continue;
      } catch (e) { log(`LinkedIn refresh failed for ${t.account_id}: ${e.message}`); }
    }
    out.push({ account: t.account_id, refreshed: false, expiresAt: t.expires_at, expired: t.expires_at <= now });
  }
  return out;
}

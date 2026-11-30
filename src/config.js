// Configuration: .env (cwd, then project folder) + optional postpilot.config.json. Env-only mode works too.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLATFORMS, platformName, getPlatform } from './platforms/index.js';
import { interpolateEnv, isValidTimeZone, truthy, parseDuration } from './util.js';

export const PROJECT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function loadDotEnv() {
  if (truthy(process.env.POSTPILOT_SKIP_DOTENV)) return;
  for (const dir of [process.cwd(), PROJECT_DIR]) {
    const f = path.join(dir, '.env');
    if (fs.existsSync(f)) {
      try { process.loadEnvFile(f); } catch { /* malformed line: ignore, env vars still win */ }
    }
  }
}

export const DEFAULTS = {
  timezone: 'UTC',
  requireApproval: false,
  maxLateMinutes: 360, // a post due while the scheduler was off is still sent up to 6 h late, then skipped
  maxAttempts: 5,
  leaseMinutes: 10,
  concurrency: 4,
  timeoutMs: 20_000,
  utm: { enabled: true, source: '{platform}', medium: 'social', campaign: '{campaign}', domains: [] },
  hashtags: {}, // { x: 2 } overrides per platform
  slots: ['Mon-Fri 09:00', 'Mon-Fri 13:00', 'Mon-Fri 17:30'],
  cron: '* * * * *',
  brand: { voice: '', avoid: [] },
  aiAdapt: false,
};

/** Load config file (optional), merge env, build the accounts list. */
export function loadConfig({ file, env = process.env } = {}) {
  const cfgFile = file || env.POSTPILOT_CONFIG || (fs.existsSync('postpilot.config.json') ? 'postpilot.config.json' : '');
  let raw = {};
  if (cfgFile) {
    if (!fs.existsSync(cfgFile)) throw new Error(`Config file not found: ${cfgFile}`);
    try { raw = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch (e) { throw new Error(`${cfgFile}: invalid JSON (${e.message})`); }
    raw = interpolateEnv(raw, env);
  }
  const cfg = {
    ...DEFAULTS,
    ...raw,
    utm: { ...DEFAULTS.utm, ...(raw.utm || {}) },
    brand: { ...DEFAULTS.brand, ...(raw.brand || {}) },
    file: cfgFile ? path.resolve(cfgFile) : null,
    baseDir: cfgFile ? path.dirname(path.resolve(cfgFile)) : process.cwd(),
  };
  if (env.POSTPILOT_TIMEZONE || env.TZ_NAME) cfg.timezone = env.POSTPILOT_TIMEZONE || env.TZ_NAME;
  if (env.REQUIRE_APPROVAL) cfg.requireApproval = truthy(env.REQUIRE_APPROVAL);
  if (env.MAX_LATE_MINUTES) cfg.maxLateMinutes = Number(env.MAX_LATE_MINUTES);
  if (env.MAX_ATTEMPTS) cfg.maxAttempts = Number(env.MAX_ATTEMPTS);
  if (env.UTM_DOMAINS) cfg.utm.domains = env.UTM_DOMAINS.split(',').map((s) => s.trim()).filter(Boolean);
  if (env.UTM_ENABLED) cfg.utm.enabled = truthy(env.UTM_ENABLED);
  if (env.PUBLISH_CRON) cfg.cron = env.PUBLISH_CRON;
  if (env.POST_SLOTS) cfg.slots = env.POST_SLOTS.split(',').map((s) => s.trim()).filter(Boolean);
  if (env.AI_ADAPT) cfg.aiAdapt = truthy(env.AI_ADAPT);
  if (env.BRAND_VOICE) cfg.brand.voice = env.BRAND_VOICE;
  if (!isValidTimeZone(cfg.timezone)) throw new Error(`Unknown time zone "${cfg.timezone}" (use an IANA name like Europe/London)`);

  cfg.accounts = buildAccounts(raw.accounts || [], env);
  cfg.alerts = {
    webhookUrl: raw.alerts?.webhookUrl ?? env.ALERT_WEBHOOK_URL ?? '',
    telegramBotToken: raw.alerts?.telegramBotToken ?? env.ALERT_TELEGRAM_BOT_TOKEN ?? '',
    telegramChatId: raw.alerts?.telegramChatId ?? env.ALERT_TELEGRAM_CHAT_ID ?? '',
    onPublish: raw.alerts?.onPublish ?? truthy(env.NOTIFY_ON_PUBLISH),
  };
  cfg.server = {
    port: Number(env.PORT || raw.server?.port || 8080),
    apiToken: env.API_TOKEN || raw.server?.apiToken || '',
  };
  return cfg;
}

export function buildAccounts(list, env = {}) {
  const accounts = [];
  const seen = new Set();
  for (const a of list) {
    if (!a?.platform) throw new Error(`Account ${JSON.stringify(a?.id || a)} has no "platform"`);
    const platform = platformName(a.platform);
    getPlatform(platform);
    const id = String(a.id || platform);
    if (seen.has(id)) throw new Error(`Duplicate account id "${id}"`);
    seen.add(id);
    accounts.push(normaliseAccount({ ...a, id, platform }));
  }
  // Env shortcuts add one account per platform unless the config already defines that platform.
  for (const p of Object.values(PLATFORMS)) {
    if (accounts.some((a) => a.platform === p.name)) continue;
    const a = p.fromEnv?.(env);
    if (a && !seen.has(a.id)) { accounts.push(normaliseAccount(a)); seen.add(a.id); }
  }
  return accounts;
}

function normaliseAccount(a) {
  const p = getPlatform(a.platform);
  return {
    ...a,
    label: a.label || a.id,
    enabled: a.enabled !== false,
    dailyCap: a.dailyCap != null ? Number(a.dailyCap) : (p.defaultDailyCap ?? null),
    minGapMs: a.minGap ? parseDuration(a.minGap) : 0,
    maxLength: a.maxLength ? Number(a.maxLength) : undefined,
  };
}

/**
 * Resolve the "platforms" field of a post into account ids.
 * Accepts account ids, platform names (all accounts of that platform) and "all".
 */
export function resolveTargets(spec, accounts) {
  const tokens = (Array.isArray(spec) ? spec : String(spec || '').split(/[,;|\s]+/)).map((s) => String(s).trim()).filter(Boolean);
  if (!tokens.length) throw new Error('No platforms given (use e.g. "linkedin,x" or "all")');
  const out = new Set();
  for (const t of tokens) {
    if (t.toLowerCase() === 'all') { accounts.filter((a) => a.enabled).forEach((a) => out.add(a.id)); continue; }
    const byId = accounts.find((a) => a.id === t);
    if (byId) { out.add(byId.id); continue; }
    const name = platformName(t);
    const byPlatform = accounts.filter((a) => a.platform === name && a.enabled);
    if (!byPlatform.length) {
      if (PLATFORMS[name]) throw new Error(`No ${PLATFORMS[name].label} account is configured (see .env.example)`);
      throw new Error(`Unknown platform or account "${t}"`);
    }
    byPlatform.forEach((a) => out.add(a.id));
  }
  return [...out];
}

export function exampleConfig() {
  return fs.readFileSync(path.join(PROJECT_DIR, 'postpilot.config.example.json'), 'utf8');
}

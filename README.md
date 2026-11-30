# postpilot: Social Media Auto-Publisher & Scheduler

Plan a month of marketing posts in one spreadsheet. **postpilot** publishes each post at the right time on **LinkedIn, X (Twitter), Bluesky, Mastodon, Telegram and Facebook Pages**. It can also hand posts to Zapier, Make or n8n for Instagram, TikTok, Threads and Pinterest. Each platform gets text in its own format: threads where text is too long, link cards, UTM-tagged links, hashtag limits and LinkedIn-safe escaping. AI can rewrite each post for each platform. Failures are retried safely, and the owner is alerted when a person needs to act.

**Stack:** JavaScript (Node 24 ESM). It's a CLI plus a node-cron daemon with plain `fetch` for every API, so it needs one runtime and one dependency (`node-cron`), and storage uses the built-in `node:sqlite`.

```
calendar.csv / CLI / HTTP API (Zapier, Sheets, n8n)
        │  validated at import: platform, length, images, time zone, duplicates
        ▼
   SQLite queue ── one delivery per post × account × repeat
        │  node-cron every minute: atomic lease, per-account caps and spacing
        ▼
  render per platform ── variant/AI text → UTM → link card or inline → hashtags → thread/truncate
        ▼
 LinkedIn · X · Bluesky · Mastodon · Telegram · Facebook · Webhook
        │  503 → backoff · 429 → wait for reset · timeout → duplicate-safe retry · auth → alert
        ▼
  HTML calendar for the client · Slack/Discord/Telegram alerts · /health
```

## Quick start

```bash
npm install
node bin/postpilot.js demo          # offline: fake APIs for all 7 platforms, a launch week, injected failures
npm test                            # 45 tests, no network or keys

# real use, in a client folder
node bin/postpilot.js init          # postpilot.config.json, .env, calendar.csv, media/
# fill .env (see the comments), then:
node bin/postpilot.js accounts --verify
node bin/postpilot.js import calendar.csv --dry-run
node bin/postpilot.js import calendar.csv
node bin/postpilot.js start         # scheduler + http://localhost:8080/calendar
```

`npm link` puts `postpilot` on your PATH.

## Commands

| Command | What it does |
|---|---|
| `add -t "..." -p linkedin,x --at "tomorrow 09:30"` | Schedule one post. Without `--at` it takes the next free queue slot. Options: `--media img.png --alt "..."`, `--link`, `--hashtags a,b`, `--campaign`, `--repeat 7d --times 4`, `--draft`, `--no-thread`, `--adapt` |
| `import calendar.csv\|.json [--dry-run] [--adapt] [--draft]` | Bulk import. Each row is checked on its own, and re-importing the same row is skipped |
| `preview <id>` / `preview -t "..." -p x,bluesky` | Shows exactly what each platform will receive (parts, character counts, warnings) |
| `adapt <id> [--save]` | AI writes a native version for each platform. Wrong numbers, invented URLs or text over the limit are rejected, and the next model is tried |
| `edit <id> --platform x -t "..."` | Hand-write one platform's version |
| `approve <id\|all>` `cancel` `delete` `reschedule --at` `retry` | Approval workflow and fixes |
| `run [--dry-run]` | One pass over everything due, for cron or Windows Task Scheduler |
| `publish <id>` | Post now |
| `start [--cron] [--port] [--no-server]` | Daemon: node-cron + HTTP API + daily LinkedIn token check |
| `list` `show <id>` `status` `history` | Queue, deliveries, live links, errors, attempt log |
| `report --out calendar.html` | Self-contained content calendar to send to the client |
| `slots` | Next free queue slots |
| `auth linkedin` | OAuth login on localhost; stores the 60-day token and author URN |
| `doctor [--ping] [--simulate-outage gemini]` | Config, accounts, tokens and the AI fallback chain |
| `notify-test` | Sends a test alert |

Times are read in the configured time zone and are DST-safe. These formats work: `2026-12-01 09:00`, `2026-12-01T09:00+04:00`, `tomorrow 08:30`, `fri 17:00`, `+2h`, `now`.

## Calendar format (CSV from Google Sheets / Excel, or JSON)

| Column | Example |
|---|---|
| `date`, `time` (or `at`) | `2026-12-07`, `09:00`. Leave both empty to use the next queue slot |
| `platforms` | `linkedin,x`, an account id such as `company-x`, or `all` |
| `text` | Master copy |
| `text_x`, `text_linkedin`, … | Optional hand-written version for one platform or account |
| `link`, `link_title` | Tagged with UTM; becomes an article card on LinkedIn and Facebook |
| `media` | `media/a.png\|Alt text; https://cdn/b.jpg` |
| `hashtags` | `marketing,seo`. Capped per platform (X 2, Bluesky 3, LinkedIn 5) |
| `campaign` | Fills `utm_campaign` and groups posts in the report |
| `repeat`, `times` | `7d`, `4`: evergreen posts on the same local time each week |
| `status` | `draft` keeps the post until someone approves it |
| `thread` | `false` truncates instead of threading |

## Platform notes

| Platform | Auth | What postpilot handles |
|---|---|---|
| LinkedIn | `w_member_social` (person) or `w_organization_social` (company page). Paste a token, or run `auth linkedin` | Versioned `/rest/posts` (`LINKEDIN_VERSION`), image upload, multi-image, article card, "little text" escaping (otherwise posts get cut at `(`), hashtag templates, 60-day token expiry alert, refresh when LinkedIn issued a refresh token |
| X | OAuth 1.0a (4 keys, app set to *Read and write*) or OAuth 2.0 user token | Weighted length (URL = 23, emoji/CJK = 2), numbered threads that resume after a failure, `/2/media/upload` with alt text, free-tier cap of 17 posts per 24 h (`dailyCap`), `x-rate-limit-reset` and 24 h user reset |
| Bluesky | Handle + app password | 300 graphemes, facets with UTF-8 byte offsets (links, #tags, @mentions resolved to DIDs), images up to 1 MB checked at import, threads |
| Mastodon | Any instance, token with `write:statuses write:media` | 500 characters (URL = 23), `Idempotency-Key` so a retry can never double post, threads, alt text |
| Telegram | Bot token, bot is channel admin | Photo, album, or caption over 1024 characters split into photo + messages |
| Facebook Page | Page token with `pages_manage_posts` | Link posts, single and multi-photo posts |
| Webhook | URL + secret | Signed JSON (`x-postpilot-signature: sha256=HMAC(secret, ts.body)`) for Zapier, Make or n8n, to reach Instagram, TikTok, Threads or Pinterest |

## Reliability (why posts don't go out twice or get lost)

- **Atomic leases:** due deliveries are claimed with one `UPDATE … RETURNING`, so two schedulers sharing a database can't take the same delivery.
- **Errors are classified:** a 503 or network error retries with backoff (1, 5, 15, 30 min). A 429 waits for the platform's reset and doesn't use up an attempt. Auth errors, invalid content and duplicates stop and alert.
- **Ambiguous timeouts:** sometimes the request reached the platform but the answer timed out. On X and LinkedIn the retry relies on the platform's duplicate check, and a "duplicate" answer confirms the post is live. On Mastodon the `Idempotency-Key` makes the retry safe. On platforms with neither, the delivery is marked `unknown` and someone is alerted instead of the post being reposted.
- **Crash recovery:** if a lease expires mid-publish, the same rules apply.
- **Threads resume:** posted part IDs are saved after every part, so a failure in part 3 never reposts parts 1–2.
- **Late posts:** a post that is more than `maxLateMinutes` late (default 6 h, e.g. because the server was off) is skipped and reported. A stale "Happy Monday" is never sent on Wednesday.
- **Caps and spacing:** each account can have `dailyCap` (rolling 24 h) and `minGap`. Deferred posts go out at the next allowed time.
- **Alerts:** Slack, Discord or Teams webhook and/or Telegram. One summary per run, and token alerts are throttled.

## AI rewrites (optional)

`adapt`, `--adapt` or `AI_ADAPT=true` send the master post through the shared **multi-model fallback router** (`src/ai/`). The chain is Gemini versions → Gemma → Groq → NVIDIA → OpenRouter free → Ollama, with timeouts, cooldowns and hedging. Each answer must:
- fit every platform's limit,
- keep the source URLs unchanged,
- use no number that isn't in the original (no invented "95%").

If no model passes, the rule engine still publishes valid posts (threads or truncation), so publishing never depends on AI. `BRAND_VOICE` and `brand.avoid` set the tone.

## Configuration

- **`.env` only:** one account per platform from the variables in `.env.example`.
- **`postpilot.config.json`:** many accounts, e.g. several clients or brands, using `${ENV_VAR}` interpolation, plus `slots`, `utm`, `hashtags`, `brand`, `requireApproval`, `maxLateMinutes`, `dailyCap`/`minGap` per account and `alerts`.
- **One folder (config + db) per client** keeps agencies separated. Point `--config` / `--db` or `POSTPILOT_CONFIG` / `POSTPILOT_DB` at it.

## HTTP API (`start`)

| Route | |
|---|---|
| `GET /health` | 503 if the scheduler hasn't run for 15 min |
| `GET /calendar` | Live HTML calendar (`?token=` or Bearer) |
| `GET /api/posts` | Posts and deliveries |
| `POST /api/posts` | One post, an array, or `{ posts: [...] }`, with the same fields as the CSV. Use it from Google Sheets Apps Script, Zapier, Make, n8n, Airtable or Notion automations |
| `POST /api/run` | Run now |

Set `API_TOKEN` before exposing the port.

## Deploy

```bash
docker compose up -d --build     # node:24-alpine, ./data volume, healthcheck
```

Alternatively, run `node bin/postpilot.js run` every minute from cron or Windows Task Scheduler. Each run is short and safe to overlap.

## Project layout

```
bin/postpilot.js       CLI entry
src/cli.js             commands
src/posts.js           input → validated post + deliveries, queue slots, CSV/JSON import
src/render.js          per-platform rendering
src/content.js         X weighted length, graphemes, threads, UTM, hashtags, LinkedIn escaping, Bluesky facets
src/publisher.js       scheduler tick: leases, retries, caps, late policy, alerts
src/platforms/*.js     linkedin, x, bluesky, mastodon, telegram, facebook, webhook
src/db.js              SQLite (node:sqlite)
src/adapt.js           AI rewrites (validated) over src/ai (multi-model fallback)
src/auth.js            LinkedIn OAuth + refresh
src/server.js          HTTP API · src/report.js HTML calendar · src/notify.js alerts
src/fakeapi.js         fake APIs for all platforms (demo + tests)
```

## License

MIT

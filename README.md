# MAFIA CLAUDE

**Your Advanced AI Assistant.** One chat, one central AI brain, automatic execution.

MAFIA CLAUDE is a standalone conversational assistant. You explain what you want in plain words; the backend
brain classifies the task, picks an available model, decides which tools to use, runs them (with your approval
for sensitive actions), checks the results and answers in the same chat. It is a completely separate product with its
own codebase, database, auth and deployment.

## Status (honest)

| Area | Status | Notes |
|---|---|---|
| Auth (register, login, sessions, password change) | Working | scrypt hashes, httpOnly session cookies, CSRF header, rate limits. Tested. |
| Chat: streaming, history, rename, delete, search, stop, regenerate, edit & resend | Working | Tested end to end. |
| Claude-style chat extras: live HTML/SVG preview panel (sandboxed, like artifacts) with Copy/Download, Preview for created .html/.svg files, paste or drag images/files into the box, scroll-to-latest button, Export chat as Markdown, free Read aloud (browser voice) | Working | Chrome check at 390×844 and 1440×900; preview frame cannot read the app's cookies or API (tested). |
| Free AI pool: several keys (paste many at once), automatic switch on limits across all providers and models, last-try of resting ones, "answered by" note, honest "all limited, back in N min" message, pool status in Settings | Working (mock-tested) | Integration test with two rate-limited providers + one working. Each company's own free limits still apply. |
| Budget mode (default ₹159/month): free first, then cheap strong models via a pay-per-use key (OpenRouter live prices), premium (Claude/GPT-5/Gemini Pro) for coding/analysis only, pause premium at 80%, stop paid at 100%, per-reply and monthly estimated cost | Working (mock-tested) | Cost is an estimate (tokens × list price); the provider dashboard is the real bill. Media generation cost not counted. |
| Reliable replies: keep running if the phone loses network or the app closes, auto re-attach, Retry on every failure, empty-reply retry, no stuck "typing" after a restart | Working | Integration tests + Chrome check with a dropped connection and a closed/reopened page. |
| Provider adapters: Anthropic, OpenAI, Gemini, Groq, OpenAI-compatible, Ollama | Partially working | Wire formats of Anthropic, OpenAI-style and Gemini tested against a local **test-only mock**. No real API key was available, so no real provider has been called yet. Groq and Ollama use the OpenAI-style adapter (Ollama model listing uses `/api/tags`). |
| Routing: task-based model choice, priorities, free-models-first, same-provider model fallback, rate-limit cooldown, usage tracking | Working (mock-tested) | Only providers whose connection test passed are used. "Free models first" (on by default, switch in Settings → AI Providers) tries Ollama, Gemini, Groq and `:free` OpenRouter-style models before paid ones. A real free Gemini key was used live on Render (it showed the Pro-quota bug fixed in PR 2). |
| Tool registry + tool-calling loop (multi-step) | Working | Built-ins: browse page, call API, run JavaScript (sandbox), list/read/search files, create file, save memory. |
| Web search | Not connected | Needs a Tavily or Brave key, or a SearXNG URL, in Settings → Web search. Code path not tested against the real services. |
| Text-to-speech, speech-to-text (mic) | Working (mock-tested) | Gemini (free tier has TTS and transcription) or OpenAI. The mic records, converts to 16 kHz WAV in the browser and transcribes on the server; checked in Chrome with a fake microphone. Not yet called with a real key. |
| Image generation | Partially working | OpenAI `gpt-image-1`, or Gemini image models (**need billing on the Gemini key**; free keys have no image quota). Mock-tested only. |
| Video generation | Partially working | Google Veo through the Gemini key (**paid only, no free tier**). Asks for approval before every video. Mock-tested only (start → poll → download). |
| Music / sound effects | Not connected | Not integrated (Google Lyria is paid-only). |
| MCP connectors (remote HTTP: Streamable HTTP, SSE fallback) | Working | Tested with a real MCP server (official SDK): auth, discovery, auto-routing, approval for write tools, disconnect. stdio servers are intentionally not supported (security). |
| MCP catalog (Settings > Connectors) | Working | Search the official public MCP Registry (registry.modelcontextprotocol.io, free, no key), filter by "no key needed", one-tap add with a key form, automatic connection test, and a live count of tools that actually work. Servers that need a sign-in switch to "Needs sign-in" with a Connect button. |
| MCP OAuth sign-in (Settings > Connectors > Connect) | Working (tested against a local OAuth MCP server; real vendor sign-ins not tested from the dev sandbox) | OAuth 2.1 + PKCE via the official MCP SDK: protected-resource discovery, dynamic client registration, or your own Client ID/Secret for services without it (Google, Asana, Box). Tokens are stored encrypted per user and refreshed automatically. Redirect: `<your server>/api/mcp/oauth/callback`. On Android the sign-in opens in the browser; the app finishes it when you come back. |
| Popular connectors | Working | Claude-directory services with an official public server (verified in the MCP Registry or vendor docs), each labelled Free / Free tier / Paid service, plus a list of ones with no public server. |
| Specialist agents (research, web research, coding, debugging, analysis, documents, planning) | Working (mock-tested) | Run their own tool loop under the brain; only get tools that need no approval. |
| Projects, files (upload, PDF/DOCX/text parsing, search, download), memory | Working | Per-user isolation tested. |
| Security: encrypted secrets, SSRF guard, sandbox, audit log, untrusted-content wrapping | Working | Tested. See "Security notes" for limits. |
| UI (desktop, tablet, phone) | Working | Checked in Chrome at 1440×900, 820×1180 and 390×844. |
| Docker image | Not tested | Dockerfile + compose provided; the build could not be run in the build environment (registry rate limit). |

The mock provider (`server/test/mock-llm.ts`, `scripts/mock-llm-server.mts`) is scripted and exists **only for automated
tests and local UI checks**. It is never used by the app unless you add it yourself as an OpenAI-compatible endpoint.

## Quick start (development)

Requirements: Node.js 22+, PostgreSQL 14+.

```bash
npm install
createdb mafia_claude                      # or use any PostgreSQL database
cp .env.example server/.env               # then edit DATABASE_URL (MASTER_KEY optional in dev)
npm run dev                                # API on :8787, web on http://localhost:5173
```

Open http://localhost:5173, create an account, then **Settings → AI Providers → Add & test connection**.
Until a provider passes its test, the assistant tells you nothing is connected instead of replying.

### Tests

```bash
createdb mafia_claude_test
npm test            # 34 integration tests: auth, isolation, streaming, routing/fallback, tools, agents, MCP, files, security
```

`TEST_DATABASE_URL` overrides the test database (default `postgres://mafia:mafia_dev@localhost:5432/mafia_claude_test`).

## Deploy

### Docker Compose (single server)

```bash
cp .env.example .env
# set POSTGRES_PASSWORD and MASTER_KEY in .env:
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
docker compose up -d --build
```

App on port 8787. Put it behind HTTPS (Caddy, Nginx, Cloudflare Tunnel…) and set `TRUST_PROXY=1`.

### Any Node host (Render, Railway, Fly.io, a VPS…)

1. Create a PostgreSQL database and set `DATABASE_URL`.
2. Set `NODE_ENV=production`, `MASTER_KEY`, `STORAGE_DIR` (persistent disk), `TRUST_PROXY=1` behind a proxy.
3. Build: `npm ci && npm run build`
4. Start: `npm start` (serves the API and the built web app on `PORT`). Migrations run automatically at startup.

To host the frontend separately (CDN/static host), deploy `web/dist` and proxy `/api` to the server on the same origin
(cookies are same-site and cross-origin requests are refused by design).

## Deploy on Render (easiest, works from a phone)

`render.yaml` creates the web service and a PostgreSQL database, generates `MASTER_KEY`, and sets `COOKIE_SECURE=1` and `TRUST_PROXY=1`.

1. Put this code in a GitHub repository.
2. On Render: **New > Blueprint**, connect GitHub, pick the repository, press **Apply**.
3. Wait for the deploy to go green, then copy the `https://mafia-claude-xxxx.onrender.com` address.
4. Open that address (or put it in the Android app), register, and add your AI key in Settings > AI Providers.

Free plan limits: the service sleeps when idle (first load takes ~1 minute), uploaded files are not kept across restarts (no disk on free), and free databases expire after a while; check Render's pricing page and upgrade for real use.

## Android app

`android/` is a small native Android app (package `app.mafiaclaude`, min Android 6.0) that opens **your own MAFIA CLAUDE server** in a WebView. It does not contain the AI or the server; the server must be running somewhere the phone can reach.

- First launch asks for the server address and checks `/api/health` before saving it.
- Supports login cookies, file upload, microphone (voice input), downloads, and opens outside links in the browser.
- Back button at the start screen offers "Change server".
- Server over plain `http://` (for example a PC on the same Wi-Fi, `http://192.168.1.20:8787`) works, but then set `COOKIE_SECURE=0` on the server. For anything on the internet use `https://`.

Build: `./scripts/build-apk.sh` (needs JDK + `aapt apksigner zipalign dalvik-exchange android-sdk-platform-23`; on Ubuntu `apt install` those). Set `KEYSTORE` and `KEYSTORE_PASS` to sign with your release key; keep that key safe, because updates must be signed with the same key.

## Environment variables

All server settings live in `.env` (see `.env.example`):

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `DATABASE_URL` | yes (prod) | local dev DB | PostgreSQL connection string |
| `MASTER_KEY` | yes (prod) | dev-only derived key | 32 bytes base64; AES-256-GCM key for provider keys, search keys and connector tokens |
| `NODE_ENV` | no | – | `production` enables secure cookies and requires `MASTER_KEY` |
| `PORT` | no | 8787 | HTTP port |
| `STORAGE_DIR` | no | `./storage` | Uploaded and generated files |
| `WEB_DIST` | no | – | Path to `web/dist` to serve the UI from the API server |
| `TRUST_PROXY` | no | 0 | `1` behind a reverse proxy |
| `COOKIE_SECURE` | no | 1 in prod | `0` only for plain-HTTP on a trusted LAN |
| `SESSION_DAYS` | no | 30 | Session lifetime |
| `MAX_UPLOAD_MB` | no | 25 | Per-file upload limit |
| `ALLOW_REGISTRATION` | no | 1 | `0` closes sign-up |
| `MAX_OUTPUT_TOKENS` | no | 8192 | Max tokens per model step |
| `MAX_AGENT_STEPS` | no | 12 | Max plan/act steps per message |
| `PUBLIC_URL` | no | Render: `RENDER_EXTERNAL_URL`; else request host | Public https address of the server, used for the connector sign-in redirect |
| `MCP_REGISTRY_URL` | no | https://registry.modelcontextprotocol.io | MCP Registry used by the connector catalog |
| `SEND_LIMIT_PER_MIN` | no | 30 | Chat messages per user per minute |
| `ALLOW_PRIVATE_FETCH` | no | 0 | `1` lets tools/MCP reach private network addresses (dev only) |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` / `RAZORPAY_WEBHOOK_SECRET` | no | – | Turn on the ₹159/month UPI subscription (see Subscription). `rzp_test_` key = test mode, `rzp_live_` = live |
| `RAZORPAY_PLAN_ID` | no | auto-created | Use an existing Razorpay plan |
| `SUBSCRIPTION_PRICE_INR` | no | 159 | Monthly price for new plans |
| `GOOGLE_PLAY_PACKAGE` / `GOOGLE_PLAY_PRODUCT_ID` / `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` / `GOOGLE_PLAY_RTDN_TOKEN` | no | – | Google Play subscription verification (Play builds only) |

AI provider keys, search keys and MCP tokens are **not** env vars: each user adds them in Settings and they are stored
encrypted per user. Each provider bills its own usage to that key; MAFIA CLAUDE does not bypass any limit or billing.

## Subscription (₹159/month, UPI AutoPay or Google Play)

Settings → **Subscription** lets any signed-in user subscribe for ₹159/month. Everything is off until you set the
env vars below, so nothing changes on a server without them. The subscription is the app's own billing: it does not
pay OpenRouter or any AI provider (those keys are billed by the provider). Budget mode shows an active subscription as
the source of the monthly budget.

**UPI AutoPay (web app and the sideloaded APK) via Razorpay Subscriptions.** The user approves a monthly UPI mandate
on Razorpay's own page; this server never sees or stores UPI/card details, only the `sub_…` id and its status.

1. Create a Razorpay account (razorpay.com). Test mode works right away; live mode needs KYC and activation, and
   Subscriptions/UPI AutoPay must be enabled on the account.
2. Dashboard → Account & Settings → API Keys: generate keys (test keys start `rzp_test_`, live `rzp_live_`).
3. On Render → your service → Environment, add `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` (never commit them).
4. Dashboard → Webhooks → Add: URL `https://<your-app>.onrender.com/api/billing/webhooks/razorpay`, choose a secret,
   tick all `subscription.*` events. Put the same secret in `RAZORPAY_WEBHOOK_SECRET`.
5. Optional: `RAZORPAY_PLAN_ID` to use your own plan; otherwise a ₹159 monthly plan is created on first use.
6. Going live = replace the test keys and webhook secret with live ones (and add the webhook again in live mode). No code change.

Statuses: created (checkout opened) → pending (mandate approved) → active → past_due (renewal failed, retrying) →
cancelled / expired. Cancel stops renewal at the end of the paid month. Webhooks are checked with HMAC-SHA256
(`X-Razorpay-Signature`) over the raw body, de-duplicated by `x-razorpay-event-id`, and older events never overwrite newer ones.

**Google Play Billing (only for an app published on Google Play).** Google Play's policy requires Play Billing for
digital subscriptions sold inside an app downloaded from Play; the web app and sideloaded APK keep using UPI. The server
side is ready; the current Android shell does not include the Play Billing Library yet (it has to be built with
Android Studio/Gradle and published to Play first). The contract for the shell: expose
`window.MafiaBilling.buy(productId, accountId)` (pass `accountId` as `obfuscatedAccountId`), and after a purchase call
`window.mafiaPlayPurchase(purchaseToken)`; the server verifies the token (`purchases.subscriptionsv2.get`) and acknowledges it.

1. Play Console developer account, the app published (at least to internal testing), and a subscription product
   (e.g. `mafia_monthly`, ₹159 monthly base plan).
2. Google Cloud: enable the Google Play Android Developer API, create a service account + JSON key, and invite it in
   Play Console → Users and permissions with "View financial data" and "Manage orders and subscriptions".
3. Env vars: `GOOGLE_PLAY_PACKAGE` (`app.mafiaclaude`), `GOOGLE_PLAY_PRODUCT_ID`, `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`
   (the JSON, raw or base64), `GOOGLE_PLAY_RTDN_TOKEN` (a long random string).
4. Real-time developer notifications: create a Pub/Sub topic, set it in Play Console → Monetization setup, and add a push
   subscription to `https://<your-app>.onrender.com/api/billing/webhooks/google-play?token=<GOOGLE_PLAY_RTDN_TOKEN>`.
   Every notification is re-checked with the Play Developer API, so a forged one cannot unlock anything.

## Connect an AI in one step

Settings → AI Providers → **Start in 1 minute**:

- **Paste any API key.** The app detects the service from the key (`AIza…` Gemini, `gsk_…` Groq, `sk-or-…` OpenRouter, `sk-ant-…` Anthropic, `sk-…` OpenAI), picks a model the key can use and tests it. Buttons link to the free Gemini, Groq and OpenRouter key pages.
- **Continue with ChatGPT.** Uses OpenAI's official *Sign in with ChatGPT* preview for open-source apps (needs ChatGPT Plus or Pro for plan usage). The redirect has to go to `127.0.0.1`, so after signing in the browser shows "can't reach this page": copy that address and paste it into the app. Plain chat only (the preview does not take this app's tools); tools use your other providers. Docs: https://developers.openai.com/siwc
- **Claude account login is not possible.** Anthropic does not allow third-party apps to use Claude.ai subscriptions (Feb 2026). Use an Anthropic API key.

A saved key never needs a manual Test: chat tests untested providers automatically, and re-checks failed ones after 5 minutes.

## Free API keys (Gemini, Groq…)

Free keys have small per-model limits (Gemini free keys often have **no** quota for Pro models). MAFIA CLAUDE picks Flash-type models by default, and when a model answers "quota exceeded" (HTTP 429) it tries up to two other models of the same key, remembers which model is out of quota, and only then moves to your next provider. **Test** in Settings checks the model chat will really use.

## Free tools (no payment)

Settings → **Free tools** lists every capability with an honest label: **Free** (nothing needed), **Free with free key** (free sign-up, no card) or **Not possible free**.

- **Web search**: DuckDuckGo with Wikipedia as backup, on by default, no key. Best effort (DuckDuckGo can rate-limit busy servers).
- **Make a video from chat** (`make_video`): the AI writes a storyboard and the server renders an MP4 with a title card, captions (Hindi + English font), fades, synthesized background music, 9:16 / 16:9 / 1:1. AI pictures need a free Pollinations key (enter.pollinations.ai); voiceover needs a free Gemini key. Follow-up messages ("caption bada karo", "music hatao") re-render with the same pictures.
- **Edit videos** (`edit_video`): trim, join, speed, resize to 9:16/16:9/1:1, mute, add music, extract MP3, GIF, image slideshow. Uses FFmpeg from the `ffmpeg-static` package (override with `FFMPEG_PATH`).
- **Images**: Pollinations with a free key, tried before any paid provider.
- **Read aloud**: speaker button on every reply (browser/phone voice, offline).
- **Not possible free**: photo-real AI video (Veo, Sora…), voice cloning, real phone calls/SMS, social media analytics.

Optional env overrides for self-hosting/tests: `FREE_DDG_URL`, `FREE_WIKI_URL`, `POLLINATIONS_URL`.

## Architecture

```
web/      React + TypeScript (Vite). Sidebar, welcome, chat, projects, settings. No tool pages.
server/   Node.js + TypeScript (Express 5), PostgreSQL.
  src/auth/        sessions, CSRF guard
  src/providers/   adapters (anthropic, openai-style, gemini), catalog, router (classify → pick → fallback), usage & rate limits
  src/brain/       orchestrator (the central loop), agents, tool execution with timeouts
  src/tools/       tool registry + built-in tools (each: id, name, description, schema, auth, permission, handler, validation)
  src/mcp/         MCP client manager (Streamable HTTP + SSE), discovery, permissions
  src/routes/      REST + SSE endpoints
  src/db/schema.sql
```

**Brain loop (per message):** load history, project instructions and relevant approved memory → classify the task
(general / coding / research / analysis / vision) → resolve tools that are genuinely available (built-ins, MCP tools,
`delegate_task`) → stream from the best working provider (falls back to the next one if it fails before output) →
run tool calls (auto tools in parallel; approval-required tools pause the chat and show Approve/Decline) → feed results
back → repeat until the model answers or `MAX_AGENT_STEPS` is reached.

**Model routing:** providers are tried in priority order. For each, the model is the user's pinned model for that
task, else the default model, else a preference list (e.g. Claude Opus for coding, Haiku for quick tasks). 429 responses
put a provider on cooldown (from `retry-after`); 401/403 mark it Failed. Rate-limit headers and token usage are stored.

## Security notes

- Passwords: scrypt (N=32768). Sessions: random 256-bit tokens, stored hashed, httpOnly + SameSite=Lax cookies.
- CSRF: every non-GET API call needs the `x-mafia-csrf: 1` header; no CORS is granted.
- Secrets: AES-256-GCM with `MASTER_KEY`; the API only ever returns masked values.
- Isolation: every query is scoped by the signed-in user; cross-user access is tested.
- Prompt injection: web pages, files and connector output are wrapped in `<untrusted_content>` and the system prompt
  forbids following instructions inside them. Memory is saved only with user approval.
- Approval: saving memory, non-GET API calls and non-read-only MCP tools (in "Smart" mode) require Approve.
- SSRF: browse/API/MCP calls to private, loopback and link-local addresses are blocked (each redirect is checked).
- Code sandbox: separate Node process with the permission model (no file writes, no child processes, no workers,
  reads limited to the script), empty env, 128 MB heap, 15 s timeout. **Limit:** Node 22's permission model does not
  block outbound network from sandboxed code. For hostile multi-tenant use, run the sandbox in a container/VM, or set
  the `run_javascript` permission to "Ask me first" or "Off" in Settings → Tools.
- Generated HTML/SVG files are downloaded as attachments, never rendered on the app origin.
- Audit log: logins, provider/connector/settings changes, tool runs, approvals, memory and file changes.

## Local models (Ollama)

Install Ollama on the machine that runs the server, `ollama pull <model>`, then add **Ollama** in Settings with base
URL `http://localhost:11434/v1`. Settings shows the server's CPU/RAM with a rough guide to model sizes. Large models
need a GPU; not every model can run on every device.

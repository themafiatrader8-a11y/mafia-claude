# MAFIA CLAUDE — Ultra-style upgrade: audit and gap report

Date: 2026-12-12 · Audited: `main` at `6ba9fe1` (PRs 1–7 merged) plus open PR 8 (connectors).

## Backup

- Full git bundle and source zip of `main` @ `6ba9fe1` saved before any change
  (project files: `backups/mafia-claude-2026-12-12-pre-ultra/`). Restore: `git clone mafia-claude-main-6ba9fe1.bundle`.
- Baseline tests: 80/80 server tests pass, web and server typecheck clean.

## What already exists (keep, reuse)

| Area | Status today | Where |
|---|---|---|
| Central brain | One chat loop: plan → tools → verify, parallel auto tools, confirm cards for sensitive tools, 12-step cap, keeps running after the phone disconnects, re-attach stream | `server/src/brain/orchestrator.ts`, `runs.ts` |
| Agents | 7 specialist agents via `delegate` tool (research, web research, coding, debugging, analysis, documents, …) | `brain/agents.ts` |
| Providers | Anthropic, OpenAI, Gemini, Groq, OpenAI-compatible (OpenRouter etc.), Ollama, + Sign in with ChatGPT | `providers/` |
| Routing | Free → cheap → premium order, same-key model fallback on 429/404/5xx, per-model and per-key cooldowns from real rate-limit headers, auto-test of new keys, honest "all limited" message | `providers/router.ts` |
| ₹159 budget | Backend-enforced after the fact: cost estimate per call from tokens × price, premium paused at 80%, all paid chat models stopped at 100% | `providers/budget.ts`, `router.ts` |
| Tools | Web search (free), browse, call API, JS sandbox, files (list/read/search/create), memory, image, TTS, free video maker + editor, Veo (paid, confirm) | `tools/` |
| MCP | Official MCP Registry catalog (~63k listed), add server, real connect test, tool discovery, smart/confirm permissions, untrusted-content wrapping | `mcp/`, `routes/mcp.ts` |
| Security | Keys encrypted at rest (AES-GCM, `MASTER_KEY`), CSRF header, sessions, per-user data scoping, rate limits (300 req/min, 30 messages/min), audit log, SSRF guard, prompt-injection wrapper for web/file/connector text | `lib/`, `app.ts` |
| PR 7 (free web search, "video banao", video edit) | **Merged** — nothing to redo | |
| PR 8 (OAuth sign-in connectors, Popular list) | **Open**, merges cleanly with main, still being worked in its own thread | branch `claude/project-thread-bb8vqv` |

## Gaps against the spec

### Must fix (real problems found)

1. **Paid image/video calls bypass the ₹159 cap.** `generate_image` (OpenAI gpt-image-1, Gemini image) and `generate_video` (Veo) never record cost and never check the budget. One Veo call can cost more than the whole ₹159.
2. **`generate_image` calls paid OpenAI even after free Pollinations already made the image** (missing `!png` check) — wasted money.
3. **Budget is checked only after spending.** A paid call starts even when it would push the month over ₹159. Needs a cost estimate *before* the call and a skip when it would cross the cap.
4. **No context-window awareness.** The whole chat history is sent every time; long chats fail on small-context / low-TPM free models (Groq, Ollama, free OpenRouter) instead of trimming.

### Missing features (from the spec)

| Spec item | Gap | Plan |
|---|---|---|
| Long-running tasks, checkpoints, resume (§2A, Phase 3) | 12-step hard stop; a server restart/deploy turns the reply into an error; no task record | Task record per run with step + checkpoint, higher step cap, auto-resume after restart |
| Queue + intelligent retry (§2C) | When every AI is at its limit the reply just fails | Queue the task and retry automatically with backoff / when the first provider is back |
| Visible plan / progress (§8) | Plan is only text in the reply | `update_plan` brain tool → live checklist in chat |
| Spend ledger, estimate before expensive ops (§3) | Only a monthly total | Ledger of paid calls this month; estimates shown on paid tool confirm cards |
| Vision capability detection (§9) | Image chats can go to a text-only model | Skip models known to lack vision |
| Browse Connectors marketplace (§4, §13) | PR 8 has Popular list + sign-in; no categories/search/details page with the 8 status labels | After PR 8 merges: one Connectors page (search, categories, All/Connected/Available, details, connect/disconnect, permissions, exact labels) |
| Connector status truth (§7, §13) | Catalog entries vs tested servers are separate lists | Status computed from real state: AVAILABLE / NOT CONNECTED / AUTHENTICATION REQUIRED / CONNECTED (only after a passing test) / TEST FAILED / FREE TIER / PAID PLAN REQUIRED / UNAVAILABLE |
| Connector health checks | Test only on demand | Periodic re-test of connected servers, status flips to TEST FAILED |
| Tool-schema validation | MCP args only checked for required keys | Validate MCP tool input against its JSON schema |
| Encrypted creds, audit, injection | Done | Extend audit to budget blocks, task resumes, connector connects |

### Honest limits (will not be "fixed" because it is not possible or not allowed)

- Real Claude Ultra / Claude.ai login, its 10x usage or $200 credits: **not available** to other apps. Anthropic models only through the user's own paid API key (counts against ₹159).
- "Unlimited" usage: no. Free tiers have real limits; the app switches between them and queues when all are used.
- Services in §5 with **no public official API/MCP server** (e.g. Superhuman, RailCore, AllTrails, FactSet, vidIQ, Taskaid): shown as **UNAVAILABLE**, not faked.
- Google Drive/Gmail/Calendar, Asana, Box: official MCP servers exist but need the user's own free OAuth app (Client ID/Secret) — **AUTHENTICATION REQUIRED** until set up.
- Paid-only services (OpusClip, FactSet, Salesforce full API, Windsor.ai, ElevenLabs beyond the free tier): **PAID PLAN REQUIRED**, billed by that service, not inside ₹159.
- Background tasks on Render's free plan run only while the server is awake; a queued task resumes when the server wakes up again.

## PR plan

| PR | Phases | Content |
|---|---|---|
| **PR 9** (merged) | 1, 2, 3, 4, 8 (backend core) | Audit report, budget pre-check + paid media in budget + ledger, image double-spend fix, tasks with checkpoints/auto-resume/retry queue, `update_plan` checklist, context-window trimming, vision check, tests |
| **PR 10** | 5, 6, 7 | Browse Connectors (search, categories, All/Connected/Available/Needs attention/Not possible, details with the 3 stages, connect/disconnect, permissions, section-13 labels), 5 more verified connectors (GitHub, Airtable, Railway, Taskaid, vidIQ), 14 more honest UNAVAILABLE entries, 6-hourly health re-tests, JSON-schema validation of connector input, brain told which connectors work / can be connected |
| PR 11 | 9, 10 | Security pass (audit coverage, injection tests, upload checks), Android/desktop UI check, deploy after tests |

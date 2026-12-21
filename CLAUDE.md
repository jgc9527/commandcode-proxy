# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Repo overview

`ccp-console` is the v2 rewrite of Command Code Proxy: a reverse proxy for the Command Code API (OpenAI Chat Completions / Responses, Anthropic Messages) with a control WebUI ("CCP 控制台"). Everything ships as **one Go binary** with the built UI embedded (`go:embed`).

- `backend/` — Go 1.24, module `ccp-console`. Only third-party dependency: `modernc.org/sqlite v1.46.1` (pure Go, no CGO) for request-record persistence — it is the newest release compatible with Go 1.24 (v1.47+ needs Go 1.25); `go.sum` is committed. If `proxy.golang.org` is unreachable, fetch with `GOPROXY=https://goproxy.io,direct GOSUMDB=sum.golang.google.cn`.
- `ui/` — Ant Design Pro v6 trimmed app: Umi Max 4.7 + antd 6 + ProComponents 3 + Tailwind CSS v4 (only for the login stage).
- `scripts/` — `embed-ui.mjs` (ui/dist → bundle.json), `build-bin.mjs` (cross-compile), `install-linux.sh` (curl|bash installer).
- `test/` — Node test runner tests against a spawned Go binary + loopback mock upstream (no real API key or network needed; `persistence.test.mjs` covers the SQLite request store, limits and legacy migration).
- `README.md` — config table and `/admin/api/*` list; `README_legacy.md` — original v1 protocol notes.
- AI/agent instruction files: only this `CLAUDE.md` (no `.cursorrules` / copilot instructions).

Git repo: `origin` = `https://github.com/jgc9527/commandcode-proxy.git`, branch `master`. Pushing to GitHub can be flaky — retry.

## Commands

```bash
# Backend tests (needs a built binary first; on Windows the file must be named .exe)
go -C backend build -o bin/ccp-console.exe ./cmd/ccp-console   # Windows
go -C backend build -o bin/ccp-console ./cmd/ccp-console       # Linux/macOS
npm test                                                       # node --test test/*.test.mjs
node --test test/admin.test.mjs                                # single test file
node --test --test-name-pattern="callback" test/admin.test.mjs # single test by name
CCP_BIN=/abs/path/to/binary npm test                           # override binary used by helpers

# UI
npm --prefix ui ci
npm --prefix ui run build        # max build → ui/dist (delete ui/src/.umi-production if config changed)
npm --prefix ui run dev          # dev server
npm --prefix ui run tsc          # type check
npm --prefix ui run lint         # biome lint ./src

# Full single-binary build
npm run build:ui                 # npm --prefix ui ci && npm --prefix ui run build
npm run embed                    # ui/dist → backend/cmd/ccp-console/ui-dist (+ bundle.json)
npm run build:bin                # cross-compile → dist-bin/ccp-console-{linux-x64,linux-arm64,windows-x64.exe,darwin-arm64}
npm run build                    # build:ui + embed + build:bin

# Run from source with disk UI
CCP_ROOT=<config dir> CCP_UI_DIR=<abs ui/dist> PORT=3050 HOST=127.0.0.1 ./backend/bin/ccp-console.exe
```

`test/helpers.mjs` spawns `CCP_BIN` or `backend/bin/ccp-console[.exe]`, with `CCP_ROOT` = temp workdir, `CC_API_BASE` = mock upstream, `CC_VERSION_REFRESH_MS=0`, `CC_USE_PROVIDER_MODELS=false`. Tests must never hit the real upstream or npm registry. A hang guard exits after `CC_TEST_HANG_GUARD_MS` (default 120s).

## Backend architecture (`backend/`)

Request routing is in `cmd/ccp-console/main.go` (`route`):

- `/admin/api/*` → `admin.Handle` (`internal/admin/routes.go`) — control-plane API. Unauthenticated: `/admin/api/session` (login/logout/session), and `GET|POST /admin/api/account/callback`. Everything else requires auth (`IsAuthed`: `ccp_session` cookie or `Authorization: Bearer <adminToken>`), and mutating requests require `SameOrigin` (checks `Origin` against `Host`, also `X-Forwarded-Host`). Auth + cookie session live in `internal/admin/auth.go`.
- `/callback` (root) and `/admin/api/account/callback` → `admin.HandleAccountCallback` (`internal/admin/account.go`) — Command Code account-binding callback (state-validated, no auth, **never issues a session cookie**).
- `/` and `/ui/*` → `admin.HandleStatic` (`internal/admin/static.go`): serves embedded bundle (`admin.EmbeddedBundle`, set by `cmd/ccp-console/embed.go` under build tag `embedui`) or disk (`CCP_UI_DIR`, else `<CCP_ROOT>/web/dist`). SPA fallback to index.html.
- `/v1/chat/completions`, `/v1/messages`, `/v1/responses`, `/v1/models`, `/health` → `internal/handlers/*`, wrapped by `handlers.WrapHandler` / `Ctx` for telemetry (request ring, outcome, tokens, latency).

Proxy pipeline:

- `internal/handlers/{chat,messages,responses}.go` read/translate client requests into the Command Code wire envelope, call `upstream.ForwardToCC` (which does device fingerprint / lifecycle pre-requests via `keystore` + `fingerprint`, retry-before-first-byte, and ordered JSON marshaling), then translate upstream NDJSON back to client SSE/JSON via `internal/translate/{openai,anthropic,responses,common}.go`. `handlers/models.go` maintains the provider model catalog cache with builtin fallback.
- API keys: `httpx.GetAPIKeyOrConfig(h)` prefers `Authorization: Bearer user_…` / `x-api-key`, else falls back to `config.Get().APIKey` (the key bound from the console 「账号」 page). Never echo full keys: config snapshot masks secrets, API responses use masked keys only.
- Config: `internal/config/config.go`. `config.Get()` returns an immutable snapshot pointer; `Update(patch)` validates, atomically writes `config.json` (keeps unknown fields, `.bak`), recomputes derived fields, and replaces the snapshot (only `host`/`port` need restart). Env vars (map `envMap`, e.g. `CC_ADMIN_TOKEN`, `CC_API_BASE`, `PORT`/`HOST`) always override file values and are read-only in the UI. `SetAPIKey` writes `apiKey` to the file directly (account binding is a local action). First start auto-generates `adminToken`.
  - `config.AppVersion` (currently `"2.5.1"`) is the version reported by `/admin/api/session` and the UI footer — it is independent of git/release tags.
- `internal/telemetry` (request ring + per-second buckets + local persistence), `internal/logging` (level-filtered ring + subscribers), `internal/state` (inflight counters, retry counters) feed `/admin/api/overview` and the SSE stream `/admin/api/events` (`metrics` every 1s, `request`, `log`). `Window()` also aggregates tokens: `tokens1m/tokensIn1m/tokensOut1m/cachedTokens1m` + `sparkTokens` (60 per-second buckets, oldest→newest); `TodayTokens()` is a cumulative since-local-midnight counter (`totalBucket`, rebuilt from the ring on day rollover / first use; since records are persisted it is rebuilt from the loaded ring after a restart too, so it survives restarts within the 2000-record window). Telemetry `InputTokens` = total input including cached read + cache write (Anthropic SSE/JSON response bodies still report non-cached `input_tokens` only — issue #25); `internal/translate/anthropic.go` and `handlers/messages.go` carry the cross-round usage into `ctx`/`UsageInfo` accordingly. `OverviewPayload()` also calls `account.WarmAfter(cfg.APIKey, 60_000)` (non-blocking) so `account.usage` / `account.todayUsage` (official Command Code usage summary, from the 30s cache) appear on the overview page. Each request record also keeps the raw request body, the full response body (SSE included, each capped at `telemetry.MaxBodyCapture` = 64 KB, marked `*Truncated`) and the plaintext key (`apiKey` = credential the client sent; `upstreamKey` = the bound account key when different, e.g. for `sk-ccp-` access keys). `telemetry.Query` and `Subscribe` return `Summary(rec)` with bodies/keys stripped; only `GET /admin/api/requests/:id` (`telemetry.Get`) returns the full record. A 32 MB ring-wide body budget releases bodies oldest-first (metadata stays). Auth-denied requests record their own telemetry in `handlers/access.go` (before `WrapHandler`). Persistence (SQLite, see `internal/telemetry/store.go`): `telemetry.Init(root)` opens `<CCP_ROOT>/requests.db` with `modernc.org/sqlite` (DSN pragmas: busy_timeout(5000), auto_vacuum(FULL), journal_mode(WAL), synchronous(NORMAL), wal_autocheckpoint(64), journal_size_limit(4MB), `_txlock=immediate`; `SetMaxOpenConns(1)`), creates schema `requests` + `meta(key,value)` (stores `last_seq`) with indexes on ts/outcome/protocol. Each `RecordRequest` calls `storeInsert` (serialized by `writeMu`): insert row, enforce `requestLogMaxCount` (default 2000, 0 = unlimited) in the same tx, commit, then enforce `requestLogMaxMb` (default 64, 0 = unlimited) via `pruneBySize` — measure `page_count × page_size` OUTSIDE a transaction and delete oldest batches until under the limit (auto_vacuum FULL only shrinks pages after commit, so this must loop commit→measure). `requestLogBodyMaxKb` (default 64, 1–1024) caps request/response body capture: handlers call `telemetry.BodyCaptureLimit()` per request (`ctx.go` captureRequest/captureResponse, `access.go`). Config fields `requestLogMaxCount / requestLogMaxMb / requestLogBodyMaxKb` (env `CC_REQUEST_LOG_MAX_COUNT / _MB / _BODY_MAX_KB`) are hot-applied: the `PUT /admin/api/config` handler calls `telemetry.ApplyLimits()` (prune + reload ring) when any `requestLog*` key is applied. `Query`/`Get`/`Count` use SQL (list SELECTs only summary columns; `instr(search_text, ?)` for `q`; `before` resolves to `seq <`; error outcome = `outcome NOT IN ('ok','retry_recovered','aborted')`) and fall back to the in-memory ring (`queryMemory`/`countMemoryLocked`) when the DB is unavailable; `today` is rebuilt from SQL (`SUM` where `ts >= local midnight`) by `ensureToday`. At startup `Init` imports a legacy `requests.jsonl` (only when the DB is empty) and renames it to `requests.jsonl.migrated`, prunes, restores `seq` from `max(meta.last_seq, MAX(seq))`, loads the last `ringCapFor(maxCount)` rows into the memory ring (p50 latency + fallback) and applies the 32 MB in-memory body budget. `Flush()` runs `wal_checkpoint(TRUNCATE)` + closes on SIGINT/SIGTERM (signal handler in `main.go`) and in the update restart hook. `GET /admin/api/requests/stats` → `telemetry.Stats()` (`count, dbBytes, walBytes, maxCount, maxMb, bodyMaxKb, path, oldestTs, newestTs, available, fileExists`). `GET /admin/api/requests/:id` 404 message says the record may have been evicted by new records or the size limit. If the DB cannot be opened the binary logs `request records database unavailable, using memory only` and runs memory-only (write failures warn `request records persist failed`, rate-limited 10s). UI: settings page has a 「请求记录」 tab (three limit fields + a `data-testid="request-log-stats"` occupancy card via `api.requestStats()`); requests page footer says SQLite `requests.db`. Logs and per-second buckets are still memory-only. `telemetry.Query(QueryOpts)` filters by protocol/outcome/model/q plus `From`/`To` (inclusive ms range on `Record.TS`; 0 = unbounded), cursor `before` (id), `limit` (max 500), and returns `([]Record, total)` where `total` counts all matches regardless of limit/before. `/admin/api/requests` parses `from`/`to` with `parseTimeParam` (Unix ms, RFC3339, or `YYYY-MM-DD` local date — as `to` it means end of day; bad values / `from > to` → 400) and responds `{items, total}`.
- `internal/upstream` also handles CLI version auto-follow (npm registry), HTTP CONNECT upstream proxy, and version state.
- `internal/update` — self-update (check GitHub Release, download, SHA-256 verify, swap binary, restart). Restart modes: `restartMode()` returns `systemd` when `CCP_UPDATE_RESTART_MODE=systemd` (set in the systemd unit by `scripts/install-linux.sh`, which uses `Restart=always`) or `INVOCATION_ID` is set, else `spawn`. In systemd mode `runApply` calls `shutdownAndExit(1)`: the hook registered by `main.go` (`update.SetRestartHook(func(code int))`) flushes telemetry, shuts down the HTTP server and sends the exit code on `restartExit`; after `server.Serve` returns `main` does `os.Exit(<-restartExit)` — the non-zero code is what makes systemd restart the unit (a previous bug exited 0 because `main` returned right after Shutdown, so `Restart=on-failure` never fired and the UI showed 「服务重启超时」). In spawn mode `spawnRestarted` starts the new binary with `CCP_UPDATE_RESTART=1` (main retries `net.Listen` for up to 20s) and the old process exits 0. Frontend `useUpdater.ts` waits for the new version by polling `/admin/api/session` until its `version` equals the target version (or the service went down and came back) before reloading.

### Command Code account binding (important design constraints)

- **Login page is admin-token only.** Do not put Command Code account login on the login page — the user explicitly rejected that. Account binding lives in the console 「账号」 page (`/ui/account`), only reachable after admin-token login.
- Backend endpoints `POST /admin/api/account/start`, `GET /admin/api/account/status?state=`, `POST /admin/api/account/token`, `GET|DELETE /admin/api/account` require console auth. `AccountSummary()` is also included in `/admin/api/overview` as `account`.
- Command Code Studio **only accepts localhost callbacks** and, in `mode=redirect`, returns the key via a **hidden form POST** (`application/x-www-form-urlencoded`) to the callback URL (non-redirect mode uses JSON POST). So `accountCallbackURL` always returns `http://127.0.0.1:<port>/callback` (port taken from the request `Host` if present, else `config.Port`), and the root `/callback` route is registered in `main.go`. The callback handler accepts GET query, form POST, and JSON POST.
- Manual bind flow: `POST /admin/api/account/token {apiKey}` validates with `GET {apiBase}/v1/whoami` before `config.SetAPIKey`.
- The account page shows a warning when the console is opened via a non-loopback host (the browser-auth popup redirects to `127.0.0.1`).

### Protocol contracts

Tests in `test/wire.test.mjs`, `test/fingerprint.test.mjs`, `test/envelope.test.mjs`, etc. assert the exact body sent to upstream `/v1/generate` and the fingerprint/lifecycle pre-requests. These behaviors are ported from the v1 Node implementation and must stay aligned with the official Command Code CLI; don't change wire shapes casually. Node JSON marshal order matters (`orderedEnvelope` / `marshalParamsOrdered`).

## Frontend architecture (`ui/`)

- Umi Max with `base`/`publicPath` = `/ui/`. Routes are in `ui/config/routes.ts`: `/overview`, `/account`, `/requests`, `/keys`, `/models` (component `./model-catalog` — the folder cannot be named `pages/models`, Umi's model plugin would treat it as a global model), `/logs`, `/settings`, `/connect`, plus `/user/login` and the catch-all 404. Menu labels: `ui/src/locales/zh-CN/menu.ts` (`menu.*` keys) rendered via the custom `formatMessage` in `ui/src/app.tsx`. New routes need `access: 'canAdmin'` and an icon name.
- Auth state: `getInitialState` (`ui/src/app.tsx`) calls `/admin/api/session`; unauthenticated routes redirect to `/user/login?redirect=…`. `ui/src/access.ts` exposes `canAdmin`. `history.location.pathname` includes the `/ui` prefix; use `stripBase()` / `safeRedirect()` from `ui/src/utils/route.ts` for comparisons and redirect targets.
- UI API client: `ui/src/services/admin.ts` (`api.*`, `openEvents` SSE). A 401 throws `ApiAuthError`; login polling endpoints handle their own status.
- Theme: light/dark via `localStorage['ccp-theme']` (`'dark'`/`'light'`), toggled in the ProLayout header; `ccp-theme-change` event syncs the root `ConfigProvider` and the login stage. UI locale is fixed `zh-CN`.
- Login page: route `./user/login` is only a placeholder; the real UI is `ui/src/components/login/LoginStage.tsx` (`LoginStageHost`), mounted in `dataflowProvider` outside the route tree so it stays mounted while `history.push(target)` renders the target page. On successful admin-token login, `useLoginStage().leaveTo({prepareTarget, rootSelector: '.ant-pro-layout', readySelector: '.ant-pro-layout .ant-card'})` samples the target page DOM and plays a three.js particle morph (`particles.ts`, ~2.2s + fade) then unmounts. The page itself only has the admin-token `Input.Password` (`#loginInput`) — keep it that way.
- Styling: pages use antd `Card variant="borderless"` + `theme.useToken()` colors, dark-theme aware. The login stage card uses Tailwind v4 utility classes (`tailwind.css`, enabled via `tailwindcss: {}` in `ui/config/config.ts`, which scans source for **literal** class names). Tailwind v4 gotchas: keep a space between a literal class and a following `${…}` interpolation so the scanner sees the class; use `ring-1 ring-(--split)` (not `ring-[var(--split)]`, which v4 did not emit); set `translate: -50% -50%` explicitly in keyframes because v4 uses the `translate` property.
- Umi build output is minified with **unicode-escaped Chinese** (`\uXXXX`), so searching `ui/dist/*.js` for raw Chinese strings finds nothing — search for the escaped form or identifiers (e.g. `accountApiKey`, `loginInput`).

## UI embedding & release flow

- `scripts/embed-ui.mjs` copies `ui/dist` into `backend/cmd/ccp-console/ui-dist/` (kept for debug) and writes `bundle.json` `{build, files:{name:{type, body}}}`, which `embed.go` (`//go:embed ui-dist`, build tag `embedui`) loads into `admin.EmbeddedBundle`.
- Without `-tags embedui` the binary serves UI from disk (`CCP_UI_DIR`). Without any UI it still serves `/health` and API.
- `scripts/build-bin.mjs` cross-compiles the four targets (`CGO_ENABLED=0`, `-tags embedui -trimpath -ldflags "-s -w"`). `npm test` does **not** use `embedui`.
- CI `.github/workflows/build.yml`: `test` job builds linux binary and runs `npm test`; `build` job builds UI, embeds, runs `build-bin.mjs`, uploads `ccp-console-binaries`, and on `refs/tags/v*` attaches `dist-bin/*` + `checksums.txt` to the GitHub Release; a `docker` job pushes `ghcr.io/jgc9527/commandcode-proxy` on `release` branch and `v*` tags.
- Release = push a **new** annotated tag `vX.Y.Z` (force-moving existing tags was blocked). `scripts/install-linux.sh` downloads `ccp-console-linux-x64`/`-arm64` and `checksums.txt` from the GitHub Release and verifies SHA-256.
- Windows gotchas: `go -C backend build -o bin/ccp-console` without `.exe` may produce a file tests won't pick up — always use `-o bin/ccp-console.exe` on Windows. `.gitattributes` enforces LF for `.sh/.mjs/.js/.ts/.tsx/.yml/.json/.md`/Dockerfile.

# Command Code Proxy · CCP 控制台

Command Code API 反代 + WebUI 控制台（v2）。兼容 OpenAI Chat Completions / Responses 与 Anthropic Messages；所有原反代能力（设备指纹、生命周期预请求、上游闪断重试、Web search、模型目录、流式翻译）全部保留，并新增：

- **控制面 WebUI**（`/ui/`）：总览（数据流信号轨 + KPI + Token 用量 + 实时请求）、账号（Command Code 账号绑定）、请求、密钥与设备指纹、模型、日志、配置（热生效）、接入指南、登录
- **管理面 API**（`/admin/api/*`）：单管理员令牌 + HttpOnly Cookie 会话，无 CORS 通配
- **AI Agent 专属接口**（`/agent/v1/*`）：独立 Agent 密钥 `sk-agt-…`（与代理访问密钥 `sk-ccp-…` 完全隔离）、资源×操作权限矩阵 + 数据范围裁剪 + 周期配额 / RPM 限制，所有调用写入 Agent 操作审计日志（`<CCP_ROOT>/agent-audit.jsonl`）；控制台新增「Agent 密钥」页（`/agent-keys`）
- **遥测**：请求记录持久化到 SQLite 数据库 `<CCP_ROOT>/requests.db`（纯 Go 驱动 modernc.org/sqlite，WAL；元数据 + 请求体/响应体各最多 64 KB（可配）+ 密钥明文，列表/SSE 只给摘要，详情 `GET /admin/api/requests/:id` 返回完整记录；保留条数 / 容量 / 正文捕获上限在「设置 → 请求记录」中配置，超出时淘汰最旧记录）、日志环（1000 行，不落盘）、SSE `/admin/api/events`
- **运行时配置**：改配置立即写回 `config.json` 并热生效（仅 host/port 需重启）
- **Go 后端 + 单文件可执行**：后端是 Go（`backend/`，唯一第三方依赖是纯 Go 的 SQLite 驱动 `modernc.org/sqlite`，无 CGO），前端构建产物用 `go:embed` 内嵌，`go build` 交叉编译成**一个静态二进制**（Linux x64 / arm64、Windows x64、macOS arm64）

> 原 v1 单文件版本与完整协议说明保留在 [README_legacy.md](./README_legacy.md)。

## 快速开始

### 方式 A：Go 源码运行（Go ≥ 1.24）

```bash
go -C backend build -o bin/ccp-console ./cmd/ccp-console && ./backend/bin/ccp-console
# 或带内嵌前端：npm run build:ui && npm run embed && npm run build:go
# 首次启动会生成 adminToken 写入 config.json —— 打开 http://127.0.0.1:3050/ui/ 用令牌登录
```

API 请求仍然把 Command Code 的 `user_xxx` key 放在 `Authorization: Bearer` 或 `x-api-key` 头里：

```bash
curl http://127.0.0.1:3050/v1/chat/completions \
  -H "Authorization: Bearer user_xxxxxxxxx" -H "Content-Type: application/json" \
  -d '{"model":"deepseek/deepseek-v4-flash","messages":[{"role":"user","content":"hi"}],"stream":true}'
```

### 方式 B：Docker

```bash
docker compose up -d               # 或 docker build -t ccp-console . && docker run -p 3050:3050 ccp-console
```

### 方式 C：Linux 一键安装（systemd）

在 Linux 服务器（`linux/amd64` / `linux/arm64`）上直接运行预编译二进制并交给 systemd 托管，免装 Docker：

```bash
curl -fsSL https://raw.githubusercontent.com/jgc9527/commandcode-proxy/master/scripts/install-linux.sh | sudo bash
```

脚本会：识别架构 → 从 GitHub Releases 下载 `ccp-console-linux-{x64,arm64}` 与 `checksums.txt`（TTY 下显示进度条：百分比 / 已下载 / 速度 / 剩余时间；非交互环境自动静默）→ **强制校验 SHA-256** → 创建系统用户 `ccp` 与数据目录 `/var/lib/ccp-console`（`0700`）→ 安装到 `/opt/ccp-console`（目录属主设为 `ccp`，供服务内自更新写入）→ 写入并启用 `ccp-console.service`（`CCP_ROOT` 指向数据目录，`ReadWritePaths` 包含数据目录与安装目录）→ 重启服务（重复执行脚本即原地升级）→ 启动后打印控制台地址与首次生成的 `adminToken`。

可选环境变量：`CCP_VERSION=v2.0.0`（默认 latest）、`CCP_INSTALL_DIR`、`CCP_DATA_DIR`、`CCP_PORT`（默认 3050）、`CCP_HOST`、`CCP_REPO`、`CCP_RELEASE_BASE`（镜像/内网基址）；卸载 `sudo bash install-linux.sh --uninstall`。

```bash
# 例：指定版本与端口
curl -fsSL https://raw.githubusercontent.com/jgc9527/commandcode-proxy/master/scripts/install-linux.sh | sudo CCP_VERSION=v2.0.0 CCP_PORT=8080 bash
```

### 方式 D：单文件二进制（CI 产物）

GitHub Actions（`.github/workflows/build.yml`）在每次 push 时构建：

| 产物 | 来源 |
|---|---|
| `ccp-console-linux-x64` / `ccp-console-linux-arm64` / `ccp-console-windows-x64.exe` / `ccp-console-darwin-arm64` / `checksums.txt` | 每个 commit 的 workflow artifact；`v*` tag 还会挂到 GitHub Release（附 `checksums.txt`，安装脚本强制校验） |
| `ghcr.io/jgc9527/commandcode-proxy:latest` / `:release` | `release` 分支与 `v*` tag 的多架构镜像 |

二进制用法：把可执行文件放到任意目录直接运行（`config.json` 放在同目录或 `CCP_ROOT` 指定目录；首次启动自动生成 adminToken 并写入 config.json）。Windows 下直接双击运行 `ccp-console-windows-x64.exe`，`config.json` 在它同目录即可。

## 目录结构

```
ccp-console/
├─ backend/                  # Go 后端（module ccp-console，零第三方依赖）
│  ├─ go.mod
│  ├─ cmd/ccp-console/       # main：路由、管理面挂载、静态托管（embedui tag 时 //go:embed ui-dist）
│  ├─ cmd/genbundle/         # ui-dist → bundle.json（Docker/CI 用）
│  └─ internal/
│     ├─ config/             # 配置加载/校验/热重算/原子写回；首次生成 adminToken
│     ├─ logging/            # 级别过滤 + 日志环 + SSE 订阅
│     ├─ telemetry/          # 请求环、秒桶、窗口聚合、SQLite 持久化（requests.db：写入 / 裁剪 / 统计 / 旧 jsonl 迁移）
│     ├─ state/ util/ httpx/ apierr/
│     ├─ fingerprint/ keystore/ envelope/ upstream/
│     ├─ translate/          # common / openai / anthropic / responses 翻译器
│     ├─ websearch/
│     ├─ handlers/           # chat / messages / responses / models + WrapHandler 遥测
│     ├─ agentkeys/ agentaudit/ agentapi/  # Agent 密钥、操作审计（环形缓冲+JSONL）、/agent/v1/* 网关
│     └─ admin/              # auth（令牌+Cookie 会话）、routes（/admin/api/*）、agentkeys（Agent 密钥管理面）、static（UI 托管）
├─ ui/                       # Ant Design Pro v6 裁剪：Umi Max 4.7 + antd 6.6 + ProComponents 3.1 + antd-style 4
│  ├─ config/{config,routes,defaultSettings}.ts
│  └─ src/{app.tsx,access.ts,services/admin.ts,hooks/useAdminEvents.ts,components/SignalRail.tsx,components/kit.tsx,pages/*}
├─ scripts/embed-ui.mjs      # ui/dist → backend/cmd/ccp-console/ui-dist（bundle.json + 原文件）
├─ scripts/build-bin.mjs     # go build 交叉编译 → dist-bin/ccp-console-*
├─ test/                     # Go 二进制 + loopback mock 上游测试（控制面 / 遥测 / 持久化 等）
├─ config.json               # 运行时配置（首次启动写入 adminToken）
└─ .github/workflows/build.yml
```

## 配置

`config.json`（热生效，除 `host`/`port` 需重启）与环境变量覆盖：

| 字段 | 环境变量 | 默认 | 说明 |
|---|---|---|---|
| `port` / `host` | `PORT` / `HOST` | `3050` / `0.0.0.0` | 监听；改后需重启 |
| `apiBase` | `CC_API_BASE` | `https://api.commandcode.ai` | 上游地址 |
| `upstreamProxy` | `CC_UPSTREAM_PROXY` | `""` | 上游 HTTP 代理（http:// CONNECT） |
| `zdr` | `CMD_ZDR` | `false` | 请求 ZDR-only 路由 |
| `cliMode` / `cliSessionMode` | `CC_CLI_MODE` / `CC_CLI_SESSION_MODE` | `agent` / `interactive` | 信封 / lifecycle 的 mode |
| `emptySystemPlaceholder` | `CC_EMPTY_SYSTEM_PLACEHOLDER` | `true` | 无 system 时发空格占位 |
| `chatSessionFallback` | `CC_CHAT_STABLE_SESSION_FALLBACK` | `true` | 无显式会话键时用稳定锚点（首块 system 前 256 字节 + 首条 user）派生回退 session；设为 `false` 回滚旧的整段 system 哈希 |
| `dynamicSystemRelocate` | `CC_DYNAMIC_SYSTEM_RELOCATE` | `true` | 把逐轮变化的动态内容移出 `params.system` / 长历史 user 消息（小块整块迁出并按原轮次位置持久重放；大块保留换行对齐的公共前缀+公共后缀只迁出中间变化段、New API 合并单块 LCP 尾切；长历史 user 消息只保留跨轮稳定的换行对齐头部，其余整体作为本轮临时尾部追加到消息末尾、不跨轮累积），保证上一轮 prompt 是本轮严格前缀（实测否则 GPT 系列命中率为 0 或随对话衰减） |
| `cacheBreakpointCap` | `CC_CACHE_BREAKPOINT_CAP` | `true` | 缓存断点总数封顶 4，超限时优先裁掉最旧的消息级断点 |
| `sessionUUIDNormalize` | `CC_SESSION_UUID_NORMALIZE` | `true` | 把非 UUID 的会话标识（含 `metadata.user_id` JSON、自定义 `prompt_cache_key`）归一化为稳定 UUID，同时写入 `x-session-id` 与 `threadId` |
| `webSearch` | `CC_WEB_SEARCH` | `false` | 代执行 Anthropic `web_search_20250305` |
| `webSearchTimeoutMs` | `CC_WEB_SEARCH_TIMEOUT_MS` | `8000` | |
| `maxBodyMb` | `CC_MAX_BODY_MB` | `100` | 请求体上限，超限 413 |
| `maxInflight` | `CC_MAX_INFLIGHT` | `0`（不限） | 超限 503 + Retry-After |
| `streamIdleMs` / `nonstreamIdleMs` | `CC_STREAM_IDLE_MS` / `CC_NONSTREAM_IDLE_MS` | `30000` / `90000` | 上游空闲超时（首字产出之后，等待下一段数据的最长时间；超时返回 429 让客户端重试） |
| `firstTokenTimeoutMs` | `CC_FIRST_TOKEN_TIMEOUT_MS` | `300000` | 首字超时：上游尚未产出任何输出（首字之前）的最长等待时间。推理模型长上下文预填充常超过 30s，此前会被 30s 流空闲超时误杀成 429；首字出现后改用上面的空闲超时 |
| `upstreamRetryMax` / `upstreamRetryBaseMs` | `CC_UPSTREAM_RETRY_MAX` / `CC_UPSTREAM_RETRY_BASE_MS` | `2` / `400` | 未吐字前重试 |
| `clientDrainTimeoutMs` | `CC_CLIENT_DRAIN_TIMEOUT_MS` | `0` | 僵死客户端断开 |
| `maxToolImageMb` | `CC_MAX_TOOL_IMAGE_MB` | `6` | 工具截图预算 |
| `keepaliveTimeoutMs` | `CC_KEEPALIVE_TIMEOUT_MS` | `65000` | 须大于反代侧 keepalive_timeout |
| `fingerprintSalt` | `CC_FINGERPRINT_SALT` | `""` | 设备指纹盐（改后全部密钥重新派生） |
| `deviceProjectDir` | `CC_DEVICE_PROJECT_DIR` | `""` | 伪造项目目录（slug 同源） |
| `logLevel` / `logFile` | — / `LOG_FILE` | `info` / `""` | 日志级别（环与文件都按它过滤） |
| `useProviderModels` / `modelRefreshIntervalMs` | `CC_USE_PROVIDER_MODELS` | `true` / `300000` | 模型目录 |
| `modelPlanFilter` | `CC_MODEL_PLAN_FILTER` | `false` | 开启后 `GET /v1/models` 只返回当前套餐可用的模型（未知套餐/未知模型一律 fail-open） |
| `modelPlanOverride` | `CC_MODEL_PLAN_OVERRIDE` | `""` | 手动指定当前套餐（`go` / `goat` / `pro` / `provider` / `max`；空 = 按账号订阅自动识别） |
| `modelPlanOverrides` | — | `{}` | 逐模型覆盖：`模型ID → go/goat/pro/provider/max/hidden`（在「模型」页的「模型列表配置」编辑） |
| `cliVersion` / `cliVersionRefreshMs` / `cliVersionUrl` | `CC_VERSION` / `CC_VERSION_REFRESH_MS` / `CC_VERSION_URL` | `""` / 24h / npm | CLI 版本跟随 |
| `adminToken` | `CC_ADMIN_TOKEN` | 首次自动生成 | 控制台管理令牌 |
| `apiKey` | — | `""` | 在控制台「账号」页绑定的 Command Code 账号密钥（请求未带 `Authorization`/`x-api-key` 时兜底；不在界面回显明文） |
| `requireAccessKey` | `CC_REQUIRE_ACCESS_KEY` | `false` | 开启后 `/v1/*` 只接受控制台签发的 `sk-ccp-…` 访问密钥（见「密钥」页）；关闭时 `user_…` 密钥与 `apiKey` 兜底仍可用 |
| `requestLogMaxCount` | `CC_REQUEST_LOG_MAX_COUNT` | `2000` | 请求记录（SQLite `requests.db`）最多保留条数，超出淘汰最旧；`0` = 不限（在「设置 → 请求记录」中配置，热生效） |
| `requestLogMaxMb` | `CC_REQUEST_LOG_MAX_MB` | `64` | 数据库最大占用 MB，超出按最旧记录淘汰直到不超过上限；`0` = 不限 |
| `requestLogBodyMaxKb` | `CC_REQUEST_LOG_BODY_MAX_KB` | `64` | 单条请求体 / 响应体各自最多捕获 KB（1–1024），超出截断并标记 `*Truncated` |
| `updateCheckIntervalHours` | `CC_UPDATE_CHECK_INTERVAL_HOURS` | `6` | 后台检查更新间隔（小时，0–720）；`0` = 关闭后台检查（仍可手动检查）；旧环境变量 `CC_UPDATE_INTERVAL_MS` 仍优先 |
| `autoUpdate` | `CC_AUTO_UPDATE` | `false` | 自动更新开关：后台检查发现新版本且可应用时自动下载、校验、替换并重启 |
| `updateSnoozeMinutes` | `CC_UPDATE_SNOOZE_MINUTES` | `30` | 更新弹窗「稍后提醒」的延后分钟数（1–10080） |

环境变量永远优先于 config.json；被环境变量覆写的字段在 UI 里置灰只读。

## 管理面 API（`/admin/api/*`）

- `POST /admin/api/session {token}` → 200 + `Set-Cookie: ccp_session=…; HttpOnly; SameSite=Strict`；错误 401「令牌不正确。」；按 IP 限速（10 次/分钟）
- `GET/DELETE /admin/api/session`
- `POST /admin/api/account/start`（需登录）→ `{state, authUrl, expiresInMs, callbackPort, callbackHost, scope, callbackUrl}`：在 `127.0.0.1` 上绑定一个**独立的临时回环监听器**（端口从 5959 起探测 10 个）并生成一次性 state 与授权地址 `{studio}/studio/auth/cli?callback=http://127.0.0.1:<callbackPort>/callback&state=<state>`；授权后 Studio 把密钥回传到该监听器，校验 state → `/v1/whoami` 校验密钥 → 写入 `config.json` 的 `apiKey`；回调不签发控制台会话
- `GET/POST /callback` 与 `/callback/complete`（独立回环监听器地址；控制台监听器上的同名路由为兼容入口）：`OPTIONS` 预检 204（CORS 白名单回显 + `Access-Control-Allow-Private-Network`）；`POST` 接受 `application/json`（fetch，回 `{success:true}`）与 `application/x-www-form-urlencoded`（表单导航，回 HTML 结果页）；`GET` 兼容旧式查询参数重定向；10KB 体积上限（413）、415、410（已消费/已失效）、403（state 不符，两条分支都校验）
- `GET /admin/api/account/status?state=…`（需登录）→ `pending | ok | error | expired`，并带 `errCode`（`cancelled | denied | timeout | invalid-key | network | unavailable | error`）、`error` 文案、`expiresAt`（「账号」页每秒轮询；总期限 120s）
- `POST /admin/api/account/cancel {state}`（需登录）→ 取消当前登录并关闭回环监听
- `GET /admin/api/account/details[?refresh=1]`（需登录）→ 账号详情：`binding`（密钥掩码/绑定方式/时间）、`account`（whoami 身份 + orgId）、`plan`（订阅 planId/展示名/层级/权重/账期）、`credits`（月额度余额/已购/赠送/5 小时窗口 `fiveHour`/每周窗口 `weekly`/全部月额度池窗口 `all`，未上报字段以 `*Reported:false` 表达；`all` 由 `monthlyCreditsGranted` 或订阅套餐月额度上限减 `monthlyCredits` 推导，上限未知时不出现，`monthlyCreditsGranted` 为服务端上报的月额度总额）、`usage`（账期用量）、`todayUsage`（本地零点起，仅当服务端回显的 `periodStart` 与请求起点一致才采纳）、`failures`、`blocked`（五个端点全失败时归类 `invalid-key | service-unavailable | invalid-response | network`）。成功结果缓存 30s，`usage/summary` 不进缓存；`refresh=1` 强制回源
- `POST /admin/api/account/token {apiKey}`（需登录）→ 用 `GET {apiBase}/v1/whoami` 校验后保存（手动粘贴 API 密钥）
- `GET/DELETE /admin/api/account` → 当前已绑定的 Command Code 账号摘要（不含密钥）/ 解除绑定
- `GET /admin/api/overview` · `GET /admin/api/events`（SSE：`metrics` 1s / `request` / `log`）。`inflight` 始终统计当前在途的 `/v1/*` 请求（`/health` 除外，即使未配置 `maxInflight` 上限也会计数），数据流节点与「在途请求」KPI 据此显示；`request` 事件在请求开始时先推一条 `outcome: pending` 的摘要，结束时以同一 `id` 推完结记录（`ok` / `error` / …），列表与详情在请求进行中即可见。`overview` 的 `rps` 为近 1 分钟平均请求速率（`req1m / 60`，保留 3 位小数；与总览 KPI「请求速率 · 近 1 分钟」一致），`req1m / rpm` 为近 1 分钟请求数，`spark` 为近 60 秒每秒请求数（按请求到达秒计入，在途请求也计入；`spark.chat/responses/messages` 对应三种协议）；`overview` 含 token 用量：`tokens.today{inputTokens,outputTokens,cachedTokens,totalTokens,requests}`（本地零点起代理遥测累计；重启后从 `requests.db` 重建，不丢；`totalTokens = inputTokens + outputTokens`，`inputTokens` 为总输入，含缓存读取）、`tokens.dayStart`（本地零点毫秒时间戳）、`tokens1m / tokensIn1m / tokensOut1m / cachedTokens1m`（近 1 分钟）、`sparkTokens`（近 60 秒每秒 tokens，旧→新）；绑定 Command Code 账号后 `account.usage`（本账期）/ `account.todayUsage`（今日）从 60s 缓存返回官方用量摘要（`totalTokensIn / totalTokensOut / totalTokens / totalCount / totalCost / totalCredits …`），`account.credits.fiveHour / weekly / all` 返回 5 小时 / 一周 / 全部（月额度池）三个窗口的 `{used, cap, exceeded, resetAt}`，总览每次刷新会在后台低频预热（缺失或超过 60s 才回源，不阻塞响应）
- `GET /admin/api/requests[?protocol=&outcome=&model=&q=&limit=&before=&from=&to=]`（摘要；数据来自 SQLite 数据库 `requests.db`，按当前条数/容量上限裁剪；`from` / `to` 为按记录时间 `ts` 筛选的闭区间，支持 Unix 毫秒时间戳或 ISO-8601（RFC3339 / 纯日期 `YYYY-MM-DD`，纯日期作为 `to` 时取本地当天 23:59:59.999）；非法值或 `from > to` 返回 400；响应 `{items, total}`，`total` 是满足全部条件的记录总数，不受 `limit` / `before` 影响）· `GET /admin/api/requests/:id`（完整记录：含 `apiKey` 密钥明文、`upstreamKey` 上游账号密钥、`requestBody`、`responseBody`，正文各最多 `requestLogBodyMaxKb`（默认 64 KB），超出时 `*Truncated:true`）· `GET /admin/api/requests/stats`（占用与限制：`count / dbBytes / walBytes / maxCount / maxMb / bodyMaxKb / path / oldestTs / newestTs / available`）
- `GET /admin/api/keys` · `DELETE /admin/api/keys/:hash`
- `GET /admin/api/models[?plan=all|go|goat|pro|provider|max][&available=1]` · `POST /admin/api/models/refresh`：目录 + `plan`（当前套餐与来源 `subscription | credits | override | unknown`）+ `tiers` + 每个模型的 `tier / tierLabel / tierKnown / free / available` + `counts{total,available,unknown}`；`plan=` 仅用于预览不改写当前套餐
- `GET /admin/api/access-keys` · `POST /admin/api/access-keys {name,models,limits}`（响应里的 `key` 仅此一次）· `GET|PUT|DELETE /admin/api/access-keys/:id` · `POST /admin/api/access-keys/:id/{revoke,rotate,reset-usage}`：代理访问密钥管理（列表只给掩码，含用量、限制、最近 IP 与 IP 历史）
- `GET /admin/api/agent-keys` · `POST /admin/api/agent-keys {name,permissions,limits}`（响应里的 `key` 仅此一次）· `GET|PUT|DELETE /admin/api/agent-keys/:id` · `POST /admin/api/agent-keys/:id/{revoke,rotate,reset-usage}` · `GET /admin/api/agent-audit`：Agent 专属密钥管理（`sk-agt-…` / `agk_…`，列表只给掩码）与 Agent 操作审计日志查询（过滤参数见「AI Agent 专属接口」）
- `GET /admin/api/update[?refresh=1]` · `GET /admin/api/update/status` · `POST /admin/api/update/apply` · `POST /admin/api/update/ack`：自更新检测（当前/最新版本、更新说明、平台资产、canApply、错误）、进度（downloading / verifying / applying / restarting / done / error；`auto` 标记是否由自动更新触发）与执行（下载 → SHA-256 校验 → 替换可执行文件 → 重启）。`GET /admin/api/update` 另返回后台策略与提示标记：`checkIntervalMs`（生效的后台检查间隔，`0` = 已关闭）、`autoUpdate`（是否开启自动更新，`CC_UPDATE_DISABLE` 时为 `false`）、`snoozeMinutes`（「稍后提醒」分钟数）、`applying`（当前是否有更新任务进行中，有则为 `true`）、`autoUpdated{version,at}`（已自动更新待提示，仅存在时返回）；`POST /admin/api/update/apply` 幂等——已有更新任务进行中（例如自动更新正在下载）时返回 `200 {ok:true, alreadyRunning:true, targetVersion}`，不启动第二个任务也不报错，前端直接附着到进度轮询；`POST /admin/api/update/ack` 清除 `autoUpdated` 提示标记（写回 `update-state.json`）并返回 `{ok:true}`
- `GET /admin/api/config` · `PUT /admin/api/config`（校验 → 原子写 config.json（保留未知字段 + .bak）→ 热应用）
- `GET /admin/api/logs[?level=&limit=&before=]` · `GET /admin/api/logs/download`

除 `POST /session` 与 `GET /admin/api/account/callback`（由 commandcode.ai 浏览器跳转触发，凭一次性 state 校验）外全部要求认证；变更型请求校验 `Origin` 同源；不回显完整密钥/令牌/代理凭据。

## 登录与账号绑定

**控制台登录页**（`/ui/`）是 three.js 粒子舞台 + 卡片，只接受**管理令牌**（`config.json` 的 `adminToken`，或环境变量 `CC_ADMIN_TOKEN`，首次启动自动生成）；登录成功后卡片碎成粒子、散开并拼成目标页面。

**Command Code 账号绑定**在登录后的控制台侧边栏「账号」页（`/ui/account`）中，与控制台登录相互独立：

1. **浏览器授权**（回调契约对齐官方 CLI `command-code@1.100.1` 与 `@mars-sea/dsh-commandcode-provider@0.21.4`）：点击「使用 Command Code 账号登录」→ 宿主机/控制台在 `127.0.0.1` 上为这次登录临时起一个回调服务（端口从 5959 起依次探测 10 个，不占用控制台端口）→ 新窗口打开 `commandcode.ai/studio/auth/cli?callback=http://127.0.0.1:<port>/callback&state=<一次性state>` → 授权后 Studio 把 `{apiKey,state,userId,userName,keyName}` 回传到该回环地址 → 校验 state → `GET {apiBase}/v1/whoami` 校验密钥 → 写入 `config.json` 并关闭监听。「账号」页每秒轮询状态；取消、拒绝、超时（120s）、密钥无效、网络失败分别有独立 `errCode` 与文案。
2. **粘贴 API 密钥**：在 `commandcode.ai/studio` 创建 `user_` 开头的密钥后粘贴，经 `/v1/whoami` 校验后保存。

绑定后的账号密钥保存在本机 `config.json` 的 `apiKey`，仅在代理请求未携带 `Authorization` / `x-api-key` 时作为兜底（请求头里的密钥始终优先）；可随时在「账号」页解除绑定。

**部署注意**：浏览器授权要求浏览器与控制台在同一台机器上（Command Code 只接受本机回环回调）。控制台在容器里或只通过远端访问时：把回环端口发布出来，或设置 `CC_LOGIN_CALLBACK_SCOPE=console` 让回调地址退回控制台自身端口（此时仍需把控制台端口映射到宿主 `127.0.0.1`）；否则请用「粘贴 API 密钥」。以下环境变量只影响登录回调，均有默认值：

| 变量 | 默认 | 说明 |
|---|---|---|
| `CC_LOGIN_PORT_START` | `5959` | 回环回调起始端口；`0` = 交给内核分配 |
| `CC_LOGIN_PORT_ATTEMPTS` | `10` | 从起始端口起依次尝试的个数 |
| `CC_LOGIN_TIMEOUT_MS` | `120000` | 单次登录总期限（含 whoami 校验与落盘） |
| `CC_LOGIN_CALLBACK_SCOPE` | `loopback` | `loopback` = 独立回环监听器；`console` = 回调挂在控制台监听器的 `/callback` 上 |
| `CC_LOGIN_CALLBACK_HOST` | `127.0.0.1` | 授权地址里回调 URL 的主机名（监听始终在 `127.0.0.1`） |
| `CC_STUDIO_BASE` | 按 apiBase 推导 | Studio 基址（测试/私有部署覆盖） |

## 总览 · Token 用量

总览页（`/ui/overview`）KPI 下方是「Token 用量」卡，分三层：

- **请求速率**：总览顶部 KPI「请求速率 · 近 1 分钟」= 近 1 分钟平均每秒请求数（`req1m / 60`），请求一到达即计入（在途长流式请求也计入），1 分钟内保持非 0；数据流各协议 lane 的 `req/s` 同口径（近 60 个秒桶的平均）。不足 1 req/s 时界面保留最多 3 位小数（如 1 次/分钟显示 `0.017`）。
- **今日合计**：`totalTokens`（输入 + 输出）、请求数、输入/输出占比条；数据来自代理请求遥测（本地零点起累计；记录持久化在 SQLite `requests.db`，进程重启后重建，不丢），标题右侧显示统计起点。
- **输入 / 输出 / 缓存读取**：各自数值、占总用量比例与进度条；缓存读取显示占输入的命中率。遥测口径的输入 tokens 含缓存读取与缓存写入（Anthropic `/v1/messages` 同样按总输入记录，响应体里的 `usage.input_tokens` 仍只含非缓存部分）。
- **近 1 分钟**：近 60 秒 tokens 总量、入/出、近 30 秒每秒 tokens 面积图与峰值。
- **Command Code 官方用量**：底部一行显示官方账期（本账期）与今日 token 用量（入/出/次数），来自绑定账号后的缓存；未绑定则提示去「账号」页绑定。
- **Command Code 账号用量**：Token 用量卡下方的独立卡片，展示今日消费（官方 `todayUsage.totalCost`，仅采纳服务端回显统计起点与本地零点一致的数据；同时显示请求次数与统计起点）以及 5h（5 小时滚动窗口）、一周（每周滚动窗口）、全部（月额度池）三栏进度条：已用 / 上限、占比、已用与剩余金额、超限标记与重置倒计时（5h/一周用官方 `windowLimits` 的 `used/cap/resetAt`；全部由月额度上限 − `monthlyCredits` 推导，上限未知时显示「月额度上限未上报」而不臆造百分比）；数据随总览缓存每 60 秒刷新。

### 缓存命中与信息传递

- **Session / threadId**：优先级 `x-session-id` → `x-claude-code-session-id` → `session_id` → `prompt_cache_key`（`/v1/messages` 的 `metadata.user_id` 也作为候选）→ 稳定锚点派生 UUID（哈希 `apiKey + model + 首块非空 system 前 256 字节（去尾换行）+ 首条 user 文本`，动态尾部变化不会改 session；New API 单块拼接场景同样稳定）。默认开启 `sessionUUIDNormalize`：非 UUID 的会话键确定性归一化为 UUID（`metadata.user_id` JSON 提取其中的 `session_id`），**同一个 UUID 同时写入 HTTP `x-session-id` 与信封 `threadId`**（对齐官方 CLI 的 wire 格式）。设为 `sessionUUIDNormalize:false` 可回滚「非 UUID 原样透传、省略 threadId」的旧行为。信封键序固定为 CLI 顺序。
- **动态 system 迁移与持久位置重放（`dynamicSystemRelocate`，默认开启）**：实测上游规则：① `params.system` 中只要保留逐轮变化的尾块，GPT 系列缓存命中率恒为 0%（断点也救不了）；② 若只把动态块临时挂在当轮消息末尾、下一轮不重放，上一轮完整 prompt 就不再是本轮前缀，命中只能停在 system 断点处并随对话变长持续衰减。代理按会话记录已迁出的片段与「客户端消息边界位置」（`After=k`），每轮按原位置重放为独立 `user` 消息，并把新迁出的片段追加在当前客户端末尾——从而保证**上一轮实际发往上游的完整请求是本轮的严格前缀**（实测 GPT t2 起稳定 97.8~98.2% 不衰减，接近纯静态 98.9% 上限）。识别规则：首轮冷启动只从尾部往前剥离「不带 `cache_control`、长度 < 2000 字符且前面存在断点锚点或 ≥1200 字符稳定块」的连续小尾块（从不搬首块 `sys[0]`）；第 2 轮起与上一轮实际发出的稳定块序列做 LCS 比对，搬出发生变化的 < 2000 字符小块；对 ≥ 2000 字符的大块（如 New API 将多个 system 块无分隔拼成的单块）尝试 LCP 换行符对齐切尾（保留前缀 ≥1000 字节且过半、尾段 ≤2000 字节），保留块字节（含末尾换行）一字不改。**长历史 user 消息（≥4096 字节，非最新输入）**：按会话基线（`msgBaselines`）保留与上一轮原文换行对齐的稳定头部（带滞回：公共前缀只比旧保留头多出不足 4096 字节时沿用旧头，避免逐轮微漂移），其余内容整体作为「本轮临时尾部」追加到消息列表末尾的 `user` 消息——内容不丢失、不跨轮累积（修复旧版持久重放导致上下文逐轮膨胀），上一轮客户端消息保持严格前缀；基线按前 512 字节哈希索引，上限 4 条/会话 + 64MB 全局预算。**安全守卫**：绝不把 `params.system` 迁空（防止上游注入默认提示词 issue #17）；同一份客户端 body 重试幂等（在 `CloneEnvelopeForRewrite` 副本上处理，不污染 `chat.go` 重试或 `web_search` 复用的原 body）；不同会话按显式会话头隔离基线。Anthropic 模型（`claude`/`anthropic`）按 token 前缀匹配，仅迁移 system 断点之前的动态小块。兜底断点在迁移之后补给稳定 `kept` 前缀。设为 `dynamicSystemRelocate:false` 完全关闭并恢复旧的断点兜底时机。
- **缓存断点**：客户端在 system / 消息 / tool_result 块上的 `cache_control` 原样下发（Anthropic `tool_result.cache_control` 落到 wire `tool-result`）；没有客户端断点时给最前面的至多两个非空 system 块（含空格占位块）补 `cache_control:{type:"ephemeral"}`。断点总数超过 4 时（`cacheBreakpointCap` 默认开启），从最旧的消息级断点开始移除，优先保住稳定 system 断点，避免超过上游 4 个断点的上限。信封顶层**不下发 `promptCache`**（实测上游 schema 只接受字面量 `"off"`，其语义是**关闭**缓存）。
- **用量解析**：`inputTokenDetails.cacheReadTokens` / `cacheWriteTokens` / `noCacheTokens` 与顶层 `cachedInputTokens` 兼容；Chat、Anthropic Messages、Responses 的流式与非流式均通过 `MergeUsage` 合并 `finish-step.usage` 与后续 `finish.totalUsage` / `finish.usage`（汇总未带缓存字段时保留先前值，只有显式给出字段才覆盖）。上游 `finish` 之后发来的独立 `cache-write-tokens` 事件不计入 Anthropic `cache_creation_input_tokens`（实测该值已包含在 `inputTokens` 内，若叠加会使总输入重复计数）。遥测 `InputTokens` 记录总输入（含缓存读取），Anthropic 响应体 `input_tokens` 只含非缓存部分。

## 请求记录 · SQLite 持久化、大小限制与按时间筛选

请求记录（遥测）持久化在 SQLite 数据库 `<CCP_ROOT>/requests.db`（`CCP_ROOT` 未设置时为可执行文件所在目录；Docker 中为 `/app`，Linux 一键安装为 `/var/lib/ccp-console`）：

- **存储**：纯 Go 驱动 `modernc.org/sqlite`（无 CGO），WAL 日志 + `synchronous=NORMAL` + `busy_timeout(5000)` + `auto_vacuum(FULL)`（删除即缩页）。每条请求结束时（含鉴权失败、流式与非流式）写入一行完整记录（元数据 + 请求体/响应体 + 密钥明文）。
- **大小限制**（「设置 → 请求记录」标签页，或 `config.json` / 环境变量，保存后**热生效**）：
  - `requestLogMaxCount`（默认 2000 条，`0` = 不限）：超过后从最旧记录开始淘汰；
  - `requestLogMaxMb`（默认 64 MB，`0` = 不限）：数据库页占用超过上限时按最旧记录分批删除，直到不超过上限（按 `page_count × page_size` 实测，auto_vacuum FULL 下会真正缩页）；
  - `requestLogBodyMaxKb`（默认 64 KB，1–1024）：单条请求体 / 响应体各自最多捕获的字节数，超出截断并标记 `requestBodyTruncated` / `responseBodyTruncated`，只影响之后的新请求。
  - 写入与淘汰在同一逻辑流程内完成；启动时也会按当前限制裁剪一次。设置页显示当前占用（条数、数据库大小、时间范围、文件路径）。
- **重启**：数据库与 WAL 由 SQLite 保证持久；启动时恢复 ID 序号、按当前限制裁剪并载入内存环（供延迟统计与降级回退）。今日 token 累计直接从数据库重建。收到 `SIGINT` / `SIGTERM` 或自更新重启时执行 `wal_checkpoint(TRUNCATE)` 并关闭连接。
- **迁移**：旧版 `requests.jsonl` 存在且数据库为空时，启动时自动导入最近记录（坏行跳过），旧文件改名为 `requests.jsonl.migrated` 保留。
- **降级**：数据库无法打开或写入失败时只记录限频告警（`request records persist failed` / `request records database unavailable, using memory only`），代理请求不受影响，查询/详情退回内存环；`GET /admin/api/requests/stats` 的 `available` 为 `false`。
- **安全**：`requests.db` 含明文密钥与请求/响应正文，请限制文件访问权限并妥善备份；列表接口与 SSE 只返回摘要（剥离密钥与正文），只有 `GET /admin/api/requests/:id` 返回完整记录。Docker 部署请把数据目录挂载为卷（例如 `- ./data:/app`），否则容器重建后请求记录会随容器文件系统一起丢失。
- **不持久化**：日志环（1000 行）与近 1 分钟秒桶统计只在内存中，重启后清零。

「请求」页（`/ui/requests`）顶部工具栏有日期时间范围选择器（`DatePicker.RangePicker`，精确到秒，本地时区）：

- **时间范围**：左侧「开始时间」/「结束时间」两个输入框，可直接键入 `YYYY-MM-DD HH:mm:ss`；也可点开面板选日期 + 时分秒列；面板左侧提供预设「今天 / 昨天 / 最近 1 小时 / 最近 24 小时 / 近 7 天 / 近 30 天」（按天取 00:00:00–23:59:59，按小时取当前时刻往前推）。
- **服务端筛选**：范围变化即带 `from` / `to` 重新请求 `GET /admin/api/requests`（不是只过滤当前页），并可与协议、结果、关键字组合；起止颠倒时自动按时间先后整理。实时（SSE）推来的新请求同样按当前时间范围过滤，范围之外的不进入列表。
- **反馈**：有筛选时工具栏出现「清除时间」；页面底部显示「时间 … · 当前筛选 N 条」，N 取服务端返回的 `total`（若超过已载入的最新 500 条会提示缩小范围）；空状态会写出当前筛选区间并提供「清除时间筛选」。列表时间列改为 `MM-DD HH:mm:ss`（跨年带年份，悬停看完整时间）。

## 账号详情与套餐化模型列表

「账号」页顶部是账号详情卡（可折叠）：状态点 +「默认账户」+ 账号 ID + 套餐 Tag + 「…」菜单（刷新 / 复制账号 ID / 解除绑定）；告警区（登录失败、密钥失效、部分端点不可用）；左「月额度剩余 · 账期区间」+ 余额 +「已购 · 赠送」；右「今日花费」/「本账期」分段 + 花费 / token / 请求数 · 成功率 · 入出；底部「5 小时窗口」「每周窗口」进度条（超限变红、显示重置时间）；展开区保留密钥与绑定信息。数据来自 `GET /v1/whoami`、`/v1/billing/credits`、`/v1/billing/subscriptions`、两次 `/v1/usage/summary`（账期 + 本地零点起今日）。

模型目录按套餐区分：内置快照（114 个模型 → 最低可用套餐 `Go < GOAT < Pro < Provider < Max`，来源同参考实现 `KNOWN_PLANS`）标注每个模型，当前套餐由订阅 `planId` 前缀识别（`individual-go` / `individual-go-v1` / `individual-goat` / `individual-pro` / `individual-pro-v1` / `individual-provider` / `individual-max` / `individual-ultra` / `teams-pro`）。判定规则全部 fail-open：未知套餐、未知模型、接口失败都按可用处理；已购或赠送余额 > 0 时放开全部模型（与服务端最终裁决一致）。

- 「模型」页：套餐卡（名称 / 来源 / 可用数）、「全部 / 当前套餐可用」切换、每行「最低套餐」Tag 与「可用 / 套餐外 / 免费 / 未收录」状态、「模型列表配置」抽屉（`modelPlanFilter`、`modelPlanOverride`、`modelPlanOverrides` 覆盖表）。目录来自匿名的 `GET {apiBase}/provider/v1/models?view=client`（不需要账号密钥）；打开「模型」页或 `/v1/models` 缓存过期时会自动拉取，失败则回退内置列表并在页面显示具体原因（网络、HTTP 状态、响应格式），点「立即刷新」可重试。
- `GET /v1/models`：默认输出完整目录（条目新增 `tier` / `tierLabel` / `free` 字段，旧字段不变）；`modelPlanFilter=true` 且能识别当前套餐时只输出可用模型；请求自带 API 密钥时按该密钥对应的套餐（无法识别则不缓存过滤，异步预热后生效）。

## 代理访问密钥（sk-ccp-…）

「密钥」页可为客户端签发控制台自己的访问密钥，客户端用它访问本代理，上游仍使用「账号」页绑定的 Command Code 账号密钥（不必把 `user_…` 密钥发给每个客户端）。

- 格式 `sk-ccp-` + 24 字节随机数；服务端只保存 SHA-256 与掩码，完整密钥只在创建 / 轮换的响应里返回一次，列表与磁盘均不支持回看。
- 能力：创建（派生）、轮换（旧密钥立即失效）、撤销（保留记录与统计）、删除、重置用量；逐密钥配额（累计 / 每日 / 每月，请求数 + token 数）、RPM 限流、模型白名单（精确 ID 或 `deepseek/*` 通配）、使用 IP 记录（最近 20 个，含次数与首次/最近时间）。
- 鉴权顺序：`sk-ccp-…` → 访问密钥（校验撤销/配额/RPM，记录 IP 与请求数）；`user_…` → 透传；无密钥 → `config.apiKey` 兜底。`requireAccessKey=true`（设置 → 访问控制，或 `CC_REQUIRE_ACCESS_KEY=1`）时只接受访问密钥。
- 用量计数持久化在 `access-keys.json`（原子写 + `.bak`，计数去抖 2s），重启后保留；`/admin/api/overview` 返回 `accessKeys{total,active,required}`。请求计数包含经该密钥鉴权通过的全部 `/v1/*` 调用（含 `/v1/models` 与被模型白名单拒绝的请求），token 计数只累计实际转发到上游的输入/输出用量。
- 错误语义：超限 429（`quota_exceeded` / `rpm_exceeded` + `Retry-After`）；模型不在白名单 403（`model_not_allowed`）；无效/撤销 401（`invalid_api_key` / `key_revoked`）；未绑定 Command Code 账号时使用访问密钥 503（`no_account`）。`/v1/messages` 用 Anthropic 错误形状，其余用 OpenAI 形状。
- 客户端示例：`curl http://127.0.0.1:3050/v1/chat/completions -H "Authorization: Bearer sk-ccp-…" -H "Content-Type: application/json" -d '{…}'`。

## AI Agent 专属接口（`/agent/v1/*`）

为 AI Agent 提供最小权限的只读 / 受限写接口：使用独立的 Agent 密钥 `sk-agt-…`（ID `agk_…`），与代理访问密钥 `sk-ccp-…` 完全隔离。控制台「Agent 密钥」页（`/agent-keys`）负责签发、管理与查看操作日志。

### 密钥格式与鉴权

- 凭据：`Authorization: Bearer sk-agt-…` 或 `x-api-key: sk-agt-…`；`/admin/api/*` 仍只接受控制台会话或 `adminToken`。
- 类型隔离：`sk-ccp-…` 访问 `/agent/v1/*` → 401 `wrong_key_type`；`sk-agt-…` 访问 `/v1/*` → 401；无效 / 已撤销的 Agent 密钥分别返回 401 `invalid_api_key` / `key_revoked`，未携带凭据返回 401 `missing_api_key`。
- 持久化：`<CCP_ROOT>/agent-keys.json`（只存 SHA-256 哈希与掩码 `sk-agt-xxxx…xxxx`，完整密钥仅在创建 / 轮换响应中返回一次；原子写 + `.bak`，文件权限 0600）。
- 限额：`limits = { period: "total" | "daily" | "monthly", maxRequests, rpm }`（`0` = 不限；RPM 为 60 秒滑动窗口）；超限返回 429 + `Retry-After`（`quota_exceeded` / `rpm_exceeded`）。

### 权限模型

- `resources`：可授权资源 `project` / `account` / `models` / `config` / `logs` / `requests` / `audit`，每项 `{ "read": bool, "write"?: bool }`，仅 `config` 支持 `write`；未授予的资源一律拒绝（默认拒绝）。
- `data`（数据范围）：`projects`（空 = 仅当前项目 `projectSlug`；`["*"]` = 全部/当前；否则为项目白名单）、`accountFields`（`basic | plan | credits | usage | todayUsage`，空 = 仅 `basic`）、`configKeys`（空 = 全部非敏感键；非空 = 白名单）、`logLevels`（`debug | info | warn | error`，空 = 全部；越界查询 403 `scope_violation`）、`includeBodies`（默认 `false`，请求详情是否返回请求 / 响应正文）、`maxRows`（默认 100，上限 500，列表 `limit` 自动收敛）。

创建 Agent 密钥（`POST /admin/api/agent-keys`）请求体示例：

```json
{
  "name": "code-review-agent",
  "permissions": {
    "resources": {
      "project": { "read": true },
      "models": { "read": true },
      "config": { "read": true, "write": true },
      "logs": { "read": true },
      "requests": { "read": true }
    },
    "data": {
      "projects": ["*"],
      "accountFields": ["basic", "plan"],
      "configKeys": ["logLevel", "webSearch", "modelPlanFilter"],
      "logLevels": ["warn", "error"],
      "includeBodies": false,
      "maxRows": 50
    }
  },
  "limits": { "period": "daily", "maxRequests": 2000, "rpm": 60 }
}
```

### 接口

统一响应 `{ok:true,data,meta:{requestId,ts,project}}`；错误 `{error:{message,type,code},meta}`；所有响应带 `X-Agent-Request-Id` 头。

| 方法与路径 | 所需权限 | 说明 |
|---|---|---|
| `GET /agent/v1/project` | `project` / read | 精简项目总览（项目标识、模型、请求数、账号摘要等） |
| `GET /agent/v1/overview` | `project` / read | 总览载荷；无 `account` 权限时移除 `account`，有则按 `accountFields` 裁剪 |
| `GET /agent/v1/account` | `account` / read | 账号摘要，按 `accountFields` 裁剪 |
| `GET /agent/v1/models` | `models` / read | 模型目录，支持 `?plan=&available=1` |
| `GET /agent/v1/config` | `config` / read | 配置快照，按 `configKeys` 裁剪；密钥类字段保持脱敏 |
| `POST /agent/v1/config` | `config` / write | 仅允许白名单键：`logLevel`、`webSearch`、`webSearchTimeoutMs`、`zdr`、`upstreamRetryMax`、`upstreamRetryBaseMs`、`modelPlanFilter`、`modelPlanOverride`、`dynamicSystemRelocate`、`cacheBreakpointCap`、`sessionUUIDNormalize`、`chatSessionFallback`、`emptySystemPlaceholder`、`streamIdleMs`、`nonstreamIdleMs`、`firstTokenTimeoutMs`、`maxInflight`、`requestLogMaxCount`、`requestLogMaxMb`、`requestLogBodyMaxKb`；越权 / 白名单外 403 `scope_violation`，校验失败 400 `config_update_rejected` |
| `GET /agent/v1/logs` | `logs` / read | 日志查询：`level`、`limit`、`before` |
| `GET /agent/v1/requests` | `requests` / read | 请求记录摘要：`protocol`、`outcome`、`model`、`q`、`limit`、`before`、`from`、`to` |
| `GET /agent/v1/requests/{id}` | `requests` / read | 单条请求详情；始终移除 `apiKey` / `upstreamKey`，仅 `includeBodies=true` 时返回请求 / 响应正文 |
| `GET /agent/v1/audit-logs` | `audit` / read | Agent 操作审计日志查询（见下） |

错误码：401 `missing_api_key` / `invalid_api_key` / `key_revoked` / `wrong_key_type`；403 `resource_not_allowed` / `action_not_allowed` / `project_not_allowed` / `scope_violation`；404 `not_found`；405 `method_not_allowed`；429 `quota_exceeded` / `rpm_exceeded`；400 `invalid_request` / `config_update_rejected`。

### 操作日志（审计）

- 所有 `/agent/v1/*` 请求（成功、越权、鉴权失败、限流、404、405）都会记录：`seq / id（ag_+16hex）/ ts / endTs / durationMs / method / path / query / resource / action / project / keyId / keyName / keyMask / clientIp / userAgent / status / ok / result（ok | denied | rate_limited | error）/ errorCode / errorMessage / dataScope{resource,maxRows,includeBodies,returned} / bytesOut`。
- 存储：内存环形缓冲保留最近 2000 条，并追加写入 `<CCP_ROOT>/agent-audit.jsonl`；启动时加载最近 2000 条，文件累计行数超过 2 倍上限时原子重写只保留最近 2000 条。写失败不影响主请求；不记录完整密钥与请求 / 响应正文。
- 查询：`GET /agent/v1/audit-logs`（需 `audit` / read）与 `GET /admin/api/agent-audit`（需控制台认证）；过滤参数 `keyId / resource / action / result / status / project / from / to / q / before / limit`（`limit` 默认 100、上限 500），返回 `{items,total}`。

### 管理面 API

- `GET /admin/api/agent-keys` → `{items,count,active,projectSlug}`
- `POST /admin/api/agent-keys` `{name, permissions, limits}` → `{ok,key,item}`（`key` 仅此一次）
- `GET/PUT/DELETE /admin/api/agent-keys/{id}`；`POST /admin/api/agent-keys/{id}/{revoke|rotate|reset-usage}`（轮换响应返回新 `key`，旧密钥立即失效）
- `GET /admin/api/agent-audit`：Agent 操作审计查询（过滤参数同上）
- 以上均需控制台认证，写请求同源校验。

### 客户端示例

```bash
curl -H "Authorization: Bearer sk-agt-..." http://127.0.0.1:3050/agent/v1/project
curl -H "x-api-key: sk-agt-..." http://127.0.0.1:3050/agent/v1/requests?limit=20
```

控制台「Agent 密钥」页（`/agent-keys`）复用现有密钥页框架，含「Agent 密钥」与「操作日志」两个 Tab：资源×操作权限矩阵、数据范围配置、用量限制预设、创建 / 轮换后的完整密钥与 curl 示例弹窗、详情抽屉。

## 自更新（检测 → 下载 → 重启）

控制台会定期检查 GitHub Release（默认 `jgc9527/commandcode-proxy`）。发现新版本时，登录后的任意页面会自动弹出更新窗口（每个版本只自动弹一次；也可在「配置 · 版本与更新」手动检查）：

1. 按当前平台选择发布资产（`ccp-console-windows-x64.exe` / `ccp-console-linux-x64` / `ccp-console-linux-arm64` / `ccp-console-darwin-arm64`）；
2. 预检可执行文件所在目录可写（只读文件系统 / 权限不足会在下载前直接给出修复提示），下载到可执行文件旁并校验发布附带的 `checksums.txt`（SHA-256）；
3. 备份旧二进制（Windows 重命名为 `<exe>.old`，Unix 复制一份）后原子替换；
4. 重启服务：systemd 部署（安装脚本设置 `CCP_UPDATE_RESTART_MODE=systemd`，unit 使用 `Restart=always`，正常退出也会重启）由进程退出非零码交给 systemd 拉起新二进制；其他部署直接启动新进程（带 `CCP_UPDATE_RESTART=1`，在旧端口释放前重试监听）并退出；下次启动会清理 `.old` / `.new` 残留。

- 更新由控制台进程自身完成，要求运行用户对可执行文件所在目录有写权限；Linux 一键安装脚本已把 `/opt/ccp-console` 属主设为 `ccp` 并把该目录加入 systemd 的 `ReadWritePaths`。**旧版脚本安装的实例**需重新运行一次安装脚本（`curl -fsSL https://raw.githubusercontent.com/jgc9527/commandcode-proxy/master/scripts/install-linux.sh | sudo bash`）修复目录权限与 unit（`Restart=always`）后，界面内自更新才可用；v2.5.1 及更早版本在 systemd 下自更新后旧进程以 0 退出，`Restart=on-failure` 不会拉起新版本（页面提示「服务重启超时」）——升级到 v2.5.2+ 或重跑安装脚本即可；容器/系统服务部署时容器内替换不会改变宿主镜像，建议仍通过镜像或服务管理器升级。
- 更新后服务会重启；控制台会话保存在内存中，需要重新登录（`adminToken` 不变）。
- 校验失败或资产缺失会保留旧二进制并返回错误，不会覆盖；GitHub API 不可达时只记录检查错误，不影响代理运行。

### 后台检查间隔与自动更新

- **后台检查间隔**由配置项 `updateCheckIntervalHours`（默认 6 小时，`0` = 关闭后台检查，仍可在「配置 · 版本与更新」手动检查）控制，修改后热生效。旧环境变量 `CC_UPDATE_INTERVAL_MS`（毫秒）仍兼容：非空且可解析为非负整数时优先于配置项（`0` = 关闭）；空字符串视为未设置，回落到配置。
- **自动更新**（配置项 `autoUpdate`，默认关；也可用 `CC_AUTO_UPDATE=1` 开启）：开启后，后台检查发现新版本且可应用时自动执行与手动更新相同的流程（下载 → SHA-256 校验 → 替换可执行文件 → 重启）；通过配置开启后立即对已发现的新版本生效。同一版本不会重复自动应用。更新任务进行中时（`/admin/api/update` 的 `applying:true` 或 `/admin/api/update/status` 处于 downloading / verifying / applying / restarting），「配置 · 版本与更新」不显示「立即更新」按钮，而是直接显示该任务的进度；此时再调用 `POST /admin/api/update/apply` 返回 `200 alreadyRunning` 并附着到现有任务，不再提示「已有更新任务在进行中」。
- **下载超时**：发布资产（约 20MB）使用独立 HTTP 客户端下载，整体时限 10 分钟（由 context 控制），不再复用 20 秒超时的检查客户端，避免慢速网络下下载到 20 秒被截断。
- **持久化标记**：自动更新替换成功后写入 `<CCP_ROOT>/update-state.json`（`{"autoUpdatedVersion":"x.y.z","autoUpdatedAt":<毫秒时间戳>}`，先写 `.tmp` 再重命名）。重启后的新进程（或下次登录）据此弹出「已自动更新至 vX」提示；每个版本只提示一次——点「知道了」会调用 `POST /admin/api/update/ack` 清除标记，点「稍后提醒」则按 `updateSnoozeMinutes`（默认 30 分钟）延后再次弹出。更新弹窗统一为「稍后提醒」与「知道了」两个按钮。

| 变量 | 默认 | 说明 |
|---|---|---|
| `CC_UPDATE_DISABLE` | — | 设为 `1` 时关闭更新检查与自更新（界面只显示禁用提示） |
| `CC_UPDATE_REPO` | `jgc9527/commandcode-proxy` | GitHub 仓库（owner/name） |
| `CC_UPDATE_API_BASE` | `https://api.github.com` | GitHub API 基址（测试/镜像） |
| `CC_UPDATE_INTERVAL_MS` | — | 旧版后台检查间隔（毫秒）；非空且为合法非负整数时优先于配置项 `updateCheckIntervalHours`；`0` = 只在打开页面 / 手动检查时检查 |
| `CC_UPDATE_INITIAL_DELAY_MS` | `8000` | 首次后台检查的延迟（毫秒），测试用 |
| `CC_UPDATE_NO_RESTART` | — | 测试用：只下载/校验/替换，不重启 |
| `CCP_UPDATE_RESTART_MODE` | 自动检测 | `systemd` = 退出非零码交由 systemd 重启（安装脚本写入 unit）；`spawn` = 自行拉起新进程；未设置时检测到 `INVOCATION_ID` 即按 `systemd` 处理 |

## 构建

```bash
npm run build:ui     # npm --prefix ui ci && npm --prefix ui run build   → ui/dist
npm run embed        # ui/dist → backend/cmd/ccp-console/ui-dist（bundle.json）
npm run build:bin    # 需要 Go：交叉编译 → dist-bin/ccp-console-{linux-x64,linux-arm64,windows-x64.exe,darwin-arm64}
npm test             # node --test test/*.test.mjs（启动 Go 二进制 + loopback mock 上游，无需真 key；含 SQLite 持久化与限制测试、Agent 密钥与接口测试）
# 测试前先构建测试用二进制：
go -C backend build -o bin/ccp-console ./cmd/ccp-console
```

## 上游仓库与致谢

本项目的反代核心来自 [MAXeaglet/commandcode-proxy](https://github.com/MAXeaglet/commandcode-proxy)（MIT）：
`backend/internal/` 中的协议实现（设备指纹、生命周期预请求、上游闪断重试、Web search、模型目录、OpenAI Chat / Responses 与 Anthropic Messages 翻译）由该仓库的 `proxy.mjs` 逐模块移植为 Go，行为对齐其 173 个测试。完整协议说明与免责声明见 [README_legacy.md](./README_legacy.md)。

v2 在此基础上新增了控制面 WebUI、`/admin/api/*` 管理面、遥测与日志环、运行时热配置、Go 重写后端与单文件二进制发布工作流。

控制台设计系统来自 [Ant Design Pro](https://github.com/ant-design/ant-design-pro)（MIT，v6）：`ui/` 的 Umi Max 配置、ProLayout、antd 主题 token、`createStyles` 约定均沿用其脚手架。

感谢原仓库作者与所有贡献者：

- [MAXeaglet/commandcode-proxy](https://github.com/MAXeaglet/commandcode-proxy) 及其贡献者（含 issue #7 / #17 / #18 / #19 / #20 / #25 / #36 / #55 / #76 等修复与 @jinyu2022 的指纹 PR）
- [ant-design/ant-design-pro](https://github.com/ant-design/ant-design-pro)、[ant-design/ant-design](https://github.com/ant-design/ant-design)、[ant-design/pro-components](https://github.com/ant-design/pro-components)
- [UmiJS](https://github.com/umijs/umi)、[Go](https://go.dev)（后端与单文件二进制编译）

本项目与 Command Code 官方无关联；仅用于学习与研究，请遵守其服务条款。

## 许可

MIT（见 LICENSE）。

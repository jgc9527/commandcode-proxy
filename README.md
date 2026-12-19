# Command Code Proxy · CCP 控制台

Command Code API 反代 + WebUI 控制台（v2）。兼容 OpenAI Chat Completions / Responses 与 Anthropic Messages；所有原反代能力（设备指纹、生命周期预请求、上游闪断重试、Web search、模型目录、流式翻译）全部保留，并新增：

- **控制面 WebUI**（`/ui/`）：总览（数据流信号轨 + KPI + 实时请求）、请求、密钥与设备指纹、模型、日志、配置（热生效）、接入指南、登录
- **管理面 API**（`/admin/api/*`）：单管理员令牌 + HttpOnly Cookie 会话，无 CORS 通配
- **遥测**：请求环形缓冲（2000 条，仅元数据）、日志环（1000 行）、SSE `/admin/api/events`
- **运行时配置**：改配置立即写回 `config.json` 并热生效（仅 host/port 需重启）
- **单文件可执行**：前端构建产物内嵌进 Node 代码，再由 `bun build --compile` 打成**一个二进制**（Windows / Linux x64 / arm64）

> 原 v1 单文件版本与完整协议说明保留在 [README_legacy.md](./README_legacy.md)。

## 快速开始

### 方式 A：源码运行（Node ≥ 18，零依赖）

```bash
npm start                          # 监听 0.0.0.0:3050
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

### 方式 C：单文件二进制（CI 产物）

GitHub Actions（`.github/workflows/build.yml`）在每次 push 时构建：

| 产物 | 来源 |
|---|---|
| `ccp-console-linux-x64` / `ccp-console-linux-arm64` | 每个 commit 的 workflow artifact；`v*` tag 还会挂到 GitHub Release |
| `ghcr.io/jgc9527/commandcode-proxy:latest` / `:release` | `release` 分支与 `v*` tag 的多架构镜像 |

二进制用法：把可执行文件放到任意目录直接运行（`config.json` 放在同目录或 `CCP_ROOT` 指定目录；首次启动自动生成 adminToken 并写入 config.json）。

## 目录结构

```
ccp-console/
├─ proxy.mjs                 # 入口：路由、管理面挂载、启动
├─ server/
│  ├─ runtime.mjs            # 配置加载/校验/热重算/原子写回；首次生成 adminToken
│  ├─ logger.mjs             # 级别过滤 + 日志环 + SSE 订阅
│  ├─ telemetry.mjs          # 请求环、秒桶、窗口聚合
│  ├─ state.mjs / util.mjs / errors.mjs / http.mjs
│  ├─ fingerprint.mjs / keystore.mjs / envelope.mjs / upstream.mjs
│  ├─ translate-common.mjs / translate-openai.mjs / translate-anthropic.mjs / translate-responses.mjs
│  ├─ web-search.mjs / models-builtin.mjs
│  ├─ handlers-chat.mjs / handlers-messages.mjs / handlers-responses.mjs / handlers-models.mjs
│  ├─ telemetry-hooks.mjs    # wrapHandler：统一计时/字节/usage/outcome → recordRequest
│  ├─ admin/{auth,routes,static}.mjs
│  └─ ui-bundle.mjs          # 构建时生成（gitignore）：内嵌 WebUI
├─ ui/                       # Ant Design Pro v6 裁剪：Umi Max 4.7 + antd 6.6 + ProComponents 3.1 + antd-style 4
│  ├─ config/{config,routes,defaultSettings}.ts
│  └─ src/{app.tsx,access.ts,services/admin.ts,hooks/useAdminEvents.ts,components/SignalRail.tsx,components/kit.tsx,pages/*}
├─ scripts/embed-ui.mjs      # ui/dist → server/ui-bundle.mjs
├─ scripts/build-bin.mjs     # bun build --compile → dist-bin/ccp-console[.exe]
├─ test/                     # 原 173 个测试 + admin.test.mjs（9 个控制面测试）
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
| `webSearch` | `CC_WEB_SEARCH` | `false` | 代执行 Anthropic `web_search_20250305` |
| `webSearchTimeoutMs` | `CC_WEB_SEARCH_TIMEOUT_MS` | `8000` | |
| `maxBodyMb` | `CC_MAX_BODY_MB` | `100` | 请求体上限，超限 413 |
| `maxInflight` | `CC_MAX_INFLIGHT` | `0`（不限） | 超限 503 + Retry-After |
| `streamIdleMs` / `nonstreamIdleMs` | `CC_STREAM_IDLE_MS` / `CC_NONSTREAM_IDLE_MS` | `30000` / `90000` | 上游空闲超时 |
| `upstreamRetryMax` / `upstreamRetryBaseMs` | `CC_UPSTREAM_RETRY_MAX` / `CC_UPSTREAM_RETRY_BASE_MS` | `2` / `400` | 未吐字前重试 |
| `clientDrainTimeoutMs` | `CC_CLIENT_DRAIN_TIMEOUT_MS` | `0` | 僵死客户端断开 |
| `maxToolImageMb` | `CC_MAX_TOOL_IMAGE_MB` | `6` | 工具截图预算 |
| `keepaliveTimeoutMs` | `CC_KEEPALIVE_TIMEOUT_MS` | `65000` | 须大于反代侧 keepalive_timeout |
| `fingerprintSalt` | `CC_FINGERPRINT_SALT` | `""` | 设备指纹盐（改后全部密钥重新派生） |
| `deviceProjectDir` | `CC_DEVICE_PROJECT_DIR` | `""` | 伪造项目目录（slug 同源） |
| `logLevel` / `logFile` | — / `LOG_FILE` | `info` / `""` | 日志级别（环与文件都按它过滤） |
| `useProviderModels` / `modelRefreshIntervalMs` | `CC_USE_PROVIDER_MODELS` | `true` / `300000` | 模型目录 |
| `cliVersion` / `cliVersionRefreshMs` / `cliVersionUrl` | `CC_VERSION` / `CC_VERSION_REFRESH_MS` / `CC_VERSION_URL` | `""` / 24h / npm | CLI 版本跟随 |
| `adminToken` | `CC_ADMIN_TOKEN` | 首次自动生成 | 控制台管理令牌 |

环境变量永远优先于 config.json；被环境变量覆写的字段在 UI 里置灰只读。

## 管理面 API（`/admin/api/*`）

- `POST /admin/api/session {token}` → 200 + `Set-Cookie: ccp_session=…; HttpOnly; SameSite=Strict`；错误 401「令牌不正确。」；按 IP 限速（10 次/分钟）
- `GET/DELETE /admin/api/session`
- `GET /admin/api/overview` · `GET /admin/api/events`（SSE：`metrics` 1s / `request` / `log`）
- `GET /admin/api/requests[?protocol=&outcome=&model=&q=&limit=&before=]` · `GET /admin/api/requests/:id`
- `GET /admin/api/keys` · `DELETE /admin/api/keys/:hash`
- `GET /admin/api/models` · `POST /admin/api/models/refresh`
- `GET /admin/api/config` · `PUT /admin/api/config`（校验 → 原子写 config.json（保留未知字段 + .bak）→ 热应用）
- `GET /admin/api/logs[?level=&limit=&before=]` · `GET /admin/api/logs/download`

除 `POST /session` 外全部要求认证；变更型请求校验 `Origin` 同源；不回显完整密钥/令牌/代理凭据。

## 构建

```bash
npm run build:ui     # npm --prefix ui ci && npm --prefix ui run build   → ui/dist
npm run embed        # ui/dist → server/ui-bundle.mjs（内嵌进服务端）
npm run build:bin    # 需要 bun：bun build --compile --minify proxy.mjs → dist-bin/ccp-console[.exe]
npm test             # node --test test/*.test.mjs（182 个测试，全部走 loopback mock）
```

## 许可

MIT（见 LICENSE）。原项目说明与免责声明见 [README_legacy.md](./README_legacy.md)。

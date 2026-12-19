# Command Code Proxy · CCP 控制台

Command Code API 反代 + WebUI 控制台（v2）。兼容 OpenAI Chat Completions / Responses 与 Anthropic Messages；所有原反代能力（设备指纹、生命周期预请求、上游闪断重试、Web search、模型目录、流式翻译）全部保留，并新增：

- **控制面 WebUI**（`/ui/`）：总览（数据流信号轨 + KPI + 实时请求）、账号（Command Code 账号绑定）、请求、密钥与设备指纹、模型、日志、配置（热生效）、接入指南、登录
- **管理面 API**（`/admin/api/*`）：单管理员令牌 + HttpOnly Cookie 会话，无 CORS 通配
- **遥测**：请求环形缓冲（2000 条，仅元数据）、日志环（1000 行）、SSE `/admin/api/events`
- **运行时配置**：改配置立即写回 `config.json` 并热生效（仅 host/port 需重启）
- **Go 后端 + 单文件可执行**：后端是零依赖 Go（`backend/`），前端构建产物用 `go:embed` 内嵌，`go build` 交叉编译成**一个静态二进制**（Linux x64 / arm64、Windows x64、macOS arm64，约 8–12 MB）

> 原 v1 单文件版本与完整协议说明保留在 [README_legacy.md](./README_legacy.md)。

## 快速开始

### 方式 A：Go 源码运行（Go ≥ 1.24，零依赖）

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

脚本会：识别架构 → 从 GitHub Releases 下载 `ccp-console-linux-{x64,arm64}` 与 `checksums.txt`（TTY 下显示进度条：百分比 / 已下载 / 速度 / 剩余时间；非交互环境自动静默）→ **强制校验 SHA-256** → 创建系统用户 `ccp` 与数据目录 `/var/lib/ccp-console`（`0700`）→ 安装到 `/opt/ccp-console` → 写入并启用 `ccp-console.service`（`CCP_ROOT` 指向数据目录）→ 启动后打印控制台地址与首次生成的 `adminToken`。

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
│     ├─ telemetry/          # 请求环、秒桶、窗口聚合
│     ├─ state/ util/ httpx/ apierr/
│     ├─ fingerprint/ keystore/ envelope/ upstream/
│     ├─ translate/          # common / openai / anthropic / responses 翻译器
│     ├─ websearch/
│     ├─ handlers/           # chat / messages / responses / models + WrapHandler 遥测
│     └─ admin/              # auth（令牌+Cookie 会话）、routes（/admin/api/*）、static（UI 托管）
├─ ui/                       # Ant Design Pro v6 裁剪：Umi Max 4.7 + antd 6.6 + ProComponents 3.1 + antd-style 4
│  ├─ config/{config,routes,defaultSettings}.ts
│  └─ src/{app.tsx,access.ts,services/admin.ts,hooks/useAdminEvents.ts,components/SignalRail.tsx,components/kit.tsx,pages/*}
├─ scripts/embed-ui.mjs      # ui/dist → backend/cmd/ccp-console/ui-dist（bundle.json + 原文件）
├─ scripts/build-bin.mjs     # go build 交叉编译 → dist-bin/ccp-console-*
├─ test/                     # 原 173 个测试 + admin.test.mjs（控制面测试），共 185 个，走 mock 上游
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
| `apiKey` | — | `""` | 在控制台「账号」页绑定的 Command Code 账号密钥（请求未带 `Authorization`/`x-api-key` 时兜底；不在界面回显明文） |

环境变量永远优先于 config.json；被环境变量覆写的字段在 UI 里置灰只读。

## 管理面 API（`/admin/api/*`）

- `POST /admin/api/session {token}` → 200 + `Set-Cookie: ccp_session=…; HttpOnly; SameSite=Strict`；错误 401「令牌不正确。」；按 IP 限速（10 次/分钟）
- `GET/DELETE /admin/api/session`
- `POST /admin/api/account/start` → `{state, authUrl}`（需登录）：生成一次性 state 与 Command Code 授权地址（浏览器打开 `commandcode.ai/studio/auth/cli`，授权后 Studio 把密钥回传到本机回环 `/callback`，校验 state 后写入 `config.json` 的 `apiKey`；回调不签发控制台会话）
- `GET/POST /callback`（回调地址，无需认证，凭一次性 state 校验）：接收 Studio 的表单 POST / JSON POST / GET 重定向回传；`/admin/api/account/callback` 同样兼容
- `GET /admin/api/account/status?state=…`（需登录）→ `pending | ok | error | expired`（「账号」页轮询）
- `POST /admin/api/account/token {apiKey}`（需登录）→ 用 `GET {apiBase}/v1/whoami` 校验后保存（手动粘贴 API 密钥）
- `GET/DELETE /admin/api/account` → 当前已绑定的 Command Code 账号摘要（不含密钥）/ 解除绑定
- `GET /admin/api/overview` · `GET /admin/api/events`（SSE：`metrics` 1s / `request` / `log`）
- `GET /admin/api/requests[?protocol=&outcome=&model=&q=&limit=&before=]` · `GET /admin/api/requests/:id`
- `GET /admin/api/keys` · `DELETE /admin/api/keys/:hash`
- `GET /admin/api/models` · `POST /admin/api/models/refresh`
- `GET /admin/api/config` · `PUT /admin/api/config`（校验 → 原子写 config.json（保留未知字段 + .bak）→ 热应用）
- `GET /admin/api/logs[?level=&limit=&before=]` · `GET /admin/api/logs/download`

除 `POST /session` 与 `GET /admin/api/account/callback`（由 commandcode.ai 浏览器跳转触发，凭一次性 state 校验）外全部要求认证；变更型请求校验 `Origin` 同源；不回显完整密钥/令牌/代理凭据。

## 登录与账号绑定

**控制台登录页**（`/ui/`）是 three.js 粒子舞台 + 卡片，只接受**管理令牌**（`config.json` 的 `adminToken`，或环境变量 `CC_ADMIN_TOKEN`，首次启动自动生成）；登录成功后卡片碎成粒子、散开并拼成目标页面。

**Command Code 账号绑定**在登录后的控制台侧边栏「账号」页（`/ui/account`）中，与控制台登录相互独立：

1. **浏览器授权**：点击「使用 Command Code 账号登录」→ 新窗口打开 `commandcode.ai/studio/auth/cli`（与官方 CLI `cmd login` 同一授权入口）→ 授权后 Studio 把密钥回传到本机回环 `/callback`（Command Code 只接受 localhost 回调，因此需在运行本服务的机器上用 `localhost` / `127.0.0.1` 打开控制台）→ 自动返回并绑定。
2. **粘贴 API 密钥**：在 `commandcode.ai/studio` 创建 `user_` 开头的密钥后粘贴，经 `/v1/whoami` 校验后保存。

绑定后的账号密钥保存在本机 `config.json` 的 `apiKey`，仅在代理请求未携带 `Authorization` / `x-api-key` 时作为兜底（请求头里的密钥始终优先）；可随时在「账号」页解除绑定。

## 构建

```bash
npm run build:ui     # npm --prefix ui ci && npm --prefix ui run build   → ui/dist
npm run embed        # ui/dist → backend/cmd/ccp-console/ui-dist（bundle.json）
npm run build:bin    # 需要 Go：交叉编译 → dist-bin/ccp-console-{linux-x64,linux-arm64,windows-x64.exe,darwin-arm64}
npm test             # node --test test/*.test.mjs（185 个测试，启动 Go 二进制 + loopback mock 上游）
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

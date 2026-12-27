// Command ccp-console：Command Code Proxy · CCP 控制台（Go 版，v2）。
// 入口：路由、管理面挂载、WebUI 静态托管（嵌入 / 磁盘）、启动横幅。
package main

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"ccp-console/internal/admin"
	"ccp-console/internal/agentapi"
	"ccp-console/internal/agentaudit"
	"ccp-console/internal/agentkeys"
	"ccp-console/internal/config"
	"ccp-console/internal/handlers"
	"ccp-console/internal/httpx"
	"ccp-console/internal/logging"
	"ccp-console/internal/proxykeys"
	"ccp-console/internal/state"
	"ccp-console/internal/telemetry"
	"ccp-console/internal/update"
	"ccp-console/internal/upstream"
)

func resolveRoot() string {
	if v := os.Getenv("CCP_ROOT"); v != "" {
		return v
	}
	exe, err := os.Executable()
	if err == nil {
		return filepath.Dir(exe)
	}
	wd, _ := os.Getwd()
	return wd
}

func main() {
	started := time.Now().UnixMilli()
	config.SetStartedAt(started)
	root := resolveRoot()
	createdAdminToken := config.Init(root)
	proxykeys.Init(root)
	agentkeys.Init(root)
	agentaudit.Init(root)
	telemetry.Init(root)
	update.Init()
	cfg := config.Get()

	// 启动即校验 upstreamProxy
	if err := upstream.ValidateUpstreamProxy(); err != nil {
		logging.Log("error", "Invalid upstreamProxy, refusing to start", map[string]any{"error": err.Error(), "value": upstream.RedactProxyURL(cfg.UpstreamProxy)})
		os.Exit(1)
	}
	if cfg.UpstreamProxy != "" {
		logging.Log("info", "Upstream requests will go through the configured proxy", map[string]any{"proxy": upstream.RedactProxyURL(cfg.UpstreamProxy)})
	}
	upstream.ScheduleVersionRefresh()

	mux := http.NewServeMux()
	mux.HandleFunc("/", route)

	server := &http.Server{
		Addr:              fmt.Sprintf("%s:%d", cfg.Host, cfg.Port),
		Handler:           mux,
		ReadHeaderTimeout: 30 * time.Second,
		IdleTimeout:       time.Duration(cfg.KeepaliveTimeoutEff) * time.Millisecond,
	}

	// 自更新重启：刷盘并关闭当前监听，完成后把退出码交给 main 退出
	// （systemd 模式为非零退出码，交给 unit 的 Restart 策略拉起新版本；
	//  spawn 模式为 0，新进程已在端口释放前开始重试监听）。
	restartExit := make(chan int, 1)
	update.SetRestartHook(func(code int) {
		telemetry.Flush()
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = server.Shutdown(ctx)
		restartExit <- code
	})

	// 信号退出（Ctrl+C / SIGTERM）：先停止接收新连接，再刷盘遥测持久化文件。
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-sigCh
		logging.Log("info", "Shutdown signal received", nil)
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = server.Shutdown(ctx)
		telemetry.Flush()
		os.Exit(0)
	}()

	ui := admin.UIAvailable()
	banner := map[string]any{
		"url":                    fmt.Sprintf("http://%s:%d", cfg.Host, cfg.Port),
		"version":                config.AppVersion,
		"api":                    cfg.APIBase,
		"models":                 "dynamic",
		"ccVersion":              ccVersionLabel(),
		"zdr":                    onOff(cfg.ZDR, "enabled", "off"),
		"emptySystemPlaceholder": onOff(cfg.EmptySystemPlaceholder, "on", "off"),
		"webSearch":              onOff(cfg.WebSearch, fmt.Sprintf("on (%dms)", cfg.WebSearchTimeoutEff), "off"),
		"logFile":                orStr(cfg.LogFile, "(console only)"),
		"logLevel":               cfg.LogLevel,
		"clientDrainTimeout":     msOrDisabled(cfg.ClientDrainTimeoutEff),
		"keepAliveTimeout":       fmt.Sprintf("%dms (反代侧 keepalive_timeout 必须小于它)", cfg.KeepaliveTimeoutEff),
		"idleTimeouts":           fmt.Sprintf("first-token %dms / stream %dms / nonstream %dms", cfg.FirstTokenTimeoutEff, cfg.StreamIdleTimeoutMs, cfg.NonstreamIdleTimeoutMs),
		"maxInflight":            maxInflightLabel(cfg.MaxInflightEff),
		"upstreamProxy":          upstream.RedactProxyURL(cfg.UpstreamProxy),
		"upstreamRetry":          retryLabel(cfg.UpstreamRetryMaxEff, cfg.UpstreamRetryBaseMsEff),
		"fingerprint":            fingerprintLabel(cfg.FingerprintSalt),
		"ui":                     uiLabel(ui, cfg),
		"admin":                  adminLabel(createdAdminToken),
	}
	logging.Log("info", "CC Proxy started", banner)
	if createdAdminToken {
		logging.Log("info", "Admin token generated", map[string]any{"hint": "see config.json → adminToken (or set CC_ADMIN_TOKEN)"})
	}
	if float64(cfg.MaxBodyMb)*5.5 >= 500 {
		logging.Log("warn", "Request body limit implies high per-request worst-case memory", map[string]any{"maxBodyMB": cfg.MaxBodyMb, "worstCaseRSSPerRequestMB": int(float64(cfg.MaxBodyMb) * 5.5)})
	}
	if cfg.APIKey == "" {
		// 与 Node 版对齐：无 fallback key 时提示（key 走请求头）
	}
	addr := fmt.Sprintf("%s:%d", cfg.Host, cfg.Port)
	var ln net.Listener
	deadline := time.Now().Add(20 * time.Second)
	for {
		l, listenErr := net.Listen("tcp", addr)
		if listenErr == nil {
			ln = l
			break
		}
		// 自更新启动的新进程会短暂与旧进程争用端口：重试直到旧进程退出。
		if os.Getenv("CCP_UPDATE_RESTART") != "1" || time.Now().After(deadline) {
			logging.Log("error", "Server error", map[string]any{"error": listenErr.Error()})
			os.Exit(1)
		}
		time.Sleep(200 * time.Millisecond)
	}
	if err := server.Serve(ln); err != nil && err != http.ErrServerClosed {
		logging.Log("error", "Server error", map[string]any{"error": err.Error()})
		os.Exit(1)
	}
	// Serve 因 Shutdown 返回：
	//   - 自更新重启：等待重启回调完成刷盘与关闭监听，再以约定退出码退出
	//     （systemd 模式下必须非零退出码，Restart 策略才会拉起新版本）；
	//   - 信号退出：信号处理协程刷盘后自行 os.Exit(0)，这里等待即可。
	os.Exit(<-restartExit)
}

func ccVersionLabel() string {
	if config.Get().CliVersionPin != "" {
		return config.Get().CliVersionPin
	}
	return upstream.GetCCVersion()
}

func onOff(b bool, yes, no string) string {
	if b {
		return yes
	}
	return no
}
func orStr(s, d string) string {
	if s == "" {
		return d
	}
	return s
}
func msOrDisabled(ms int) string {
	if ms > 0 {
		return fmt.Sprintf("%dms", ms)
	}
	return "disabled"
}
func maxInflightLabel(n int) string {
	if n > 0 {
		return fmt.Sprintf("%d (global, /health exempt)", n)
	}
	return "unlimited (CC_MAX_INFLIGHT=0)"
}
func retryLabel(max, base int) string {
	if max > 0 {
		return fmt.Sprintf("%d retries, base %dms (only before first byte)", max, base)
	}
	return "disabled"
}
func fingerprintLabel(salt string) string {
	if salt != "" {
		return "derived from API key (salt: set)"
	}
	return "derived from API key (salt: unset)"
}
func uiLabel(ui map[string]any, cfg *config.Config) string {
	if ui == nil {
		return "not built (npm run build:ui)"
	}
	host := cfg.Host
	if host == "0.0.0.0" {
		host = "127.0.0.1"
	}
	src := fmt.Sprint(ui["source"])
	if b, _ := ui["build"].(string); b != "" {
		return fmt.Sprintf("http://%s:%d/ui/ (%s, build %s)", host, cfg.Port, src, b)
	}
	return fmt.Sprintf("http://%s:%d/ui/ (%s)", host, cfg.Port, src)
}
func adminLabel(created bool) string {
	if created {
		return "token configured (generated on first run, saved to config.json)"
	}
	return "token configured"
}

func route(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path

	// 管理面：不发 CORS 通配头
	if strings.HasPrefix(path, "/admin/api/") {
		admin.Handle(w, r, r.URL)
		return
	}

	// Agent 专属接口：/agent/v1/*（使用独立 sk-agt-… 密钥鉴权，不发 CORS 通配头）
	if path == "/agent/v1" || strings.HasPrefix(path, "/agent/v1/") {
		agentapi.Handle(w, r)
		return
	}

	// Command Code 账号绑定回调（与官方 CLI 相同的 /callback 路径，凭一次性 state 校验；
	// /callback/complete 是表单导航完成后的结果页，与官方 CLI 的落地页路径一致）
	if path == "/callback" || path == "/callback/complete" {
		admin.HandleAccountCallback(w, r)
		return
	}

	// WebUI 静态（/ 与 /ui/*）：不发 CORS 通配
	if path == "/" || path == "/ui" || strings.HasPrefix(path, "/ui/") {
		if admin.HandleStatic(w, r) {
			return
		}
		if path == "/" {
			w.Header().Set("Content-Type", "text/plain")
			_, _ = io.WriteString(w, "OK")
			return
		}
		// /ui 未构建：404（HandleStatic 已处理）
		return
	}

	// 原有反代 API：保持 CORS 通配
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "*")
	if r.Method == "OPTIONS" {
		w.WriteHeader(204)
		return
	}

	cfg := config.Get()
	isLiveness := path == "/health"
	// 在途计数始终统计（/health 除外），总览页「在途请求」与数据流节点据此显示；
	// 只有配置了 CC_MAX_INFLIGHT 上限时才在超限时拒绝（503）。
	if !isLiveness {
		if cfg.MaxInflightEff > 0 && state.GetInflight() >= cfg.MaxInflightEff {
			logging.Log("warn", "In-flight limit reached, rejecting request", map[string]any{"maxInflight": cfg.MaxInflightEff, "inflight": state.GetInflight(), "path": path})
			httpx.SendJSON(w, 503, map[string]any{"error": map[string]any{"message": fmt.Sprintf("Too many concurrent requests (limit %d), retry shortly", cfg.MaxInflightEff), "type": "server_busy"}, "retry_after": 5})
			return
		}
		state.IncInflight()
		var once bool
		release := func() {
			if !once {
				once = true
				state.DecInflight()
			}
		}
		// 响应写完（Handler 返回）后释放：用 defer 方式包一层
		defer release()
	}

	switch {
	case path == "/v1/chat/completions" && r.Method == "POST":
		if nr, ok := handlers.GuardAccess(w, r, "chat"); ok {
			handlers.WrapHandler("chat", handlers.HandleChat)(w, nr)
		}
	case path == "/v1/messages" && r.Method == "POST":
		if nr, ok := handlers.GuardAccess(w, r, "messages"); ok {
			handlers.WrapHandler("messages", handlers.HandleMessages)(w, nr)
		}
	case path == "/v1/responses" && r.Method == "POST":
		if nr, ok := handlers.GuardAccess(w, r, "responses"); ok {
			handlers.WrapHandler("responses", handlers.HandleResponses)(w, nr)
		}
	case path == "/v1/models" && r.Method == "GET":
		if nr, ok := handlers.GuardAccess(w, r, "models"); ok {
			handlers.Models(w, nr)
		}
	case path == "/health":
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "OK")
	default:
		httpx.SendJSON(w, 404, map[string]any{"error": map[string]any{"message": "Not found", "type": "not_found"}})
	}
}

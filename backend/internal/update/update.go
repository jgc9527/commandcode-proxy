// Package update：CCP 控制台的自更新（检查 GitHub Release、下载、校验、替换与重启）。
//
// 流程（与发布工作流配套：tag v* 触发 CI 构建 4 个平台二进制并附 checksums.txt）：
//  1. 检查 {apiBase}/repos/{repo}/releases/latest，比较 tag 与 config.AppVersion；
//  2. 按当前 GOOS/GOARCH 选择发布资产，下载到可执行文件旁的 <exe>.new；
//  3. 下载 checksums.txt 并用 SHA-256 校验；
//  4. 备份旧二进制（Windows：重命名为 <exe>.old；Unix：复制一份）后原子替换；
//  5. 启动新进程（带 CCP_UPDATE_RESTART=1，让新进程在旧端口释放前重试监听），
//     关闭当前监听并退出；旧二进制在下次启动时清理。
//
// 环境变量（均可选）：
//
//	CC_UPDATE_DISABLE=1        关闭更新检查与自更新
//	CC_UPDATE_REPO             GitHub 仓库，默认 jgc9527/commandcode-proxy
//	CC_UPDATE_API_BASE         GitHub API 基址，默认 https://api.github.com（测试/镜像）
//	CC_UPDATE_INTERVAL_MS      旧版后台检查间隔（毫秒）；非空且可解析为非负整数时优先于配置 updateCheckIntervalHours；0 = 只按需检查
//	CC_UPDATE_INITIAL_DELAY_MS 后台首次检查延迟（毫秒），默认 8000（测试用）
//	CC_UPDATE_NO_RESTART=1     仅下载/校验/替换，不重启（测试用）
//	CCP_UPDATE_RESTART_MODE    重启方式：systemd（退出非零码交由 systemd 重启，安装脚本会设置）| spawn（默认）
//
// 后台策略由 config 字段 updateCheckIntervalHours / autoUpdate / updateSnoozeMinutes 控制
// （配置热更新后 admin 调用 Reconfigure 唤醒调度器并尝试自动更新）；自动更新成功后写入
// <CCP_ROOT>/update-state.json，供重启后的新进程向前端展示一次「已自动更新」提示。
package update

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"ccp-console/internal/config"
	"ccp-console/internal/logging"
)

const (
	defaultRepo    = "jgc9527/commandcode-proxy"
	defaultAPIBase = "https://api.github.com"
	maxNotesLen    = 8000
	maxDownload    = 200 << 20 // 200MB 上限，防止异常发布资产
)

type releaseAsset struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
	URL  string `json:"browser_download_url"`
}

type releaseResp struct {
	TagName     string         `json:"tag_name"`
	Name        string         `json:"name"`
	Body        string         `json:"body"`
	HTMLURL     string         `json:"html_url"`
	PublishedAt string         `json:"published_at"`
	Assets      []releaseAsset `json:"assets"`
}

// AutoUpdated 表示「已自动更新」提示标记（来自 <CCP_ROOT>/update-state.json）。
type AutoUpdated struct {
	Version string `json:"version"`
	At      int64  `json:"at"`
}

// Info 是更新检查结果（也是 GET /admin/api/update 的响应）。
type Info struct {
	CurrentVersion  string       `json:"currentVersion"`
	LatestVersion   string       `json:"latestVersion,omitempty"`
	UpdateAvailable bool         `json:"updateAvailable"`
	ReleaseName     string       `json:"releaseName,omitempty"`
	ReleaseURL      string       `json:"releaseUrl,omitempty"`
	Notes           string       `json:"notes,omitempty"`
	PublishedAt     string       `json:"publishedAt,omitempty"`
	CheckedAt       int64        `json:"checkedAt"`
	AssetName       string       `json:"assetName,omitempty"`
	AssetSize       int64        `json:"assetSize,omitempty"`
	Platform        string       `json:"platform"`
	CanApply        bool         `json:"canApply"`
	Disabled        bool         `json:"disabled"`
	Error           string       `json:"error,omitempty"`
	CheckIntervalMs int64        `json:"checkIntervalMs"`
	AutoUpdate      bool         `json:"autoUpdate"`
	SnoozeMinutes   int          `json:"snoozeMinutes"`
	AutoUpdated     *AutoUpdated `json:"autoUpdated,omitempty"`
	// Applying 表示当前有更新任务正在进行（下载/校验/替换/重启），前端据此显示进度而不是「立即更新」按钮。
	Applying bool `json:"applying,omitempty"`
}

// Status 是自更新进度（GET /admin/api/update/status）。
type Status struct {
	Phase         string `json:"phase"` // idle | downloading | verifying | applying | restarting | done | error
	Downloaded    int64  `json:"downloaded"`
	Total         int64  `json:"total"`
	TargetVersion string `json:"targetVersion,omitempty"`
	Error         string `json:"error,omitempty"`
	Auto          bool   `json:"auto,omitempty"`
}

type settings struct {
	disabled       bool
	repo           string
	apiBase        string
	initialDelayMs int64
	noRestart      bool
}

var (
	mu         sync.Mutex
	cfg        settings
	info       Info
	status     = Status{Phase: "idle"}
	checking   bool
	applying   bool
	restartFn  func(code int)
	httpClient = &http.Client{Timeout: 20 * time.Second}
	// downloadClient 用于下载发布资产（~20MB）：整体时限由 downloadFile 的 10 分钟 context 控制，
	// 不能复用 20 秒超时的 httpClient，否则慢速网络下下载会被截断为「下载失败：context deadline exceeded」。
	downloadClient   = &http.Client{}
	wakeCh           chan struct{}
	autoStateVersion string
	autoStateAt      int64
)

// SetRestartHook 注册重启回调（由 main 注入：记录退出码 code、刷盘并关闭监听；
// main 的 Serve 返回后按 code 退出进程）。
func SetRestartHook(fn func(code int)) {
	mu.Lock()
	restartFn = fn
	mu.Unlock()
}

func envBool(name string) bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(name)))
	return v == "1" || v == "true" || v == "yes"
}

func envInt64(name string, def int64) int64 {
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		return def
	}
	n, err := strconv.ParseInt(v, 10, 64)
	if err != nil || n < 0 {
		return def
	}
	return n
}

// Init 解析环境变量、清理上次更新残留、恢复持久化状态并启动后台检查调度器。
func Init() {
	cfg = settings{
		disabled:       envBool("CC_UPDATE_DISABLE"),
		repo:           strings.TrimSpace(os.Getenv("CC_UPDATE_REPO")),
		apiBase:        strings.TrimSpace(os.Getenv("CC_UPDATE_API_BASE")),
		initialDelayMs: envInt64("CC_UPDATE_INITIAL_DELAY_MS", 8000),
		noRestart:      envBool("CC_UPDATE_NO_RESTART"),
	}
	if cfg.repo == "" {
		cfg.repo = defaultRepo
	}
	if cfg.apiBase == "" {
		cfg.apiBase = defaultAPIBase
	}
	cfg.apiBase = strings.TrimRight(cfg.apiBase, "/")
	cleanupLeftovers()
	loadPersistedState()
	mu.Lock()
	info = Info{CurrentVersion: config.AppVersion, Platform: runtime.GOOS + "/" + runtime.GOARCH, Disabled: cfg.disabled}
	mu.Unlock()
	if cfg.disabled {
		logging.Log("info", "Auto update disabled", nil)
		return
	}
	// 即使当前检查间隔为 0 也启动调度器：间隔为 0 时阻塞在 wakeCh 上，
	// 之后通过配置开启间隔（Reconfigure 唤醒）即可生效。
	startScheduler()
}

// startScheduler 启动后台检查调度器：首次等待 initialDelayMs，之后按 effectiveIntervalMs() 周期检查；
// 间隔为 0 时阻塞等待 wakeCh（Reconfigure 唤醒后重新计算间隔）。
func startScheduler() {
	wake := make(chan struct{}, 1)
	mu.Lock()
	wakeCh = wake
	mu.Unlock()
	go func() {
		first := true
		for {
			iv := effectiveIntervalMs()
			if iv <= 0 {
				<-wake
				continue
			}
			wait := time.Duration(iv) * time.Millisecond
			if first {
				wait = time.Duration(cfg.initialDelayMs) * time.Millisecond
				first = false
			}
			timer := time.NewTimer(wait)
			select {
			case <-timer.C:
				Check(false)
				maybeAutoApply()
			case <-wake:
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
			}
		}
	}()
}

// effectiveIntervalMs 返回生效的后台检查间隔（毫秒）；0 = 关闭后台检查。
// 旧环境变量 CC_UPDATE_INTERVAL_MS 非空且可解析为非负整数时优先于配置。
func effectiveIntervalMs() int64 {
	if raw := strings.TrimSpace(os.Getenv("CC_UPDATE_INTERVAL_MS")); raw != "" {
		if n, err := strconv.ParseInt(raw, 10, 64); err == nil && n >= 0 {
			return n
		}
	}
	c := config.Get()
	if c == nil {
		return int64(6 * time.Hour / time.Millisecond)
	}
	return c.UpdateCheckIntervalMsEff
}

// effectiveSnoozeMinutes 返回生效的「稍后提醒」分钟数（默认 30）。
func effectiveSnoozeMinutes() int {
	c := config.Get()
	if c == nil || c.UpdateSnoozeMinutesEff <= 0 {
		return 30
	}
	return c.UpdateSnoozeMinutesEff
}

// autoUpdateEnabled 返回是否开启自动更新（CC_UPDATE_DISABLE 优先）。
func autoUpdateEnabled() bool {
	if cfg.disabled {
		return false
	}
	c := config.Get()
	return c != nil && c.AutoUpdate
}

// ── 持久化状态：<CCP_ROOT>/update-state.json（记录已自动更新到的版本，供重启后提示一次） ──

const stateFileName = "update-state.json"

type persistedState struct {
	AutoUpdatedVersion string `json:"autoUpdatedVersion,omitempty"`
	AutoUpdatedAt      int64  `json:"autoUpdatedAt,omitempty"`
}

func stateFilePath() string { return filepath.Join(config.RootDir(), stateFileName) }

// loadPersistedState 启动时读取 update-state.json；不存在/损坏忽略。
func loadPersistedState() {
	b, err := os.ReadFile(stateFilePath())
	if err != nil {
		return
	}
	var st persistedState
	if err := json.Unmarshal(b, &st); err != nil {
		return
	}
	mu.Lock()
	autoStateVersion = st.AutoUpdatedVersion
	autoStateAt = st.AutoUpdatedAt
	mu.Unlock()
}

// persistStateLocked 持 mu 时调用：原子写 update-state.json（tmp + rename）；错误只记告警。
func persistStateLocked() {
	st := persistedState{AutoUpdatedVersion: autoStateVersion, AutoUpdatedAt: autoStateAt}
	body, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return
	}
	body = append(body, '\n')
	path := stateFilePath()
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, body, 0644); err != nil {
		logging.Log("warn", "Failed to persist update state", map[string]any{"error": err.Error()})
		return
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		logging.Log("warn", "Failed to persist update state", map[string]any{"error": err.Error()})
	}
}

// setAutoState 记录已自动更新的版本与时间并持久化。
func setAutoState(version string, at int64) {
	mu.Lock()
	autoStateVersion = version
	autoStateAt = at
	persistStateLocked()
	mu.Unlock()
}

// getAutoState 读取当前持久化的「已自动更新」标记。
func getAutoState() (string, int64) {
	mu.Lock()
	defer mu.Unlock()
	return autoStateVersion, autoStateAt
}

// AckAutoUpdate 清除「已自动更新」提示标记（用户点「知道了」后调用）。
func AckAutoUpdate() {
	mu.Lock()
	if autoStateVersion != "" || autoStateAt != 0 {
		autoStateVersion = ""
		autoStateAt = 0
		persistStateLocked()
	}
	mu.Unlock()
}

// cleanupLeftovers 删除上次更新留下的 <exe>.old / <exe>.new。
func cleanupLeftovers() {
	exe, err := os.Executable()
	if err != nil {
		return
	}
	for _, p := range []string{exe + ".old", exe + ".new"} {
		if _, statErr := os.Stat(p); statErr == nil {
			if rmErr := os.Remove(p); rmErr == nil {
				logging.Log("info", "Removed update leftover", map[string]any{"path": filepath.Base(p)})
			}
		}
	}
}

// GetInfo 返回最近一次检查结果；force=true 或从未检查过时同步执行一次检查。
// 检查之后会尝试自动更新（开启 autoUpdate 且存在可应用的新版本时）。
func GetInfo(force bool) Info {
	mu.Lock()
	neverChecked := info.CheckedAt == 0
	mu.Unlock()
	if force || (neverChecked && !cfg.disabled) {
		Check(force)
		maybeAutoApply()
	}
	mu.Lock()
	defer mu.Unlock()
	out := info
	out.CheckIntervalMs = effectiveIntervalMs()
	out.AutoUpdate = autoUpdateEnabled()
	out.SnoozeMinutes = effectiveSnoozeMinutes()
	if autoStateVersion != "" {
		out.AutoUpdated = &AutoUpdated{Version: autoStateVersion, At: autoStateAt}
	}
	out.Applying = applying
	if cfg.disabled {
		out.Disabled = true
		out.CanApply = false
		out.AutoUpdate = false
	}
	return out
}

// Reconfigure 在配置热更新（autoUpdate / update* 字段）后调用：唤醒调度器重新计算间隔，并尝试自动更新。
func Reconfigure() {
	mu.Lock()
	disabled := cfg.disabled
	wake := wakeCh
	mu.Unlock()
	if disabled {
		return
	}
	if wake != nil {
		select {
		case wake <- struct{}{}:
		default:
		}
	}
	maybeAutoApply()
}

// maybeAutoApply 在开启自动更新且发现可应用的新版本时自动开始更新（同一版本不重复应用）。
func maybeAutoApply() {
	if !autoUpdateEnabled() {
		return
	}
	mu.Lock()
	if cfg.disabled || applying || !info.UpdateAvailable || !info.CanApply || info.LatestVersion == "" {
		mu.Unlock()
		return
	}
	target := info.LatestVersion
	if autoStateVersion != "" && compareVersion(target, autoStateVersion) <= 0 {
		mu.Unlock()
		return
	}
	mu.Unlock()
	if err := startApply(true); err != nil {
		if !errors.Is(err, ErrUpdateInProgress) {
			logging.Log("warn", "Auto update skipped", map[string]any{"version": target, "error": err.Error()})
		}
	} else {
		logging.Log("info", "Auto update started", map[string]any{"version": target})
	}
}

// Status 返回当前自更新进度。
func StatusNow() Status {
	mu.Lock()
	defer mu.Unlock()
	return status
}

// Check 检查 GitHub 最新 Release；force 仅用于日志区分（总是执行网络请求）。
func Check(force bool) {
	mu.Lock()
	if checking {
		mu.Unlock()
		return
	}
	if cfg.disabled {
		mu.Unlock()
		return
	}
	checking = true
	mu.Unlock()
	defer func() {
		mu.Lock()
		checking = false
		mu.Unlock()
	}()
	_ = force

	started := time.Now().UnixMilli()
	rel, err := fetchLatest()
	now := time.Now().UnixMilli()
	mu.Lock()
	defer mu.Unlock()
	info.CheckedAt = now
	if err != nil {
		info.Error = err.Error()
		info.UpdateAvailable = false
		info.CanApply = false
		logging.Log("warn", "Update check failed", map[string]any{"error": err.Error(), "ms": now - started})
		return
	}
	latest := normalizeVersion(rel.TagName)
	assetName := platformAssetName()
	var asset *releaseAsset
	var hasChecksums bool
	for i := range rel.Assets {
		if rel.Assets[i].Name == assetName {
			asset = &rel.Assets[i]
		}
		if rel.Assets[i].Name == "checksums.txt" {
			hasChecksums = true
		}
	}
	notes := rel.Body
	if len(notes) > maxNotesLen {
		notes = notes[:maxNotesLen] + "…"
	}
	info.LatestVersion = latest
	info.ReleaseName = rel.Name
	info.ReleaseURL = rel.HTMLURL
	info.Notes = notes
	info.PublishedAt = rel.PublishedAt
	info.Error = ""
	if asset != nil {
		info.AssetName = asset.Name
		info.AssetSize = asset.Size
	} else {
		info.AssetName = ""
		info.AssetSize = 0
	}
	info.UpdateAvailable = compareVersion(latest, config.AppVersion) > 0
	info.CanApply = info.UpdateAvailable && asset != nil && hasChecksums && assetName != ""
	if info.UpdateAvailable && asset == nil {
		info.Error = "最新版本没有适用于当前平台（" + info.Platform + "）的发布资产"
	}
	logging.Log("info", "Update check done", map[string]any{"current": config.AppVersion, "latest": latest, "available": info.UpdateAvailable, "ms": now - started})
}

func fetchLatest() (*releaseResp, error) {
	url := cfg.apiBase + "/repos/" + cfg.repo + "/releases/latest"
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "ccp-console-updater/"+config.AppVersion)
	resp, err := httpClient.Do(req)
	if err != nil {
		return nil, errors.New("无法连接 GitHub 检查更新：" + err.Error())
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("GitHub API 返回 HTTP %d", resp.StatusCode)
	}
	var rel releaseResp
	if err := json.Unmarshal(body, &rel); err != nil {
		return nil, errors.New("GitHub API 响应不是有效 JSON")
	}
	if strings.TrimSpace(rel.TagName) == "" {
		return nil, errors.New("GitHub Release 缺少 tag_name")
	}
	return &rel, nil
}

// ErrUpdateInProgress 表示已有更新任务（手动或自动）正在执行；调用方应接入现有任务的进度而不是报错。
var ErrUpdateInProgress = errors.New("已有更新任务在进行中")

// Apply 启动自更新（下载 → 校验 → 替换 → 重启），只在后台执行一次。
// 已有任务在进行中时返回 ErrUpdateInProgress（幂等，不启动第二个任务）。
func Apply() error { return startApply(false) }

// startApply 是 Apply / 自动更新的公共入口；auto 表示是否由自动更新触发（会写入 update-state.json）。
func startApply(auto bool) error {
	mu.Lock()
	neverChecked := info.CheckedAt == 0
	mu.Unlock()
	if neverChecked && !cfg.disabled {
		Check(false)
	}
	mu.Lock()
	defer mu.Unlock()
	if cfg.disabled {
		return errors.New("自更新已通过 CC_UPDATE_DISABLE 关闭")
	}
	if applying {
		return ErrUpdateInProgress
	}
	if !info.UpdateAvailable {
		return errors.New("当前没有可用的新版本")
	}
	if !info.CanApply || info.AssetName == "" {
		return errors.New("当前平台没有可用的发布资产或缺少 checksums.txt")
	}
	exe, err := executablePath()
	if err != nil {
		return errors.New("无法定位当前可执行文件：" + err.Error())
	}
	if err := checkInstallDirWritable(filepath.Dir(exe)); err != nil {
		return err
	}
	applying = true
	status = Status{Phase: "downloading", Total: info.AssetSize, TargetVersion: info.LatestVersion, Auto: auto}
	target := info.LatestVersion
	go runApply(target, auto)
	return nil
}

func setPhase(phase string, downloaded, total int64, errMsg string) {
	mu.Lock()
	status.Phase = phase
	if downloaded >= 0 {
		status.Downloaded = downloaded
	}
	if total > 0 {
		status.Total = total
	}
	status.Error = errMsg
	mu.Unlock()
}

func failUpdate(msg string) {
	mu.Lock()
	applying = false
	status.Phase = "error"
	status.Error = msg
	mu.Unlock()
	logging.Log("warn", "Self update failed", map[string]any{"error": msg})
}

func runApply(target string, auto bool) {
	// 兜底：任何未预期 panic 都要把 applying 复位并记录错误，避免后续更新永远提示「已有更新任务在进行中」。
	defer func() {
		if r := recover(); r != nil {
			failUpdate(fmt.Sprintf("更新过程发生内部错误：%v", r))
		}
	}()
	exe, err := executablePath()
	if err != nil {
		failUpdate("无法定位当前可执行文件：" + err.Error())
		return
	}
	installDir := filepath.Dir(exe)
	if err := checkInstallDirWritable(installDir); err != nil {
		failUpdate(err.Error())
		return
	}
	newPath := exe + ".new"
	oldPath := exe + ".old"
	_ = os.Remove(newPath)

	rel, err := fetchLatest()
	if err != nil {
		failUpdate(err.Error())
		return
	}
	assetName := platformAssetName()
	var assetURL, checksumsURL string
	var assetSize int64
	for i := range rel.Assets {
		if rel.Assets[i].Name == assetName {
			assetURL, assetSize = rel.Assets[i].URL, rel.Assets[i].Size
		}
		if rel.Assets[i].Name == "checksums.txt" {
			checksumsURL = rel.Assets[i].URL
		}
	}
	if assetURL == "" || checksumsURL == "" {
		failUpdate("发布资产不完整（缺少 " + assetName + " 或 checksums.txt）")
		return
	}
	if assetSize > maxDownload {
		failUpdate("发布资产体积异常，已拒绝下载")
		return
	}
	if err := downloadFile(assetURL, newPath, assetSize); err != nil {
		_ = os.Remove(newPath)
		if isFsWriteError(err) {
			failUpdate("下载失败：" + explainInstallDirError(installDir, err).Error())
		} else {
			failUpdate("下载失败：" + err.Error())
		}
		return
	}
	setPhase("verifying", -1, assetSize, "")
	expected, err := fetchChecksum(checksumsURL, assetName)
	if err != nil {
		_ = os.Remove(newPath)
		failUpdate(err.Error())
		return
	}
	actual, err := fileSHA256(newPath)
	if err != nil {
		_ = os.Remove(newPath)
		failUpdate("读取下载文件失败：" + err.Error())
		return
	}
	if !strings.EqualFold(expected, actual) {
		_ = os.Remove(newPath)
		failUpdate("SHA-256 校验失败（期望 " + shortHash(expected) + "，实际 " + shortHash(actual) + "）")
		return
	}
	setPhase("applying", -1, assetSize, "")
	if err := swapBinary(exe, newPath, oldPath); err != nil {
		_ = os.Remove(newPath)
		if isFsWriteError(err) {
			failUpdate("替换可执行文件失败：" + explainInstallDirError(installDir, err).Error())
		} else {
			failUpdate("替换可执行文件失败：" + err.Error())
		}
		return
	}
	// 替换成功后记录「已自动更新」标记（持久化到 update-state.json），供重启后的新进程提示用户；
	// 重启成功后不清除（新进程 Init 时读取）。
	prevVer, prevAt := getAutoState()
	if auto {
		setAutoState(target, time.Now().UnixMilli())
	}
	if cfg.noRestart {
		mu.Lock()
		applying = false
		status.Phase = "done"
		status.Downloaded = assetSize
		mu.Unlock()
		logging.Log("info", "Self update applied (restart skipped by CC_UPDATE_NO_RESTART)", map[string]any{"version": target})
		return
	}
	setPhase("restarting", assetSize, assetSize, "")
	if restartMode() == "systemd" {
		// systemd 服务由 Restart=always 托管：直接退出非零码，由 systemd 拉起新二进制。
		// 自行 spawn 的子进程仍留在服务 cgroup 内，会随主进程退出被 systemd 清理。
		logging.Log("info", "Self update applied, exiting for systemd restart", map[string]any{"version": target})
		shutdownAndExit(1)
	}
	if err := spawnRestarted(exe); err != nil {
		restoreBinary(exe, oldPath)
		if auto {
			setAutoState(prevVer, prevAt)
		}
		failUpdate("启动新版本失败：" + err.Error())
		return
	}
	logging.Log("info", "Self update applied, restarting", map[string]any{"version": target})
	shutdownAndExit(0)
}

// shutdownAndExit 关闭当前监听并刷盘后退出；code=1 用于通知 systemd 重启服务。
// hook 完成刷盘与关闭监听后通知 main 以 code 退出；这里的 os.Exit(code) 只是兜底
// （hook 未注册或 main 未能接管时）。
func shutdownAndExit(code int) {
	mu.Lock()
	hook := restartFn
	mu.Unlock()
	time.Sleep(300 * time.Millisecond)
	if hook != nil {
		hook(code)
		time.Sleep(5 * time.Second)
	}
	os.Exit(code)
}

func swapBinary(exe, newPath, oldPath string) error {
	if runtime.GOOS == "windows" {
		_ = os.Remove(oldPath)
		if err := os.Rename(exe, oldPath); err != nil {
			return err
		}
		if err := os.Rename(newPath, exe); err != nil {
			_ = os.Rename(oldPath, exe)
			return err
		}
		return nil
	}
	if err := os.Chmod(newPath, 0o755); err != nil {
		return err
	}
	// Unix：先备份旧二进制，再原子替换（运行中的进程持有旧 inode，不受影响）
	if err := copyFile(exe, oldPath, 0o755); err != nil {
		return err
	}
	if err := os.Rename(newPath, exe); err != nil {
		_ = os.Remove(oldPath)
		return err
	}
	return nil
}

func restoreBinary(exe, oldPath string) {
	if _, err := os.Stat(oldPath); err != nil {
		return
	}
	if runtime.GOOS == "windows" {
		_ = os.Remove(exe)
		_ = os.Rename(oldPath, exe)
		return
	}
	_ = copyFile(oldPath, exe, 0o755)
	_ = os.Remove(oldPath)
}

func spawnRestarted(exe string) error {
	cmd := exec.Command(exe, os.Args[1:]...)
	env := append([]string{}, os.Environ()...)
	env = append(env, "CCP_UPDATE_RESTART=1")
	cmd.Env = env
	if wd, err := os.Getwd(); err == nil {
		cmd.Dir = wd
	}
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	return cmd.Start()
}

func downloadFile(url, dest string, total int64) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "ccp-console-updater/"+config.AppVersion)
	resp, err := downloadClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	if total <= 0 && resp.ContentLength > 0 {
		total = resp.ContentLength
		mu.Lock()
		status.Total = total
		mu.Unlock()
	}
	f, err := os.OpenFile(dest, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o755)
	if err != nil {
		return err
	}
	defer f.Close()
	var written int64
	buf := make([]byte, 64*1024)
	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			written += int64(n)
			if written > maxDownload {
				return errors.New("下载体积超过上限")
			}
			if _, wErr := f.Write(buf[:n]); wErr != nil {
				return wErr
			}
			mu.Lock()
			status.Downloaded = written
			mu.Unlock()
		}
		if readErr != nil {
			if readErr == io.EOF {
				break
			}
			return readErr
		}
	}
	if err := f.Sync(); err != nil {
		return err
	}
	return nil
}

func fetchChecksum(url, wanted string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", url, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "ccp-console-updater/"+config.AppVersion)
	resp, err := httpClient.Do(req)
	if err != nil {
		return "", errors.New("下载 checksums.txt 失败：" + err.Error())
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return "", fmt.Errorf("checksums.txt 返回 HTTP %d", resp.StatusCode)
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	sc := bufio.NewScanner(strings.NewReader(string(body)))
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 2 {
			continue
		}
		name := strings.TrimPrefix(fields[len(fields)-1], "*")
		if name == wanted {
			return fields[0], nil
		}
	}
	return "", errors.New("checksums.txt 中没有 " + wanted + " 的校验值")
}

func fileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func shortHash(h string) string {
	if len(h) > 12 {
		return h[:12]
	}
	return h
}

func copyFile(src, dst string, mode os.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, mode)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	if err := out.Sync(); err != nil {
		out.Close()
		return err
	}
	return out.Close()
}

func platformAssetName() string {
	switch runtime.GOOS + "/" + runtime.GOARCH {
	case "windows/amd64":
		return "ccp-console-windows-x64.exe"
	case "linux/amd64":
		return "ccp-console-linux-x64"
	case "linux/arm64":
		return "ccp-console-linux-arm64"
	case "darwin/arm64":
		return "ccp-console-darwin-arm64"
	}
	return ""
}

func normalizeVersion(v string) string {
	return strings.TrimPrefix(strings.TrimSpace(v), "v")
}

// compareVersion 比较两段版本号（忽略预发布后缀），返回 -1/0/1。
func compareVersion(a, b string) int {
	pa := versionParts(a)
	pb := versionParts(b)
	n := len(pa)
	if len(pb) > n {
		n = len(pb)
	}
	for i := 0; i < n; i++ {
		var x, y int
		if i < len(pa) {
			x = pa[i]
		}
		if i < len(pb) {
			y = pb[i]
		}
		if x < y {
			return -1
		}
		if x > y {
			return 1
		}
	}
	return 0
}

func versionParts(v string) []int {
	v = normalizeVersion(v)
	if i := strings.IndexAny(v, "-+"); i >= 0 {
		v = v[:i]
	}
	out := []int{}
	for _, part := range strings.Split(v, ".") {
		n, err := strconv.Atoi(strings.TrimSpace(part))
		if err != nil {
			n = 0
		}
		out = append(out, n)
	}
	return out
}

// update.go：自更新管理面 API（检查 / 应用 / 进度）。
package admin

import (
	"net/http"

	"ccp-console/internal/httpx"
	"ccp-console/internal/update"
)

// handleUpdateInfo GET /admin/api/update[?refresh=1]
func handleUpdateInfo(w http.ResponseWriter, r *http.Request) {
	force := r.URL.Query().Get("refresh") == "1" || r.URL.Query().Get("refresh") == "true"
	httpx.SendJSON(w, 200, update.GetInfo(force))
}

// handleUpdateApply POST /admin/api/update/apply
func handleUpdateApply(w http.ResponseWriter, r *http.Request) {
	if err := update.Apply(); err != nil {
		httpx.SendJSON(w, 400, map[string]any{"error": err.Error()})
		return
	}
	httpx.SendJSON(w, 200, map[string]any{"ok": true, "targetVersion": update.StatusNow().TargetVersion})
}

// handleUpdateStatus GET /admin/api/update/status
func handleUpdateStatus(w http.ResponseWriter, r *http.Request) {
	httpx.SendJSON(w, 200, update.StatusNow())
}

// handleUpdateAck POST /admin/api/update/ack：清除「已自动更新」提示标记（用户点「知道了」后调用）。
func handleUpdateAck(w http.ResponseWriter, r *http.Request) {
	update.AckAutoUpdate()
	httpx.SendJSON(w, 200, map[string]any{"ok": true})
}

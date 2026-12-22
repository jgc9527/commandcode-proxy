// update.go：自更新管理面 API（检查 / 应用 / 进度）。
package admin

import (
	"errors"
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
// 幂等：若已有更新任务在进行（例如开启自动更新后由后台检查触发），返回 200 {ok:true, alreadyRunning:true}，
// 前端据此附着到该任务并显示进度，而不是弹出「已有更新任务在进行中」的错误。
func handleUpdateApply(w http.ResponseWriter, r *http.Request) {
	if err := update.Apply(); err != nil {
		if errors.Is(err, update.ErrUpdateInProgress) {
			st := update.StatusNow()
			httpx.SendJSON(w, 200, map[string]any{"ok": true, "alreadyRunning": true, "targetVersion": st.TargetVersion})
			return
		}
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

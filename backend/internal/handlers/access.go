// access.go：代理访问密钥（sk-ccp-…）的鉴权入口与协议错误输出。
//
// /v1/* 请求在进入协议 handler 之前先经过 GuardAccess：
//   - 携带 sk-ccp-… → 校验撤销状态、配额（请求数 / token）、RPM，记录客户端 IP 与请求计数，
//     上游改用它代表的 Command Code 账号密钥（config.apiKey）；
//   - 携带 user_…   → 透传（config.requireAccessKey=true 时拒绝）；
//   - 未携带       → 回退 config.apiKey（config.requireAccessKey=true 时拒绝）。
package handlers

import (
	"encoding/json"
	"io"
	"net/http"

	"ccp-console/internal/config"
	"ccp-console/internal/httpx"
	"ccp-console/internal/proxykeys"
	"ccp-console/internal/telemetry"
)

// GuardAccess 解析请求凭据并完成访问密钥校验；失败时直接写出协议对应的错误响应。
func GuardAccess(w http.ResponseWriter, r *http.Request, protocol string) (*http.Request, bool) {
	cfg := config.Get()
	res := proxykeys.Authorize(r, cfg.APIKey, cfg.RequireAccessKey)
	if res.Error != nil {
		// 鉴权失败的请求不进 WrapHandler：在这里把请求体（有界）、密钥明文与错误响应补进遥测。
		var raw []byte
		bodyLimit := telemetry.BodyCaptureLimit()
		if r.Body != nil {
			raw, _ = io.ReadAll(io.LimitReader(r.Body, int64(bodyLimit)+1))
		}
		trunc := false
		if len(raw) > bodyLimit {
			raw = raw[:bodyLimit]
			trunc = true
		}
		body := accessErrorBody(protocol, res.Error)
		recordAccessDenied(protocol, res.Error, proxykeys.TokenFromRequest(r), raw, trunc, body)
		writeAccessError(w, res.Error, body)
		return r, false
	}
	r = httpx.WithCCKey(r, res.CCKey)
	if res.Access != nil {
		r = proxykeys.WithAccess(r, res.Access)
	}
	return r, true
}

func recordAccessDenied(protocol string, e *proxykeys.AuthError, apiKey string, reqBody []byte, reqTrunc bool, respBody []byte) {
	outcome := "error"
	if e.Status == 429 {
		outcome = "rate_limited"
	}
	// 鉴权失败的请求同样记下模型 / 流式标记（请求体完整时才能解析）。
	model := ""
	stream := false
	if !reqTrunc {
		var parsed map[string]any
		if json.Unmarshal(reqBody, &parsed) == nil {
			if m, ok := parsed["model"].(string); ok {
				model = m
			}
			if s, ok := parsed["stream"].(bool); ok {
				stream = s
			}
		}
	}
	telemetry.RecordRequest(telemetry.Incoming{
		Protocol: protocol, Model: model, Stream: stream, Status: e.Status, Outcome: outcome, ErrorType: e.Code, LatencyMs: 0,
		APIKey: apiKey, BytesIn: len(reqBody), BytesOut: len(respBody),
		RequestBody: string(reqBody), RequestBodyTruncated: reqTrunc,
		ResponseBody: string(respBody), ResponseBodyTruncated: len(respBody) > telemetry.BodyCaptureLimit(),
	})
}

// accessErrorBody 按协议构造鉴权失败的错误响应体（Anthropic /v1/messages 用 Anthropic 形状，其余用 OpenAI 形状）。
func accessErrorBody(protocol string, e *proxykeys.AuthError) []byte {
	var body map[string]any
	if protocol == "messages" {
		errType := e.Type
		if errType == "authentication_error" || errType == "permission_error" || errType == "rate_limit_error" || errType == "invalid_request_error" {
			// 保持 Anthropic 的既有类型
		} else {
			errType = "api_error"
		}
		errObj := map[string]any{"type": errType, "message": e.Message}
		if e.Code != "" {
			errObj["code"] = e.Code
		}
		body = map[string]any{"type": "error", "error": errObj}
	} else {
		errObj := map[string]any{"message": e.Message, "type": e.Type}
		if e.Code != "" {
			errObj["code"] = e.Code
		}
		body = map[string]any{"error": errObj}
	}
	if e.RetryAfter > 0 {
		body["retry_after"] = e.RetryAfter
	}
	b, _ := json.Marshal(body)
	return b
}

// writeAccessError 写出鉴权失败的 JSON 错误响应。
func writeAccessError(w http.ResponseWriter, e *proxykeys.AuthError, body []byte) {
	if e.RetryAfter > 0 {
		w.Header().Set("Retry-After", itoa(e.RetryAfter))
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(e.Status)
	_, _ = w.Write(body)
}

// DenyModel 写「模型不在访问密钥白名单内」的协议错误。
func DenyModel(c *Ctx, protocol, model string) {
	msg := "Model " + model + " is not allowed for this access key"
	switch protocol {
	case "messages":
		sendAnthropicError(c, 403, "permission_error", msg, 0, false, nil)
	case "responses":
		sendResponsesError(c, 403, "permission_error", msg, 0, false, map[string]any{"code": "model_not_allowed"})
	default:
		c.SendJSON(403, map[string]any{"error": map[string]any{"message": msg, "type": "permission_error", "code": "model_not_allowed"}})
	}
}

// AccessKeyID 返回本次请求所用的访问密钥 ID（未使用时为空）。
func AccessKeyID(r *http.Request) string {
	if a := proxykeys.FromRequest(r); a != nil {
		return a.ID
	}
	return ""
}

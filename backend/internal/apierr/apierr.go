// Package apierr 对应 errors.mjs：CC 状态码 → 下游协议错误；流内 error 事件映射；可重试判定。
package apierr

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"ccp-console/internal/logging"
)

var retryableRe = regexp.MustCompile(`(?i)terminated|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|UND_ERR_SOCKET|socket hang up|other side closed|fetch failed|unexpected EOF|use of closed network connection|connection reset by peer|broken pipe|EOF`)
var idleRe = regexp.MustCompile(`STREAM_IDLE_TIMEOUT`)

// IsRetryableUpstreamError 区分「传输层闪断」（可安全重试）与「语义错误」（不可重试）。
func IsRetryableUpstreamError(err error) bool {
	if err == nil {
		return false
	}
	blob := err.Error()
	if idleRe.MatchString(blob) {
		return false
	}
	return retryableRe.MatchString(blob)
}

// StatusMapping 是 CC_STATUS_MAP 的一项。
type StatusMapping struct {
	Status int
	Type   string
}

// StatusMap 是 CC 状态码 → 下游协议错误映射表。
var StatusMap = map[int]StatusMapping{
	400: {400, "invalid_request_error"},
	401: {401, "authentication_error"},
	402: {429, "rate_limit_error"},
	403: {401, "authentication_error"},
	404: {404, "not_found"},
	422: {400, "invalid_request_error"},
	429: {429, "rate_limit_error"},
	500: {502, "upstream_error"},
	502: {502, "upstream_error"},
	503: {503, "temporarily_unavailable"},
}

// Mapped 是映射结果。
type Mapped struct {
	Status         int
	Code           string
	MinVersion     string
	Docs           string
	ReportedStatus *int
	Body           map[string]any
	RetryAfter     int
}

// MapCcError 对应 mapCcError。
func MapCcError(ccStatus int, ccBody string) Mapped {
	mapped, ok := StatusMap[ccStatus]
	if !ok {
		mapped = StatusMapping{502, "upstream_error"}
	}
	message := fmt.Sprintf("CC API error (%d)", ccStatus)
	code := ""
	minVersion := ""
	docs := ""
	if ccBody != "" {
		var parsed map[string]any
		if err := json.Unmarshal([]byte(ccBody), &parsed); err == nil && parsed != nil {
			if m := strField(parsed, "message"); m != "" {
				message = m
			}
			if e, ok := parsed["error"].(map[string]any); ok {
				if m := strField(e, "message"); m != "" {
					message = m
				}
				code = strField(e, "code")
				minVersion = strField(e, "minVersion")
				docs = strField(e, "docs")
			}
			if code == "" {
				code = strField(parsed, "code")
			}
			if minVersion == "" {
				minVersion = strField(parsed, "minVersion")
			}
			if docs == "" {
				docs = strField(parsed, "docs")
			}
		} else {
			if len(ccBody) > 200 {
				message = ccBody[:200]
			} else if ccBody != "" {
				message = ccBody
			}
		}
	}

	if ccStatus == 403 && code == "upgrade_required" {
		errObj := map[string]any{"message": message, "type": "upgrade_required", "code": code}
		if minVersion != "" {
			errObj["minVersion"] = minVersion
		}
		if docs != "" {
			errObj["docs"] = docs
		}
		return Mapped{Status: 403, Code: code, MinVersion: minVersion, Docs: docs, Body: map[string]any{"error": errObj}}
	}

	if ccStatus == 429 {
		errObj := map[string]any{"message": message, "type": "rate_limit_error"}
		if code != "" {
			errObj["code"] = code
		}
		return Mapped{Status: 429, Code: code, RetryAfter: 30, Body: map[string]any{"error": errObj, "retry_after": 30}}
	}

	errObj := map[string]any{"message": message, "type": mapped.Type}
	if code != "" {
		errObj["code"] = code
	}
	return Mapped{Status: mapped.Status, Code: code, Body: map[string]any{"error": errObj}}
}

var statusPrefixRe = regexp.MustCompile(`^<(\d{3})>`)

// MapCcEventError 对应 mapCcEventError（流内 error 事件）。
func MapCcEventError(event map[string]any) Mapped {
	errObj, _ := event["error"].(map[string]any)
	message := strField(errObj, "message")
	if message == "" {
		message = strField(event, "message")
	}
	if message == "" {
		message = "Unknown CC error"
	}
	code := strField(errObj, "code")
	if code == "" {
		code = strField(event, "code")
	}
	minVersion := strField(errObj, "minVersion")
	if minVersion == "" {
		minVersion = strField(event, "minVersion")
	}
	docs := strField(errObj, "docs")
	if docs == "" {
		docs = strField(event, "docs")
	}

	var reported *int
	if m := statusPrefixRe.FindStringSubmatch(message); m != nil {
		if n, err := strconv.Atoi(m[1]); err == nil {
			reported = &n
		}
	} else if errObj != nil {
		if sc, ok := errObj["statusCode"]; ok {
			if f, ok := sc.(float64); ok && f == float64(int(f)) {
				n := int(f)
				reported = &n
			}
		}
	}
	ccStatus := 502
	if reported != nil {
		ccStatus = *reported
	}
	mapped, ok := StatusMap[ccStatus]
	if !ok {
		mapped = StatusMapping{502, "upstream_error"}
	}

	if ccStatus == 403 && code == "upgrade_required" {
		e := map[string]any{"message": message, "type": "upgrade_required", "code": code}
		if minVersion != "" {
			e["minVersion"] = minVersion
		}
		if docs != "" {
			e["docs"] = docs
		}
		return Mapped{Status: 403, Code: code, MinVersion: minVersion, Docs: docs, ReportedStatus: reported, Body: map[string]any{"error": e}}
	}
	if mapped.Status == 429 {
		e := map[string]any{"message": message, "type": "rate_limit_error"}
		if code != "" {
			e["code"] = code
		}
		return Mapped{Status: 429, Code: code, ReportedStatus: reported, RetryAfter: 30, Body: map[string]any{"error": e, "retry_after": 30}}
	}
	e := map[string]any{"message": message, "type": mapped.Type}
	if code != "" {
		e["code"] = code
	}
	return Mapped{Status: mapped.Status, Code: code, ReportedStatus: reported, Body: map[string]any{"error": e}}
}

func strField(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	if v, ok := m[key]; ok {
		if s, ok := v.(string); ok {
			return s
		}
		if v != nil {
			return fmt.Sprint(v)
		}
	}
	return ""
}

// LogEventError 记录流内错误日志（与 Node 的 log 调用对齐）。
func LogEventError(m Mapped, msg string, retryable any) {
	data := map[string]any{"message": msg, "upstreamStatus": m.ReportedStatus, "code": nilIfEmpty(m.Code), "mappedTo": m.Status}
	if retryable != nil {
		data["upstreamRetryable"] = retryable
	}
	logging.Log("warn", "CC stream error", data)
}

func nilIfEmpty(s string) any {
	if s == "" {
		return nil
	}
	return s
}

// TrimSpaceAll 只是 strings.TrimSpace 的别名（避免未用 import）。
var _ = strings.TrimSpace

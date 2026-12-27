// Package agentkeys：Agent 专属访问密钥（sk-agt-… / agk_…）。
//
// 与代理访问密钥（sk-ccp-…）完全独立：
//   - 服务端只保存 SHA-256 哈希与掩码，完整密钥仅在创建/轮换时返回一次；
//   - 权限由「资源权限 + 数据范围 + 配额/RPM 限制」组成；
//   - 数据持久化在 <root>/agent-keys.json（原子写 + .bak，用量计数写入去抖 1.5s）。
package agentkeys

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"
	"unicode/utf8"

	"ccp-console/internal/config"
)

// KeyPrefix 是 Agent 专属密钥的固定前缀。
const KeyPrefix = "sk-agt-"

// IDPrefix 是 Agent 密钥 ID 的固定前缀。
const IDPrefix = "agk_"

// 资源标识常量。
const (
	ResProject  = "project"
	ResAccount  = "account"
	ResModels   = "models"
	ResConfig   = "config"
	ResLogs     = "logs"
	ResRequests = "requests"
	ResAudit    = "audit"
)

// AllResources 是所有可授权的资源标识。
var AllResources = []string{ResProject, ResAccount, ResModels, ResConfig, ResLogs, ResRequests, ResAudit}

// AllAccountFields 是账号资源可授权返回的字段集合。
var AllAccountFields = []string{"basic", "plan", "credits", "usage", "todayUsage"}

// AllLogLevels 是日志资源可授权的最低日志级别集合。
var AllLogLevels = []string{"debug", "info", "warn", "error"}

// defaultKeyName 是未填写名称时使用的默认名称。
const defaultKeyName = "未命名 Agent 密钥"

// maxNameRunes 是密钥名称允许的最大字符数。
const maxNameRunes = 64

// maxRowsLimit 是数据范围 maxRows 允许的最大值。
const maxRowsLimit = 500

// ResourcePerm 是单个资源的读写权限。
type ResourcePerm struct {
	Read  bool `json:"read"`
	Write bool `json:"write,omitempty"`
}

// DataScope 是密钥的数据范围限制。
type DataScope struct {
	Projects      []string `json:"projects,omitempty"`
	AccountFields []string `json:"accountFields,omitempty"`
	ConfigKeys    []string `json:"configKeys,omitempty"`
	LogLevels     []string `json:"logLevels,omitempty"`
	IncludeBodies bool     `json:"includeBodies,omitempty"`
	MaxRows       int      `json:"maxRows,omitempty"`
}

// Permissions 是密钥的完整权限描述。
type Permissions struct {
	Resources map[string]ResourcePerm `json:"resources"`
	Data      DataScope               `json:"data"`
}

// Limits 是密钥的配额与速率限制（0 表示不限）。
type Limits struct {
	Period      string `json:"period"` // total（默认）| daily | monthly
	MaxRequests int64  `json:"maxRequests"`
	RPM         int    `json:"rpm"`
}

// Usage 是当前周期内的累计用量。
type Usage struct {
	Window   string `json:"window"`
	Requests int64  `json:"requests"`
}

// IPUse 是一条客户端 IP 使用记录。
type IPUse struct {
	IP    string `json:"ip"`
	Count int64  `json:"count"`
	First int64  `json:"first"`
	Last  int64  `json:"last"`
}

// View 对外安全视图（绝不含 Hash 与完整密钥）。
type View struct {
	ID          string      `json:"id"`
	Name        string      `json:"name"`
	Mask        string      `json:"mask"`
	CreatedAt   int64       `json:"createdAt"`
	UpdatedAt   int64       `json:"updatedAt"`
	RevokedAt   int64       `json:"revokedAt,omitempty"`
	Permissions Permissions `json:"permissions"`
	Limits      Limits      `json:"limits"`
	Usage       Usage       `json:"usage"`
	LastUsedAt  int64       `json:"lastUsedAt,omitempty"`
	LastIP      string      `json:"lastIP,omitempty"`
	IPs         []IPUse     `json:"ips,omitempty"`
}

// Access 是鉴权通过后挂到请求上的密钥快照（只读）。
type Access struct {
	KeyID       string
	Name        string
	Mask        string
	Permissions Permissions
	Limits      Limits
}

// AuthError 是鉴权/限流失败的描述。
type AuthError struct {
	Status     int
	Type       string
	Code       string
	Message    string
	RetryAfter int
}

// ErrNotFound 表示目标 Agent 密钥不存在。
var ErrNotFound = errors.New("agent key not found")

// ValidationError 表示参数校验失败（admin 层映射为 400）。
type ValidationError struct {
	Message string
}

// Error 返回校验失败的中文说明。
func (e *ValidationError) Error() string { return e.Message }

// containsString 判断字符串切片中是否包含指定值。
func containsString(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

// normalizeName 归一化密钥名称：trim 后为空使用默认名，超过 64 字符返回校验错误。
func normalizeName(raw string) (string, error) {
	nm := strings.TrimSpace(raw)
	if utf8.RuneCountInString(nm) > maxNameRunes {
		return "", &ValidationError{Message: fmt.Sprintf("名称最多 %d 个字符", maxNameRunes)}
	}
	if nm == "" {
		nm = defaultKeyName
	}
	return nm, nil
}

// NormalizePermissions 校验并归一化权限：资源白名单、仅 config 可写、数据范围取值合法并去重。
func NormalizePermissions(p Permissions) (Permissions, error) {
	out := Permissions{Resources: make(map[string]ResourcePerm, len(p.Resources))}
	// 资源权限：未知资源报错；write 仅允许出现在 config。
	for res, rp := range p.Resources {
		key := strings.TrimSpace(res)
		if !containsString(AllResources, key) {
			return Permissions{}, &ValidationError{Message: fmt.Sprintf("未知资源：%s（可选：%s）", res, strings.Join(AllResources, " / "))}
		}
		if rp.Write && key != ResConfig {
			return Permissions{}, &ValidationError{Message: fmt.Sprintf("资源 %s 不支持写权限（仅 config 可写）", key)}
		}
		prev, exists := out.Resources[key]
		if exists {
			// 同一资源重复出现时合并权限。
			out.Resources[key] = ResourcePerm{Read: prev.Read || rp.Read, Write: (prev.Write || rp.Write) && key == ResConfig}
			continue
		}
		out.Resources[key] = ResourcePerm{Read: rp.Read, Write: rp.Write && key == ResConfig}
	}

	data := DataScope{
		IncludeBodies: p.Data.IncludeBodies,
		MaxRows:       p.Data.MaxRows,
	}

	// 项目范围：trim 后非空，允许 * 或 slug，去重保序。
	if len(p.Data.Projects) > 0 {
		seen := map[string]bool{}
		list := make([]string, 0, len(p.Data.Projects))
		for _, raw := range p.Data.Projects {
			v := strings.TrimSpace(raw)
			if v == "" || seen[v] {
				continue
			}
			seen[v] = true
			list = append(list, v)
		}
		if len(list) > 0 {
			data.Projects = list
		}
	}

	// 账号字段：必须在 AllAccountFields 内并去重保序。
	if len(p.Data.AccountFields) > 0 {
		seen := map[string]bool{}
		list := make([]string, 0, len(p.Data.AccountFields))
		for _, raw := range p.Data.AccountFields {
			v := strings.TrimSpace(raw)
			if v == "" || seen[v] {
				continue
			}
			if !containsString(AllAccountFields, v) {
				return Permissions{}, &ValidationError{Message: fmt.Sprintf("未知账号字段：%s（可选：%s）", raw, strings.Join(AllAccountFields, " / "))}
			}
			seen[v] = true
			list = append(list, v)
		}
		if len(list) > 0 {
			data.AccountFields = list
		}
	}

	// 日志级别：必须在 AllLogLevels 内并去重保序。
	if len(p.Data.LogLevels) > 0 {
		seen := map[string]bool{}
		list := make([]string, 0, len(p.Data.LogLevels))
		for _, raw := range p.Data.LogLevels {
			v := strings.TrimSpace(raw)
			if v == "" || seen[v] {
				continue
			}
			if !containsString(AllLogLevels, v) {
				return Permissions{}, &ValidationError{Message: fmt.Sprintf("未知日志级别：%s（可选：%s）", raw, strings.Join(AllLogLevels, " / "))}
			}
			seen[v] = true
			list = append(list, v)
		}
		if len(list) > 0 {
			data.LogLevels = list
		}
	}

	// 配置键：trim 后非空、去重，且必须存在于当前 config.Snapshot()["values"] 中（adminToken 不在其中）。
	if len(p.Data.ConfigKeys) > 0 {
		var values map[string]any
		if config.Get() != nil {
			if snap := config.Snapshot(); snap != nil {
				values, _ = snap["values"].(map[string]any)
			}
		}
		seen := map[string]bool{}
		list := make([]string, 0, len(p.Data.ConfigKeys))
		for _, raw := range p.Data.ConfigKeys {
			v := strings.TrimSpace(raw)
			if v == "" || seen[v] {
				continue
			}
			if values == nil {
				return Permissions{}, &ValidationError{Message: "配置尚未初始化，无法校验 configKeys"}
			}
			if _, ok := values[v]; !ok {
				return Permissions{}, &ValidationError{Message: fmt.Sprintf("未知配置键：%s", v)}
			}
			seen[v] = true
			list = append(list, v)
		}
		if len(list) > 0 {
			data.ConfigKeys = list
		}
	}

	// 行数上限：0（默认）或 1..500。
	if data.MaxRows < 0 || data.MaxRows > maxRowsLimit {
		return Permissions{}, &ValidationError{Message: fmt.Sprintf("data.maxRows 必须为 0（默认）或 1..%d", maxRowsLimit)}
	}

	out.Data = data
	return out, nil
}

// NormalizeLimits 校验并归一化配额/限流设置：period 空归一化为 total，其余取值必须合法。
func NormalizeLimits(l Limits) (Limits, error) {
	switch strings.ToLower(strings.TrimSpace(l.Period)) {
	case "", "total":
		l.Period = "total"
	case "daily":
		l.Period = "daily"
	case "monthly":
		l.Period = "monthly"
	default:
		return Limits{}, &ValidationError{Message: "limits.period 只支持 total / daily / monthly"}
	}
	if l.MaxRequests < 0 {
		return Limits{}, &ValidationError{Message: "limits.maxRequests 不能为负"}
	}
	if l.RPM < 0 || l.RPM > 100000 {
		return Limits{}, &ValidationError{Message: "limits.rpm 必须在 0..100000 之间"}
	}
	return l, nil
}

// clonePermissions 深拷贝权限结构，避免调用方修改内部状态。
func clonePermissions(p Permissions) Permissions {
	out := Permissions{
		Resources: make(map[string]ResourcePerm, len(p.Resources)),
		Data: DataScope{
			IncludeBodies: p.Data.IncludeBodies,
			MaxRows:       p.Data.MaxRows,
		},
	}
	for k, v := range p.Resources {
		out.Resources[k] = v
	}
	if len(p.Data.Projects) > 0 {
		out.Data.Projects = append([]string(nil), p.Data.Projects...)
	}
	if len(p.Data.AccountFields) > 0 {
		out.Data.AccountFields = append([]string(nil), p.Data.AccountFields...)
	}
	if len(p.Data.ConfigKeys) > 0 {
		out.Data.ConfigKeys = append([]string(nil), p.Data.ConfigKeys...)
	}
	if len(p.Data.LogLevels) > 0 {
		out.Data.LogLevels = append([]string(nil), p.Data.LogLevels...)
	}
	return out
}

// TokenFromRequest 取出请求携带的凭据：Authorization: Bearer <token> 优先，其次 x-api-key。
func TokenFromRequest(r *http.Request) string {
	if r == nil {
		return ""
	}
	if v := strings.TrimSpace(r.Header.Get("Authorization")); v != "" {
		if strings.HasPrefix(strings.ToLower(v), "bearer ") {
			return strings.TrimSpace(v[7:])
		}
		return v
	}
	return strings.TrimSpace(r.Header.Get("x-api-key"))
}

// ClientIP 提取客户端 IP：X-Forwarded-For 中首个合法地址，否则退回 RemoteAddr。
func ClientIP(r *http.Request) string {
	if r == nil {
		return ""
	}
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		for _, part := range strings.Split(xff, ",") {
			p := strings.TrimSpace(part)
			if p == "" {
				continue
			}
			if ip := net.ParseIP(p); ip != nil {
				return ip.String()
			}
		}
	}
	host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
	if err == nil && host != "" {
		return host
	}
	if r.RemoteAddr != "" {
		return strings.TrimSpace(r.RemoteAddr)
	}
	return ""
}

// MaskToken 返回密钥的安全掩码：sk-agt- 前缀 + 首 4 位 + "…" + 尾 4 位；过短则仅保留前缀。
func MaskToken(token string) string {
	t := strings.TrimSpace(token)
	if t == "" {
		return ""
	}
	if !strings.HasPrefix(t, KeyPrefix) {
		// 非 Agent 密钥不暴露任何字符。
		return "…"
	}
	secret := t[len(KeyPrefix):]
	if len(secret) < 8 {
		return KeyPrefix
	}
	return KeyPrefix + secret[:4] + "…" + secret[len(secret)-4:]
}

// Allows 判断密钥是否允许对资源执行操作：返回空字符串表示允许，否则返回错误码与中文说明。
// 读操作缺少资源授权返回 resource_not_allowed；写操作未授予写权限（含未授予该资源）返回 action_not_allowed。
func (a *Access) Allows(resource, action, projectSlug string) (code, message string) {
	if a == nil {
		return "resource_not_allowed", "该 Agent 密钥未被授予任何资源权限。"
	}
	perm, ok := a.Permissions.Resources[resource]
	switch action {
	case "read":
		if !ok || !perm.Read {
			return "resource_not_allowed", fmt.Sprintf("该 Agent 密钥未被授予 %s 资源的访问权限。", resource)
		}
	case "write":
		if !ok || !perm.Write {
			return "action_not_allowed", fmt.Sprintf("该 Agent 密钥不允许对 %s 资源执行写操作。", resource)
		}
	default:
		return "action_not_allowed", fmt.Sprintf("不支持的操作类型：%s（仅支持 read / write）。", action)
	}
	if resource == ResProject && !a.AllowsProject(projectSlug) {
		if projectSlug == "" {
			return "project_not_allowed", "该 Agent 密钥仅允许访问指定项目，请指定项目标识。"
		}
		return "project_not_allowed", fmt.Sprintf("该 Agent 密钥无权访问项目 %s。", projectSlug)
	}
	return "", ""
}

// AllowsProject 判断密钥是否允许访问指定项目：项目范围为空或含 * 时允许，否则按列表精确匹配。
func (a *Access) AllowsProject(projectSlug string) bool {
	if a == nil {
		return false
	}
	projects := a.Permissions.Data.Projects
	if len(projects) == 0 {
		return true
	}
	for _, p := range projects {
		if p == "*" || p == projectSlug {
			return true
		}
	}
	return false
}

// EffectiveAccountFields 返回密钥实际可读的账号字段集合：未配置时仅允许 basic。
func (a *Access) EffectiveAccountFields() map[string]bool {
	out := map[string]bool{}
	if a == nil || len(a.Permissions.Data.AccountFields) == 0 {
		out["basic"] = true
		return out
	}
	for _, f := range a.Permissions.Data.AccountFields {
		out[f] = true
	}
	return out
}

// AllowsLogLevel 判断密钥是否允许读取指定日志级别：未配置级别范围时全部允许。
func (a *Access) AllowsLogLevel(level string) bool {
	if a == nil {
		return false
	}
	levels := a.Permissions.Data.LogLevels
	if len(levels) == 0 {
		return true
	}
	return containsString(levels, level)
}

// EffectiveMaxRows 返回密钥实际生效的最大返回行数：未配置默认 100，上限 500。
func (a *Access) EffectiveMaxRows() int {
	if a == nil {
		return 100
	}
	n := a.Permissions.Data.MaxRows
	if n <= 0 {
		return 100
	}
	if n > maxRowsLimit {
		return maxRowsLimit
	}
	return n
}

// AllowsConfigKey 判断密钥是否允许读取指定配置键：未配置键范围时全部允许。
func (a *Access) AllowsConfigKey(key string) bool {
	if a == nil {
		return false
	}
	keys := a.Permissions.Data.ConfigKeys
	if len(keys) == 0 {
		return true
	}
	return containsString(keys, key)
}

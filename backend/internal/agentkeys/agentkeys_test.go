package agentkeys

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"ccp-console/internal/config"
)

// testEnv 重置配置与密钥存储，返回临时根目录；测试结束时恢复时钟并清除脏标记。
func testEnv(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	config.Init(dir)
	prev := nowFn
	nowFn = time.Now
	Init(dir)
	t.Cleanup(func() {
		nowFn = prev
		store.mu.Lock()
		store.dirty = false
		store.mu.Unlock()
	})
	return dir
}

// freezeNow 把包内时钟固定到指定时间。
func freezeNow(ts time.Time) {
	nowFn = func() time.Time { return ts }
}

// testPerms 返回一份覆盖 project/account/config/logs 的基础权限。
func testPerms() Permissions {
	return Permissions{
		Resources: map[string]ResourcePerm{
			ResProject: {Read: true},
			ResAccount: {Read: true},
			ResConfig:  {Read: true, Write: true},
			ResLogs:    {Read: true},
		},
		Data: DataScope{
			Projects:      []string{"proj-a"},
			AccountFields: []string{"basic", "usage"},
			ConfigKeys:    []string{"projectSlug"},
			LogLevels:     []string{"info", "warn"},
			MaxRows:       50,
		},
	}
}

// mustCreate 创建密钥并在失败时终止测试。
func mustCreate(t *testing.T, name string, perms Permissions, limits Limits) (string, View) {
	t.Helper()
	full, view, err := Create(name, perms, limits)
	if err != nil {
		t.Fatalf("Create(%q) 失败：%v", name, err)
	}
	return full, view
}

// assertValidationErr 断言 err 为 *ValidationError 且带中文说明。
func assertValidationErr(t *testing.T, err error, label string) {
	t.Helper()
	if err == nil {
		t.Fatalf("%s：期望校验失败，但返回 nil", label)
	}
	var ve *ValidationError
	if !errors.As(err, &ve) {
		t.Fatalf("%s：期望 *ValidationError，实际 %T（%v）", label, err, err)
	}
	if ve.Message == "" {
		t.Fatalf("%s：ValidationError.Message 不应为空", label)
	}
}

// waitFlushed 轮询等待去抖落盘完成（最多 4 秒）。
func waitFlushed(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	for {
		store.mu.Lock()
		dirty := store.dirty
		store.mu.Unlock()
		if !dirty {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("等待去抖落盘超时")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// isLowerHex 判断字符串是否全部为小写十六进制字符。
func isLowerHex(s string) bool {
	for _, c := range s {
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return len(s) > 0
}

// TestMaskToken 验证密钥掩码规则：前缀 + 首 4 位 + 省略号 + 尾 4 位，过短仅保留前缀。
func TestMaskToken(t *testing.T) {
	secret := "abcdefghijklmnopqrstuvwxyz012345"
	full := KeyPrefix + secret
	if got, want := MaskToken(full), KeyPrefix+"abcd…2345"; got != want {
		t.Fatalf("MaskToken(%q) = %q，期望 %q", full, got, want)
	}
	if got := MaskToken(full); strings.Contains(got, secret) {
		t.Fatalf("掩码不应包含完整密钥：%q", got)
	}
	if got := MaskToken(KeyPrefix + "abc"); got != KeyPrefix {
		t.Fatalf("过短密钥应仅保留前缀，实际 %q", got)
	}
	if got := MaskToken(""); got != "" {
		t.Fatalf("空密钥掩码应为空串，实际 %q", got)
	}
	if got := MaskToken("sk-ccp-1234567890abcdef"); got != "…" {
		t.Fatalf("非 Agent 密钥不应暴露字符，实际 %q", got)
	}
}

// TestTokenFromRequest 验证凭据提取：Authorization: Bearer 优先，其次 x-api-key。
func TestTokenFromRequest(t *testing.T) {
	r := httptest.NewRequest(http.MethodGet, "/", nil)
	r.Header.Set("Authorization", "Bearer sk-agt-abc")
	if got := TokenFromRequest(r); got != "sk-agt-abc" {
		t.Fatalf("Bearer 提取错误：%q", got)
	}

	r = httptest.NewRequest(http.MethodGet, "/", nil)
	r.Header.Set("Authorization", "bearer   sk-agt-lower  ")
	if got := TokenFromRequest(r); got != "sk-agt-lower" {
		t.Fatalf("小写 bearer 提取错误：%q", got)
	}

	r = httptest.NewRequest(http.MethodGet, "/", nil)
	r.Header.Set("x-api-key", " sk-agt-xyz ")
	if got := TokenFromRequest(r); got != "sk-agt-xyz" {
		t.Fatalf("x-api-key 提取错误：%q", got)
	}

	r = httptest.NewRequest(http.MethodGet, "/", nil)
	r.Header.Set("Authorization", "Bearer sk-agt-auth")
	r.Header.Set("x-api-key", "sk-agt-header")
	if got := TokenFromRequest(r); got != "sk-agt-auth" {
		t.Fatalf("Authorization 应优先于 x-api-key，实际 %q", got)
	}

	r = httptest.NewRequest(http.MethodGet, "/", nil)
	if got := TokenFromRequest(r); got != "" {
		t.Fatalf("无凭据时应返回空串，实际 %q", got)
	}
}

// TestClientIP 验证客户端 IP 提取：X-Forwarded-For 首个合法地址，否则 RemoteAddr。
func TestClientIP(t *testing.T) {
	r := httptest.NewRequest(http.MethodGet, "/", nil)
	r.RemoteAddr = "10.0.0.9:4567"
	if got := ClientIP(r); got != "10.0.0.9" {
		t.Fatalf("RemoteAddr 提取错误：%q", got)
	}

	r.Header.Set("X-Forwarded-For", "203.0.113.7, 10.0.0.1")
	if got := ClientIP(r); got != "203.0.113.7" {
		t.Fatalf("XFF 首个地址提取错误：%q", got)
	}

	r.Header.Set("X-Forwarded-For", "not-an-ip, 198.51.100.2")
	if got := ClientIP(r); got != "198.51.100.2" {
		t.Fatalf("XFF 应跳过非法地址：%q", got)
	}

	r.Header.Set("X-Forwarded-For", "garbage")
	if got := ClientIP(r); got != "10.0.0.9" {
		t.Fatalf("XFF 无合法地址时应退回 RemoteAddr：%q", got)
	}

	r.RemoteAddr = ""
	r.Header.Del("X-Forwarded-For")
	if got := ClientIP(r); got != "" {
		t.Fatalf("无地址时应返回空串：%q", got)
	}
}

// TestCreateListGet 验证创建、列表倒序、详情不含哈希与完整密钥、落盘内容与汇总计数。
func TestCreateListGet(t *testing.T) {
	dir := testEnv(t)
	base := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)
	freezeNow(base)

	full1, v1 := mustCreate(t, "  Key One  ", testPerms(), Limits{})
	if !strings.HasPrefix(full1, KeyPrefix) || len(full1) != len(KeyPrefix)+32 {
		t.Fatalf("完整密钥格式错误：%q", full1)
	}
	if !strings.HasPrefix(v1.ID, IDPrefix) || len(v1.ID) != len(IDPrefix)+8 || !isLowerHex(v1.ID[len(IDPrefix):]) {
		t.Fatalf("密钥 ID 格式错误：%q", v1.ID)
	}
	if v1.Name != "Key One" {
		t.Fatalf("名称应 trim：%q", v1.Name)
	}
	if v1.Mask != MaskToken(full1) {
		t.Fatalf("掩码不一致：%q vs %q", v1.Mask, MaskToken(full1))
	}
	if v1.CreatedAt != base.UnixMilli() || v1.UpdatedAt != base.UnixMilli() {
		t.Fatalf("时间戳错误：created=%d updated=%d", v1.CreatedAt, v1.UpdatedAt)
	}
	if v1.Limits.Period != "total" {
		t.Fatalf("默认周期应为 total，实际 %q", v1.Limits.Period)
	}
	if v1.Usage.Window != "total" || v1.Usage.Requests != 0 {
		t.Fatalf("初始用量错误：%+v", v1.Usage)
	}

	freezeNow(base.Add(time.Second))
	_, v2 := mustCreate(t, "   ", testPerms(), Limits{})
	if v2.Name != "未命名 Agent 密钥" {
		t.Fatalf("空名称应使用默认名，实际 %q", v2.Name)
	}

	list := List()
	if len(list) != 2 {
		t.Fatalf("List 长度应为 2，实际 %d", len(list))
	}
	if list[0].ID != v2.ID || list[1].ID != v1.ID {
		t.Fatalf("List 应按创建时间倒序：%s, %s", list[0].ID, list[1].ID)
	}

	got, ok := Get(v1.ID)
	if !ok {
		t.Fatal("Get 应能找到已创建的密钥")
	}
	if !reflect.DeepEqual(got, v1) {
		t.Fatalf("Get 视图与创建返回不一致：%+v vs %+v", got, v1)
	}
	if _, ok := Get("agk_missing"); ok {
		t.Fatal("不存在的 ID 应返回 false")
	}

	// 对外视图绝不含哈希与完整密钥。
	raw, err := json.Marshal(got)
	if err != nil {
		t.Fatalf("序列化视图失败：%v", err)
	}
	js := string(raw)
	if strings.Contains(js, "hash") || strings.Contains(js, full1) {
		t.Fatalf("视图泄露哈希或完整密钥：%s", js)
	}
	for _, key := range []string{`"id"`, `"name"`, `"mask"`, `"permissions"`, `"limits"`, `"usage"`, `"createdAt"`, `"updatedAt"`} {
		if !strings.Contains(js, key) {
			t.Fatalf("视图 JSON 缺少字段 %s：%s", key, js)
		}
	}

	// 文件只保存哈希与掩码。
	fileBytes, err := os.ReadFile(filepath.Join(dir, "agent-keys.json"))
	if err != nil {
		t.Fatalf("读取密钥文件失败：%v", err)
	}
	fileText := string(fileBytes)
	sum := sha256.Sum256([]byte(full1))
	hashHex := hex.EncodeToString(sum[:])
	if !strings.Contains(fileText, hashHex) {
		t.Fatalf("文件应保存 SHA-256 哈希：%s", fileText)
	}
	if strings.Contains(fileText, full1) {
		t.Fatalf("文件不应保存完整密钥：%s", fileText)
	}

	if count, active := Summary(); count != 2 || active != 2 {
		t.Fatalf("Summary 应为 (2,2)，实际 (%d,%d)", count, active)
	}
}

// TestValidation 验证名称、资源、数据范围与限制参数校验及归一化。
func TestValidation(t *testing.T) {
	testEnv(t)

	// 名称长度：64 字符允许，65 字符拒绝。
	if _, _, err := Create(strings.Repeat("a", 64), testPerms(), Limits{}); err != nil {
		t.Fatalf("64 字符名称应允许：%v", err)
	}
	_, _, err := Create(strings.Repeat("名", 65), testPerms(), Limits{})
	assertValidationErr(t, err, "名称过长")

	// 未知资源。
	_, err = NormalizePermissions(Permissions{Resources: map[string]ResourcePerm{"bogus": {Read: true}}})
	assertValidationErr(t, err, "未知资源")

	// 非 config 资源勾选 write。
	_, err = NormalizePermissions(Permissions{Resources: map[string]ResourcePerm{ResLogs: {Read: true, Write: true}}})
	assertValidationErr(t, err, "非 config 写权限")
	_, err = NormalizePermissions(Permissions{Resources: map[string]ResourcePerm{ResConfig: {Read: true, Write: true}}})
	if err != nil {
		t.Fatalf("config 写权限应允许：%v", err)
	}

	// 账号字段。
	_, err = NormalizePermissions(Permissions{Data: DataScope{AccountFields: []string{"secret"}}})
	assertValidationErr(t, err, "未知账号字段")

	// 日志级别。
	_, err = NormalizePermissions(Permissions{Data: DataScope{LogLevels: []string{"trace"}}})
	assertValidationErr(t, err, "未知日志级别")

	// 配置键：未知键与 adminToken 均拒绝。
	_, err = NormalizePermissions(Permissions{Data: DataScope{ConfigKeys: []string{"noSuchKey"}}})
	assertValidationErr(t, err, "未知配置键")
	_, err = NormalizePermissions(Permissions{Data: DataScope{ConfigKeys: []string{"adminToken"}}})
	assertValidationErr(t, err, "adminToken 不可授权")
	if _, err := NormalizePermissions(Permissions{Data: DataScope{ConfigKeys: []string{"projectSlug", "logLevel", "apiBase"}}}); err != nil {
		t.Fatalf("合法配置键应允许：%v", err)
	}

	// maxRows 边界。
	_, err = NormalizePermissions(Permissions{Data: DataScope{MaxRows: -1}})
	assertValidationErr(t, err, "maxRows 为负")
	_, err = NormalizePermissions(Permissions{Data: DataScope{MaxRows: 501}})
	assertValidationErr(t, err, "maxRows 超过上限")
	for _, n := range []int{0, 1, 500} {
		if _, err := NormalizePermissions(Permissions{Data: DataScope{MaxRows: n}}); err != nil {
			t.Fatalf("maxRows=%d 应允许：%v", n, err)
		}
	}

	// 配额周期与数值。
	_, err = NormalizeLimits(Limits{Period: "weekly"})
	assertValidationErr(t, err, "非法周期")
	if l, err := NormalizeLimits(Limits{Period: " DAILY "}); err != nil || l.Period != "daily" {
		t.Fatalf("周期应归一化为 daily：%+v err=%v", l, err)
	}
	if l, err := NormalizeLimits(Limits{}); err != nil || l.Period != "total" {
		t.Fatalf("空周期应归一化为 total：%+v err=%v", l, err)
	}
	_, err = NormalizeLimits(Limits{MaxRequests: -1})
	assertValidationErr(t, err, "maxRequests 为负")
	_, err = NormalizeLimits(Limits{RPM: -1})
	assertValidationErr(t, err, "rpm 为负")
	_, err = NormalizeLimits(Limits{RPM: 100001})
	assertValidationErr(t, err, "rpm 过大")
	if _, err := NormalizeLimits(Limits{RPM: 100000}); err != nil {
		t.Fatalf("rpm=100000 应允许：%v", err)
	}

	// 去重与 trim。
	np, err := NormalizePermissions(Permissions{
		Resources: map[string]ResourcePerm{
			ResProject: {Read: true},
			" logs ":   {Read: true},
		},
		Data: DataScope{
			Projects:      []string{" p1 ", "p1", "", "*"},
			AccountFields: []string{"basic", "basic", "usage"},
			LogLevels:     []string{"info", "info", "warn"},
			ConfigKeys:    []string{"projectSlug", " projectSlug ", ""},
		},
	})
	if err != nil {
		t.Fatalf("归一化失败：%v", err)
	}
	if !reflect.DeepEqual(np.Data.Projects, []string{"p1", "*"}) {
		t.Fatalf("projects 归一化错误：%v", np.Data.Projects)
	}
	if !reflect.DeepEqual(np.Data.AccountFields, []string{"basic", "usage"}) {
		t.Fatalf("accountFields 归一化错误：%v", np.Data.AccountFields)
	}
	if !reflect.DeepEqual(np.Data.LogLevels, []string{"info", "warn"}) {
		t.Fatalf("logLevels 归一化错误：%v", np.Data.LogLevels)
	}
	if !reflect.DeepEqual(np.Data.ConfigKeys, []string{"projectSlug"}) {
		t.Fatalf("configKeys 归一化错误：%v", np.Data.ConfigKeys)
	}
	if _, ok := np.Resources[ResLogs]; !ok {
		t.Fatalf("资源 key 应 trim：%v", np.Resources)
	}
	if len(np.Resources) != 2 {
		t.Fatalf("不应自动补全未勾选资源：%v", np.Resources)
	}
}

// TestUpdateRevokeRotateResetRemove 验证管理操作：部分更新、撤销幂等、轮换、重置与删除。
func TestUpdateRevokeRotateResetRemove(t *testing.T) {
	testEnv(t)
	base := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)
	freezeNow(base)

	full, v := mustCreate(t, "orig", testPerms(), Limits{Period: "daily", MaxRequests: 5, RPM: 10})

	// 仅更新名称：权限与限制保持不变。
	freezeNow(base.Add(time.Second))
	nm := "  renamed  "
	v2, err := Update(v.ID, &nm, nil, nil)
	if err != nil {
		t.Fatalf("Update 名称失败：%v", err)
	}
	if v2.Name != "renamed" {
		t.Fatalf("名称应更新并 trim：%q", v2.Name)
	}
	if !reflect.DeepEqual(v2.Permissions, v.Permissions) || v2.Limits != v.Limits {
		t.Fatalf("nil 字段不应改变：%+v / %+v", v2.Permissions, v2.Limits)
	}
	if v2.CreatedAt != v.CreatedAt || v2.UpdatedAt != base.Add(time.Second).UnixMilli() {
		t.Fatalf("时间戳错误：created=%d updated=%d", v2.CreatedAt, v2.UpdatedAt)
	}

	// 更新权限与限制（周期变化重置用量窗口）。
	freezeNow(base.Add(2 * time.Second))
	newPerms := Permissions{
		Resources: map[string]ResourcePerm{ResAccount: {Read: true}},
		Data:      DataScope{AccountFields: []string{"plan"}},
	}
	newLimits := Limits{Period: "monthly", MaxRequests: 9}
	v3, err := Update(v.ID, nil, &newPerms, &newLimits)
	if err != nil {
		t.Fatalf("Update 权限/限制失败：%v", err)
	}
	if v3.Name != "renamed" {
		t.Fatalf("名称不应被改动：%q", v3.Name)
	}
	if !reflect.DeepEqual(v3.Permissions, newPerms) {
		t.Fatalf("权限未更新：%+v", v3.Permissions)
	}
	if v3.Limits != newLimits {
		t.Fatalf("限制未更新：%+v", v3.Limits)
	}
	if v3.Usage.Window != "2026-12" || v3.Usage.Requests != 0 {
		t.Fatalf("周期变化后用量窗口错误：%+v", v3.Usage)
	}

	// 非法权限更新应失败且不改动状态。
	bad := Permissions{Resources: map[string]ResourcePerm{"bogus": {Read: true}}}
	_, err = Update(v.ID, nil, &bad, nil)
	assertValidationErr(t, err, "更新非法权限")
	after, _ := Get(v.ID)
	if !reflect.DeepEqual(after, v3) {
		t.Fatalf("校验失败不应改动状态：%+v vs %+v", after, v3)
	}

	// 不存在的密钥。
	if _, err := Update("agk_missing", &nm, nil, nil); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Update 不存在应返回 ErrNotFound，实际 %v", err)
	}
	if _, err := Revoke("agk_missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Revoke 不存在应返回 ErrNotFound，实际 %v", err)
	}
	if _, _, err := Rotate("agk_missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Rotate 不存在应返回 ErrNotFound，实际 %v", err)
	}
	if _, err := ResetUsage("agk_missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("ResetUsage 不存在应返回 ErrNotFound，实际 %v", err)
	}
	if err := Remove("agk_missing"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Remove 不存在应返回 ErrNotFound，实际 %v", err)
	}

	// 撤销：幂等；撤销后鉴权失败且不可更新/轮换。
	if _, aerr := Authorize(full, "203.0.113.1"); aerr != nil {
		t.Fatalf("撤销前应可鉴权：%+v", aerr)
	}
	freezeNow(base.Add(3 * time.Second))
	rv, err := Revoke(v.ID)
	if err != nil {
		t.Fatalf("Revoke 失败：%v", err)
	}
	if rv.RevokedAt != base.Add(3*time.Second).UnixMilli() {
		t.Fatalf("RevokedAt 错误：%d", rv.RevokedAt)
	}
	rv2, err := Revoke(v.ID)
	if err != nil || rv2.RevokedAt != rv.RevokedAt {
		t.Fatalf("Revoke 应幂等：%+v err=%v", rv2, err)
	}
	if count, active := Summary(); count != 1 || active != 0 {
		t.Fatalf("Summary 应为 (1,0)，实际 (%d,%d)", count, active)
	}
	if _, aerr := Authorize(full, "203.0.113.1"); aerr == nil || aerr.Code != "key_revoked" || aerr.Status != 401 {
		t.Fatalf("已撤销密钥应返回 key_revoked：%+v", aerr)
	}
	if _, err := Update(v.ID, &nm, nil, nil); err == nil {
		t.Fatal("已撤销密钥不应允许更新")
	} else {
		assertValidationErr(t, err, "更新已撤销密钥")
	}
	if _, _, err := Rotate(v.ID); err == nil {
		t.Fatal("已撤销密钥不应允许轮换")
	} else {
		assertValidationErr(t, err, "轮换已撤销密钥")
	}

	// 新建一个 RPM=1 的密钥，验证 ResetUsage 清空计数与 RPM 滑窗。
	freezeNow(base.Add(10 * time.Second))
	fullB, vB := mustCreate(t, "reset-me", testPerms(), Limits{RPM: 1})
	if _, aerr := Authorize(fullB, "203.0.113.2"); aerr != nil {
		t.Fatalf("首次鉴权应通过：%+v", aerr)
	}
	if _, aerr := Authorize(fullB, "203.0.113.2"); aerr == nil || aerr.Code != "rpm_exceeded" {
		t.Fatalf("应触发 rpm_exceeded：%+v", aerr)
	}
	reset, err := ResetUsage(vB.ID)
	if err != nil {
		t.Fatalf("ResetUsage 失败：%v", err)
	}
	if reset.Usage.Requests != 0 || reset.Usage.Window != "total" {
		t.Fatalf("ResetUsage 后用量错误：%+v", reset.Usage)
	}
	if _, aerr := Authorize(fullB, "203.0.113.2"); aerr != nil {
		t.Fatalf("ResetUsage 后应放行（RPM 已清空）：%+v", aerr)
	}

	// 轮换：旧密钥立即失效，新密钥可用。
	freezeNow(base.Add(20 * time.Second))
	newFull, rotated, err := Rotate(vB.ID)
	if err != nil {
		t.Fatalf("Rotate 失败：%v", err)
	}
	if newFull == fullB || !strings.HasPrefix(newFull, KeyPrefix) {
		t.Fatalf("轮换后密钥应变化且格式合法：%q", newFull)
	}
	if rotated.ID != vB.ID || rotated.Mask != MaskToken(newFull) || rotated.Mask == vB.Mask {
		t.Fatalf("轮换后视图错误：%+v", rotated)
	}
	if _, aerr := Authorize(fullB, ""); aerr == nil || aerr.Code != "invalid_api_key" {
		t.Fatalf("旧密钥应失效：%+v", aerr)
	}
	if _, aerr := Authorize(newFull, "203.0.113.3"); aerr != nil {
		t.Fatalf("新密钥应可用：%+v", aerr)
	}

	// 删除：记录消失且密钥立即失效。
	if err := Remove(vB.ID); err != nil {
		t.Fatalf("Remove 失败：%v", err)
	}
	if _, ok := Get(vB.ID); ok {
		t.Fatal("删除后 Get 应返回 false")
	}
	if err := Remove(vB.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("重复删除应返回 ErrNotFound，实际 %v", err)
	}
	if _, aerr := Authorize(newFull, ""); aerr == nil || aerr.Code != "invalid_api_key" {
		t.Fatalf("删除后密钥应失效：%+v", aerr)
	}
}

// TestPermissionMatrix 验证权限判定与默认语义（数据范围、项目范围、行数、日志级别、配置键）。
func TestPermissionMatrix(t *testing.T) {
	acc := &Access{
		KeyID: "agk_test",
		Name:  "tester",
		Mask:  "sk-agt-xxxx…xxxx",
		Permissions: Permissions{
			Resources: map[string]ResourcePerm{
				ResProject: {Read: true},
				ResAccount: {Read: true},
				ResConfig:  {Read: true, Write: true},
				ResLogs:    {Read: true},
			},
			Data: DataScope{
				Projects:      []string{"proj-a", "proj-b"},
				AccountFields: []string{"basic", "credits"},
				ConfigKeys:    []string{"projectSlug"},
				LogLevels:     []string{"warn", "error"},
				MaxRows:       80,
			},
		},
	}

	// 资源/动作/项目范围判定。
	cases := []struct {
		resource, action, project string
		wantCode                  string
	}{
		{ResLogs, "read", "", ""},
		{ResLogs, "read", "proj-x", ""}, // 非 project 资源忽略项目范围
		{ResModels, "read", "", "resource_not_allowed"},
		{ResAccount, "write", "", "action_not_allowed"},
		{ResLogs, "write", "", "action_not_allowed"},
		{ResLogs, "delete", "", "action_not_allowed"},
		{ResConfig, "write", "", ""},
		{ResProject, "read", "proj-a", ""},
		{ResProject, "read", "proj-b", ""},
		{ResProject, "read", "proj-c", "project_not_allowed"},
		{ResProject, "read", "", "project_not_allowed"},
	}
	for _, tc := range cases {
		code, msg := acc.Allows(tc.resource, tc.action, tc.project)
		if code != tc.wantCode {
			t.Fatalf("Allows(%q,%q,%q) = %q (%s)，期望 %q", tc.resource, tc.action, tc.project, code, msg, tc.wantCode)
		}
		if code != "" && msg == "" {
			t.Fatalf("拒绝时 message 不应为空：%+v", tc)
		}
		if code == "project_not_allowed" && !strings.Contains(msg, "项目") {
			t.Fatalf("project_not_allowed 应带中文说明：%q", msg)
		}
	}

	// read 未开启按资源不允许处理。
	noRead := &Access{Permissions: Permissions{Resources: map[string]ResourcePerm{ResModels: {Read: false}}}}
	if code, _ := noRead.Allows(ResModels, "read", ""); code != "resource_not_allowed" {
		t.Fatalf("read 未开启应返回 resource_not_allowed，实际 %q", code)
	}

	// 项目范围默认语义。
	empty := &Access{}
	if !empty.AllowsProject("anything") {
		t.Fatal("空项目范围应允许任意项目")
	}
	star := &Access{Permissions: Permissions{Data: DataScope{Projects: []string{"*"}}}}
	if !star.AllowsProject("anything") {
		t.Fatal("包含 * 应允许任意项目")
	}
	if acc.AllowsProject("proj-c") || !acc.AllowsProject("proj-a") {
		t.Fatal("项目范围匹配错误")
	}

	// 账号字段默认仅 basic。
	if fields := empty.EffectiveAccountFields(); len(fields) != 1 || !fields["basic"] {
		t.Fatalf("空账号字段应仅返回 basic：%v", fields)
	}
	if fields := acc.EffectiveAccountFields(); len(fields) != 2 || !fields["basic"] || !fields["credits"] {
		t.Fatalf("账号字段集合错误：%v", fields)
	}

	// 日志级别默认全部允许。
	if !empty.AllowsLogLevel("debug") || !empty.AllowsLogLevel("error") {
		t.Fatal("空日志级别应允许全部")
	}
	if !acc.AllowsLogLevel("warn") || !acc.AllowsLogLevel("error") || acc.AllowsLogLevel("info") || acc.AllowsLogLevel("debug") {
		t.Fatal("日志级别匹配错误")
	}

	// maxRows 默认 100、上限 500。
	maxRowsCases := []struct {
		in   int
		want int
	}{
		{0, 100}, {-5, 100}, {1, 1}, {80, 80}, {500, 500}, {501, 500},
	}
	for _, tc := range maxRowsCases {
		a := &Access{Permissions: Permissions{Data: DataScope{MaxRows: tc.in}}}
		if got := a.EffectiveMaxRows(); got != tc.want {
			t.Fatalf("EffectiveMaxRows(%d) = %d，期望 %d", tc.in, got, tc.want)
		}
	}
	if got := empty.EffectiveMaxRows(); got != 100 {
		t.Fatalf("空 maxRows 应为 100，实际 %d", got)
	}

	// 配置键默认全部允许。
	if !empty.AllowsConfigKey("port") {
		t.Fatal("空配置键范围应允许全部")
	}
	if !acc.AllowsConfigKey("projectSlug") || acc.AllowsConfigKey("port") {
		t.Fatal("配置键匹配错误")
	}

	// nil 接收者的兜底行为。
	var nilAcc *Access
	if code, _ := nilAcc.Allows(ResLogs, "read", ""); code != "resource_not_allowed" {
		t.Fatalf("nil Access 应拒绝：%q", code)
	}
	if nilAcc.AllowsProject("x") || nilAcc.AllowsLogLevel("info") || nilAcc.AllowsConfigKey("port") {
		t.Fatal("nil Access 的布尔判定应返回 false")
	}
	if got := nilAcc.EffectiveMaxRows(); got != 100 {
		t.Fatalf("nil Access 的 maxRows 应为 100，实际 %d", got)
	}
	if fields := nilAcc.EffectiveAccountFields(); len(fields) != 1 || !fields["basic"] {
		t.Fatalf("nil Access 的账号字段应仅 basic：%v", fields)
	}
}

// TestAuthorizeErrors 验证鉴权失败分支：缺少密钥、类型错误、无效与已撤销。
func TestAuthorizeErrors(t *testing.T) {
	testEnv(t)

	acc, aerr := Authorize("", "203.0.113.1")
	if acc != nil || aerr == nil {
		t.Fatal("空密钥应鉴权失败")
	}
	if aerr.Status != 401 || aerr.Type != "authentication_error" || aerr.Code != "missing_api_key" || aerr.RetryAfter != 0 {
		t.Fatalf("missing_api_key 错误结构错误：%+v", aerr)
	}
	wantMsg := "缺少 Agent 密钥：请在 Authorization: Bearer 或 x-api-key 中携带 sk-agt-… 密钥"
	if aerr.Message != wantMsg {
		t.Fatalf("missing_api_key 提示错误：%q", aerr.Message)
	}

	for _, token := range []string{"sk-ccp-abcdefghij", "user_123456", "sk-agt"} {
		acc, aerr = Authorize(token, "")
		if acc != nil || aerr == nil || aerr.Status != 401 || aerr.Code != "wrong_key_type" || aerr.Type != "authentication_error" {
			t.Fatalf("令牌 %q 应返回 wrong_key_type：%+v", token, aerr)
		}
	}

	acc, aerr = Authorize(KeyPrefix+strings.Repeat("a", 32), "203.0.113.1")
	if acc != nil || aerr == nil || aerr.Status != 401 || aerr.Code != "invalid_api_key" || aerr.Type != "authentication_error" {
		t.Fatalf("不存在的密钥应返回 invalid_api_key：%+v", aerr)
	}
}

// TestAuthorizeDeepCopy 验证鉴权返回的 Access 是深拷贝且字段正确。
func TestAuthorizeDeepCopy(t *testing.T) {
	testEnv(t)
	full, v := mustCreate(t, "deep", testPerms(), Limits{Period: "daily", MaxRequests: 3})

	acc, aerr := Authorize(full, "203.0.113.5")
	if aerr != nil || acc == nil {
		t.Fatalf("鉴权应通过：%+v", aerr)
	}
	if acc.KeyID != v.ID || acc.Name != "deep" || acc.Mask != v.Mask {
		t.Fatalf("Access 基本信息错误：%+v", acc)
	}
	if !reflect.DeepEqual(acc.Permissions, v.Permissions) {
		t.Fatalf("Access 权限不一致：%+v vs %+v", acc.Permissions, v.Permissions)
	}
	if acc.Limits != v.Limits {
		t.Fatalf("Access 限制不一致：%+v vs %+v", acc.Limits, v.Limits)
	}

	// 修改快照不应影响存储。
	delete(acc.Permissions.Resources, ResProject)
	acc.Permissions.Data.Projects[0] = "hacked"
	got, _ := Get(v.ID)
	if _, ok := got.Permissions.Resources[ResProject]; !ok {
		t.Fatal("修改快照资源不应影响存储")
	}
	if got.Permissions.Data.Projects[0] != "proj-a" {
		t.Fatalf("修改快照数据范围不应影响存储：%v", got.Permissions.Data.Projects)
	}
}

// TestQuotaDailyMonthlyTotal 验证配额周期窗口滚动、quota_exceeded 与 RetryAfter。
func TestQuotaDailyMonthlyTotal(t *testing.T) {
	testEnv(t)
	base := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)

	// 每日配额。
	freezeNow(base)
	fullD, vD := mustCreate(t, "daily", testPerms(), Limits{Period: "daily", MaxRequests: 1})
	if _, aerr := Authorize(fullD, "203.0.113.1"); aerr != nil {
		t.Fatalf("每日配额首次请求应通过：%+v", aerr)
	}
	got, _ := Get(vD.ID)
	if got.Usage.Requests != 1 || got.Usage.Window != "2026-12-27" {
		t.Fatalf("每日用量错误：%+v", got.Usage)
	}
	if got.LastIP != "203.0.113.1" || got.LastUsedAt != base.UnixMilli() || len(got.IPs) != 1 {
		t.Fatalf("最近使用信息错误：%+v", got)
	}

	acc, aerr := Authorize(fullD, "203.0.113.2")
	if acc != nil || aerr == nil {
		t.Fatal("超过每日配额应被拒绝")
	}
	if aerr.Status != 429 || aerr.Type != "rate_limit_error" || aerr.Code != "quota_exceeded" || aerr.Message == "" {
		t.Fatalf("quota_exceeded 错误结构错误：%+v", aerr)
	}
	if aerr.RetryAfter != 50400 {
		t.Fatalf("每日配额 RetryAfter 应为 50400，实际 %d", aerr.RetryAfter)
	}
	// 被拒绝的请求不增加计数、不写 IP。
	got, _ = Get(vD.ID)
	if got.Usage.Requests != 1 || got.LastIP != "203.0.113.1" || len(got.IPs) != 1 {
		t.Fatalf("被拒绝请求不应计入用量或 IP：%+v", got)
	}

	// 次日 UTC 0 点后窗口滚动，计数清零。
	freezeNow(time.Date(2026, 12, 28, 0, 0, 5, 0, time.UTC))
	if _, aerr := Authorize(fullD, "203.0.113.3"); aerr != nil {
		t.Fatalf("跨日后应重新放行：%+v", aerr)
	}
	got, _ = Get(vD.ID)
	if got.Usage.Window != "2026-12-28" || got.Usage.Requests != 1 {
		t.Fatalf("跨日后用量窗口错误：%+v", got.Usage)
	}

	// 每月配额。
	freezeNow(base)
	fullM, vM := mustCreate(t, "monthly", testPerms(), Limits{Period: "monthly", MaxRequests: 1})
	if _, aerr := Authorize(fullM, ""); aerr != nil {
		t.Fatalf("每月配额首次请求应通过：%+v", aerr)
	}
	_, aerr = Authorize(fullM, "")
	if aerr == nil || aerr.Code != "quota_exceeded" || aerr.Status != 429 {
		t.Fatalf("超过每月配额应返回 quota_exceeded：%+v", aerr)
	}
	wantMonthlyRetry := int(time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC).Sub(base).Seconds())
	if aerr.RetryAfter != wantMonthlyRetry {
		t.Fatalf("每月配额 RetryAfter 应为 %d，实际 %d", wantMonthlyRetry, aerr.RetryAfter)
	}
	got, _ = Get(vM.ID)
	if got.Usage.Window != "2026-12" || got.Usage.Requests != 1 {
		t.Fatalf("每月用量窗口错误：%+v", got.Usage)
	}
	freezeNow(time.Date(2027, 1, 1, 0, 0, 10, 0, time.UTC))
	if _, aerr := Authorize(fullM, ""); aerr != nil {
		t.Fatalf("跨月后应重新放行：%+v", aerr)
	}
	got, _ = Get(vM.ID)
	if got.Usage.Window != "2027-01" || got.Usage.Requests != 1 {
		t.Fatalf("跨月后用量窗口错误：%+v", got.Usage)
	}

	// 总额配额（默认周期）。
	freezeNow(base)
	fullT, vT := mustCreate(t, "total", testPerms(), Limits{MaxRequests: 1})
	if _, aerr := Authorize(fullT, ""); aerr != nil {
		t.Fatalf("总额配额首次请求应通过：%+v", aerr)
	}
	_, aerr = Authorize(fullT, "")
	if aerr == nil || aerr.Code != "quota_exceeded" || aerr.RetryAfter != 3600 {
		t.Fatalf("总额配额应返回 quota_exceeded 且 RetryAfter=3600：%+v", aerr)
	}
	got, _ = Get(vT.ID)
	if got.Usage.Window != "total" || got.Usage.Requests != 1 {
		t.Fatalf("总额用量窗口错误：%+v", got.Usage)
	}
}

// TestAuthorizeRPM 验证 60 秒滑动窗口限流、RetryAfter 计算与 ResetUsage 清空滑窗。
func TestAuthorizeRPM(t *testing.T) {
	testEnv(t)
	t0 := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)
	freezeNow(t0)
	full, v := mustCreate(t, "rpm", testPerms(), Limits{RPM: 2})

	for i := 0; i < 2; i++ {
		if _, aerr := Authorize(full, "198.51.100.1"); aerr != nil {
			t.Fatalf("第 %d 次请求应通过：%+v", i+1, aerr)
		}
	}
	acc, aerr := Authorize(full, "198.51.100.2")
	if acc != nil || aerr == nil {
		t.Fatal("超过 RPM 应被拒绝")
	}
	if aerr.Status != 429 || aerr.Type != "rate_limit_error" || aerr.Code != "rpm_exceeded" || aerr.RetryAfter != 60 {
		t.Fatalf("rpm_exceeded 错误结构错误：%+v", aerr)
	}
	got, _ := Get(v.ID)
	if got.Usage.Requests != 2 || got.LastIP != "198.51.100.1" {
		t.Fatalf("被 RPM 拒绝的请求不应计入用量或 IP：%+v", got)
	}

	// 30 秒后：窗口内仍有 2 条，RetryAfter = ceil(60-30) = 30。
	freezeNow(t0.Add(30 * time.Second))
	_, aerr = Authorize(full, "")
	if aerr == nil || aerr.Code != "rpm_exceeded" || aerr.RetryAfter != 30 {
		t.Fatalf("30 秒后应返回 rpm_exceeded 且 RetryAfter=30：%+v", aerr)
	}

	// 59.999 秒：RetryAfter 至少为 1。
	freezeNow(t0.Add(59999 * time.Millisecond))
	_, aerr = Authorize(full, "")
	if aerr == nil || aerr.Code != "rpm_exceeded" || aerr.RetryAfter != 1 {
		t.Fatalf("59.999 秒后 RetryAfter 应为 1：%+v", aerr)
	}

	// 60.001 秒：旧时间戳被剔除，放行。
	freezeNow(t0.Add(60001 * time.Millisecond))
	if _, aerr := Authorize(full, "198.51.100.3"); aerr != nil {
		t.Fatalf("滑窗过期后应放行：%+v", aerr)
	}
	got, _ = Get(v.ID)
	if got.Usage.Requests != 3 {
		t.Fatalf("放行后请求数应为 3，实际 %d", got.Usage.Requests)
	}

	// ResetUsage 清空请求计数与 RPM 滑窗。
	if _, err := ResetUsage(v.ID); err != nil {
		t.Fatalf("ResetUsage 失败：%v", err)
	}
	got, _ = Get(v.ID)
	if got.Usage.Requests != 0 {
		t.Fatalf("ResetUsage 后请求数应为 0，实际 %d", got.Usage.Requests)
	}
	for i := 0; i < 2; i++ {
		if _, aerr := Authorize(full, "198.51.100.4"); aerr != nil {
			t.Fatalf("ResetUsage 后第 %d 次请求应通过：%+v", i+1, aerr)
		}
	}
	if _, aerr := Authorize(full, "198.51.100.4"); aerr == nil || aerr.Code != "rpm_exceeded" || aerr.RetryAfter != 60 {
		t.Fatalf("ResetUsage 后重新触发 rpm_exceeded 错误：%+v", aerr)
	}
}

// TestAuthorizeIPTracking 验证 IP 计数、最近使用排序与最多保留 20 个 IP。
func TestAuthorizeIPTracking(t *testing.T) {
	testEnv(t)
	t0 := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)
	freezeNow(t0)
	full, v := mustCreate(t, "ips", testPerms(), Limits{})

	// 依次访问 10.0.0.1 ~ 10.0.0.20。
	for i := 0; i < 20; i++ {
		freezeNow(t0.Add(time.Duration(i) * time.Second))
		ip := fmt.Sprintf("10.0.0.%d", i+1)
		if _, aerr := Authorize(full, ip); aerr != nil {
			t.Fatalf("访问 %s 应通过：%+v", ip, aerr)
		}
	}
	// 再次访问 10.0.0.1：计数 +1 并移到末尾。
	freezeNow(t0.Add(30 * time.Second))
	if _, aerr := Authorize(full, "10.0.0.1"); aerr != nil {
		t.Fatalf("再次访问 10.0.0.1 应通过：%+v", aerr)
	}
	got, _ := Get(v.ID)
	if len(got.IPs) != 20 {
		t.Fatalf("应保留 20 个 IP，实际 %d", len(got.IPs))
	}
	if got.LastIP != "10.0.0.1" {
		t.Fatalf("LastIP 错误：%q", got.LastIP)
	}
	last := got.IPs[len(got.IPs)-1]
	if last.IP != "10.0.0.1" || last.Count != 2 || last.First != t0.UnixMilli() || last.Last != t0.Add(30*time.Second).UnixMilli() {
		t.Fatalf("重复 IP 记录错误：%+v", last)
	}

	// 再访问一个新 IP：总数仍为 20，最旧记录（10.0.0.2）被淘汰。
	freezeNow(t0.Add(31 * time.Second))
	if _, aerr := Authorize(full, "10.0.0.99"); aerr != nil {
		t.Fatalf("新 IP 访问应通过：%+v", aerr)
	}
	got, _ = Get(v.ID)
	if len(got.IPs) != 20 || got.LastIP != "10.0.0.99" {
		t.Fatalf("IP 历史裁剪错误：len=%d last=%q", len(got.IPs), got.LastIP)
	}
	for _, item := range got.IPs {
		if item.IP == "10.0.0.2" {
			t.Fatalf("最旧 IP 10.0.0.2 应被淘汰：%+v", got.IPs)
		}
	}
	if got.Usage.Requests != 22 {
		t.Fatalf("请求计数应为 22，实际 %d", got.Usage.Requests)
	}

	// 空 IP 不写入 LastIP。
	freezeNow(t0.Add(32 * time.Second))
	if _, aerr := Authorize(full, ""); aerr != nil {
		t.Fatalf("空 IP 访问应通过：%+v", aerr)
	}
	got, _ = Get(v.ID)
	if got.LastIP != "10.0.0.99" {
		t.Fatalf("空 IP 不应覆盖 LastIP：%q", got.LastIP)
	}
}

// TestPersistence 验证立即落盘、去抖用量落盘、重启后恢复与 Init 重置状态。
func TestPersistence(t *testing.T) {
	dir := testEnv(t)
	base := time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC)
	freezeNow(base)

	full1, v1 := mustCreate(t, "persist-one", testPerms(), Limits{Period: "daily", MaxRequests: 5})
	if _, aerr := Authorize(full1, "203.0.113.9"); aerr != nil {
		t.Fatalf("鉴权应通过：%+v", aerr)
	}
	// 等待 1.5s 去抖落盘完成。
	waitFlushed(t)

	// 重新 Init 后仍可读取且用量保留。
	Init(dir)
	got, ok := Get(v1.ID)
	if !ok {
		t.Fatal("重新 Init 后应能读取密钥")
	}
	if got.Name != "persist-one" || got.Mask != v1.Mask {
		t.Fatalf("重启后基本信息丢失：%+v", got)
	}
	if !reflect.DeepEqual(got.Permissions, v1.Permissions) || got.Limits != v1.Limits {
		t.Fatalf("重启后权限/限制丢失：%+v / %+v", got.Permissions, got.Limits)
	}
	if got.Usage.Requests != 1 || got.Usage.Window != "2026-12-27" || got.LastIP != "203.0.113.9" {
		t.Fatalf("重启后用量丢失：%+v lastIP=%q", got.Usage, got.LastIP)
	}
	if _, aerr := Authorize(full1, "203.0.113.9"); aerr != nil {
		t.Fatalf("重启后旧密钥应仍可鉴权：%+v", aerr)
	}

	// 管理操作立即同步落盘。
	full2, v2 := mustCreate(t, "persist-two", testPerms(), Limits{})
	nm := "renamed-two"
	if _, err := Update(v2.ID, &nm, nil, nil); err != nil {
		t.Fatalf("Update 失败：%v", err)
	}
	Init(dir)
	if got2, ok := Get(v2.ID); !ok || got2.Name != "renamed-two" {
		t.Fatalf("Update 应已立即落盘：%+v ok=%v", got2, ok)
	}

	newFull, _, err := Rotate(v2.ID)
	if err != nil {
		t.Fatalf("Rotate 失败：%v", err)
	}
	Init(dir)
	if _, aerr := Authorize(full2, ""); aerr == nil || aerr.Code != "invalid_api_key" {
		t.Fatalf("重启后旧密钥应失效：%+v", aerr)
	}
	if _, aerr := Authorize(newFull, ""); aerr != nil {
		t.Fatalf("重启后新密钥应可用：%+v", aerr)
	}

	if _, err := Revoke(v2.ID); err != nil {
		t.Fatalf("Revoke 失败：%v", err)
	}
	Init(dir)
	if got2, _ := Get(v2.ID); got2.RevokedAt == 0 {
		t.Fatal("Revoke 应已立即落盘")
	}
	if _, aerr := Authorize(newFull, ""); aerr == nil || aerr.Code != "key_revoked" {
		t.Fatalf("重启后已撤销密钥应被拒绝：%+v", aerr)
	}

	if err := Remove(v2.ID); err != nil {
		t.Fatalf("Remove 失败：%v", err)
	}
	Init(dir)
	if _, ok := Get(v2.ID); ok {
		t.Fatal("Remove 应已立即落盘")
	}

	// Init 到另一个空目录应重置内存状态。
	Init(t.TempDir())
	if list := List(); list == nil || len(list) != 0 {
		t.Fatalf("Init 新目录后应为空列表（非 nil）：%#v", list)
	}
}

// TestPersistenceBackupFallback 验证主文件损坏时回退 .bak，备份也损坏时以空库启动。
func TestPersistenceBackupFallback(t *testing.T) {
	dir := testEnv(t)
	freezeNow(time.Date(2026, 12, 27, 10, 0, 0, 0, time.UTC))

	_, v1 := mustCreate(t, "first", testPerms(), Limits{})
	_, v2 := mustCreate(t, "second", testPerms(), Limits{})
	path := filepath.Join(dir, "agent-keys.json")

	// 主文件损坏 → 从 .bak 恢复（.bak 是第二次写入前的副本，仅含 first）。
	if err := os.WriteFile(path, []byte("{not json"), 0600); err != nil {
		t.Fatalf("写入损坏主文件失败：%v", err)
	}
	Init(dir)
	if _, ok := Get(v1.ID); !ok {
		t.Fatal("主文件损坏时应从 .bak 恢复 first")
	}
	if _, ok := Get(v2.ID); ok {
		t.Fatal("主文件损坏后应只恢复 .bak 中的密钥")
	}

	// 主文件与备份都损坏 → 以空库启动。
	if err := os.WriteFile(path, []byte("garbage"), 0600); err != nil {
		t.Fatalf("写入损坏主文件失败：%v", err)
	}
	if err := os.WriteFile(path+".bak", []byte("also garbage"), 0600); err != nil {
		t.Fatalf("写入损坏备份失败：%v", err)
	}
	Init(dir)
	if list := List(); list == nil || len(list) != 0 {
		t.Fatalf("全部损坏时应以空库启动：%#v", list)
	}
	if count, active := Summary(); count != 0 || active != 0 {
		t.Fatalf("全部损坏时 Summary 应为 (0,0)，实际 (%d,%d)", count, active)
	}

	// 文件不存在 → 空库。
	Init(t.TempDir())
	if list := List(); list == nil || len(list) != 0 {
		t.Fatalf("文件不存在时应为空列表（非 nil）：%#v", list)
	}
}

package update

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCheckInstallDirWritable(t *testing.T) {
	dir := t.TempDir()
	if err := checkInstallDirWritable(dir); err != nil {
		t.Fatalf("可写目录应通过预检：%v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("读取临时目录失败：%v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("预检不应留下文件：%v", entries)
	}
	missing := filepath.Join(dir, "missing")
	err = checkInstallDirWritable(missing)
	if err == nil {
		t.Fatal("不存在的目录应预检失败")
	}
	if !strings.Contains(err.Error(), "不可写") {
		t.Fatalf("错误应说明目录不可写：%v", err)
	}
}

func TestExplainInstallDirError(t *testing.T) {
	dir := "/opt/ccp-console"
	cases := []struct {
		err  error
		want string
	}{
		{&os.PathError{Op: "open", Path: dir + "/ccp-console.new", Err: errors.New("read-only file system")}, "只读"},
		{&os.PathError{Op: "open", Path: dir + "/ccp-console.new", Err: fs.ErrPermission}, "没有写权限"},
		{&os.PathError{Op: "open", Path: dir + "/ccp-console.new", Err: errors.New("no space left on device")}, "不可写"},
	}
	for _, tc := range cases {
		got := explainInstallDirError(dir, tc.err).Error()
		if !strings.Contains(got, dir) || !strings.Contains(got, tc.want) {
			t.Fatalf("错误文案应包含目录与原因（%s）：%s", tc.want, got)
		}
	}
}

func TestRestartMode(t *testing.T) {
	t.Setenv("CCP_UPDATE_RESTART_MODE", "")
	t.Setenv("INVOCATION_ID", "")
	if got := restartMode(); got != "spawn" {
		t.Fatalf("默认应为 spawn，实际 %q", got)
	}
	t.Setenv("INVOCATION_ID", "invocation-id")
	if got := restartMode(); got != "systemd" {
		t.Fatalf("systemd 环境应识别为 systemd，实际 %q", got)
	}
	t.Setenv("CCP_UPDATE_RESTART_MODE", "spawn")
	if got := restartMode(); got != "spawn" {
		t.Fatalf("显式 spawn 应优先，实际 %q", got)
	}
	t.Setenv("CCP_UPDATE_RESTART_MODE", "systemd")
	if got := restartMode(); got != "systemd" {
		t.Fatalf("显式 systemd 应优先，实际 %q", got)
	}
}

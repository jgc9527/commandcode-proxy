package update

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// executablePath 返回解析符号链接后的当前可执行文件路径。
func executablePath() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	if resolved, evalErr := filepath.EvalSymlinks(exe); evalErr == nil {
		exe = resolved
	}
	return exe, nil
}

// checkInstallDirWritable 预检可执行文件所在目录是否可写：
// 自更新需要在该目录创建 <exe>.new / <exe>.old 并原子替换。
func checkInstallDirWritable(dir string) error {
	f, err := os.CreateTemp(dir, ".ccp-update-probe-*")
	if err != nil {
		return explainInstallDirError(dir, err)
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return nil
}

// explainInstallDirError 把只读文件系统 / 权限不足等写入错误翻译为可执行的修复提示。
func explainInstallDirError(dir string, err error) error {
	low := strings.ToLower(err.Error())
	switch {
	case strings.Contains(low, "read-only"), strings.Contains(low, "readonly"):
		return fmt.Errorf("安装目录 %s 为只读，无法写入更新文件（%v）。systemd 部署请重新运行安装脚本（会为服务开放安装目录写权限），或手动下载新版本替换二进制", dir, err)
	case errors.Is(err, fs.ErrPermission), strings.Contains(low, "permission denied"), strings.Contains(low, "access is denied"):
		return fmt.Errorf("当前运行用户对安装目录 %s 没有写权限（%v）。请重新运行安装脚本修正目录属主，或手动下载新版本替换二进制", dir, err)
	default:
		return fmt.Errorf("安装目录 %s 不可写，无法写入更新文件（%v）。请重新运行安装脚本或以管理员/root 手动替换二进制", dir, err)
	}
}

// isFsWriteError 判断错误是否来自文件系统写入（*os.PathError），用于补充安装目录提示。
func isFsWriteError(err error) bool {
	var pe *os.PathError
	return errors.As(err, &pe)
}

// restartMode 返回替换完成后的重启方式：
// systemd 下退出非零码交给 systemd（Restart=always / on-failure）重启；
// 其余环境默认拉起新进程后退出。
func restartMode() string {
	if v := strings.ToLower(strings.TrimSpace(os.Getenv("CCP_UPDATE_RESTART_MODE"))); v != "" {
		return v
	}
	if os.Getenv("INVOCATION_ID") != "" {
		return "systemd"
	}
	return "spawn"
}

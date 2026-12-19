#!/usr/bin/env bash
# CCP 控制台（commandcode-proxy v2）Linux 一键安装脚本 —— 下载预编译二进制并交给 systemd 托管。
#
# 用法：
#   curl -fsSL https://raw.githubusercontent.com/jgc9527/commandcode-proxy/master/scripts/install-linux.sh | sudo bash
#
# 可选环境变量：
#   CCP_VERSION=v2.0.0        指定版本（默认 latest，即最新 Release）
#   CCP_INSTALL_DIR=/opt/ccp-console   二进制安装目录
#   CCP_DATA_DIR=/var/lib/ccp-console  运行数据目录（config.json 等）
#   CCP_PORT=3050 / CCP_HOST=0.0.0.0   监听端口/地址
#   CCP_REPO=jgc9527/commandcode-proxy GitHub 仓库
#   CCP_RELEASE_BASE=...      覆盖下载基址（镜像/内网；默认 GitHub Releases）
#
# 卸载：sudo bash install-linux.sh --uninstall
set -euo pipefail

REPO="${CCP_REPO:-jgc9527/commandcode-proxy}"
INSTALL_DIR="${CCP_INSTALL_DIR:-/opt/ccp-console}"
DATA_DIR="${CCP_DATA_DIR:-/var/lib/ccp-console}"
SERVICE_NAME="${CCP_SERVICE_NAME:-ccp-console}"
PORT="${CCP_PORT:-3050}"
HOST="${CCP_HOST:-0.0.0.0}"
VERSION="${CCP_VERSION:-latest}"
SERVICE_USER="${CCP_SERVICE_USER:-ccp}"
BIN_NAME="ccp-console"
UNIT_FILE="/etc/systemd/system/${SERVICE_NAME}.service"

say()  { printf '\033[1;34m[ccp]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[ccp]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[ccp]\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  sed -n '2,16p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//' || true
  exit 0
}

# ── 参数 ──
for arg in "$@"; do
  case "$arg" in
    -h|--help) usage ;;
    --uninstall) UNINSTALL=1 ;;
    *) die "未知参数：$arg（用 --help 查看用法）" ;;
  esac
done

[ "$(id -u)" -eq 0 ] || die "请用 root 运行（curl … | sudo bash）"
command -v systemctl >/dev/null 2>&1 || die "未找到 systemctl：本脚本面向 systemd 发行版；无 systemd 请直接用二进制或 Docker"

# ── 卸载 ──
if [ "${UNINSTALL:-0}" = "1" ]; then
  say "停止并移除 ${SERVICE_NAME} …"
  systemctl disable --now "${SERVICE_NAME}" 2>/dev/null || true
  rm -f "$UNIT_FILE"
  systemctl daemon-reload || true
  rm -rf "$INSTALL_DIR" "$DATA_DIR"
  say "已卸载（服务、${INSTALL_DIR}、${DATA_DIR} 均已删除）。"
  exit 0
fi

# ── 架构 ──
case "$(uname -m)" in
  x86_64|amd64)  ASSET="ccp-console-linux-x64" ;;
  aarch64|arm64) ASSET="ccp-console-linux-arm64" ;;
  *) die "不支持的架构：$(uname -m)（仅支持 x86_64 / aarch64）" ;;
esac

# ── 下载工具 ──
if command -v curl >/dev/null 2>&1; then
  DL() { curl -fsSL --retry 3 --retry-delay 2 -o "$2" "$1"; }
elif command -v wget >/dev/null 2>&1; then
  DL() { wget -q -O "$2" "$1"; }
else
  die "需要 curl 或 wget"
fi

# ── 下载基址 ──
if [ "$VERSION" = "latest" ]; then
  BASE="${CCP_RELEASE_BASE:-https://github.com/${REPO}/releases/latest/download}"
else
  BASE="${CCP_RELEASE_BASE:-https://github.com/${REPO}/releases/download}/${VERSION}"
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

say "下载 ${ASSET}（${VERSION}）…"
DL "${BASE}/${ASSET}" "${TMP}/${ASSET}" || die "下载失败：${BASE}/${ASSET}"
say "下载 checksums.txt …"
DL "${BASE}/checksums.txt" "${TMP}/checksums.txt" || die "下载失败：${BASE}/checksums.txt（Release 未提供校验和，拒绝安装）"

# ── 强制校验 SHA-256 ──
if command -v sha256sum >/dev/null 2>&1; then
  SHA() { sha256sum "$1" | awk '{print $1}'; }
elif command -v shasum >/dev/null 2>&1; then
  SHA() { shasum -a 256 "$1" | awk '{print $1}'; }
else
  die "缺少 sha256sum / shasum，无法校验下载文件"
fi
EXPECTED="$(awk -v f="$ASSET" '$2==f || $2==("*" f) {print $1; exit}' "${TMP}/checksums.txt")"
[ -n "$EXPECTED" ] || die "checksums.txt 中找不到 ${ASSET} 的校验和"
ACTUAL="$(SHA "${TMP}/${ASSET}")"
[ "$ACTUAL" = "$EXPECTED" ] || die "SHA-256 校验失败！期望 ${EXPECTED}，实际 ${ACTUAL}（下载可能被篡改或损坏）"
say "SHA-256 校验通过 ✓"

# ── 系统用户 ──
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  if command -v useradd >/dev/null 2>&1; then
    NOLOGIN="$(command -v nologin || echo /usr/sbin/nologin)"
    useradd --system --no-create-home --shell "$NOLOGIN" "$SERVICE_USER"
  else
    adduser -S -D -H -s /sbin/nologin "$SERVICE_USER" 2>/dev/null || die "无法创建系统用户 ${SERVICE_USER}"
  fi
  say "已创建系统用户 ${SERVICE_USER}"
fi

# ── 安装 ──
say "安装到 ${INSTALL_DIR} …"
mkdir -p "$INSTALL_DIR" "$DATA_DIR"
install -m 0755 "${TMP}/${ASSET}" "${INSTALL_DIR}/${BIN_NAME}"
chown -R "${SERVICE_USER}:${SERVICE_USER}" "$DATA_DIR"
chmod 0700 "$DATA_DIR"
# 保留 LICENSE（如果 Release 里有）—— 本仓库 Release 只发布二进制与校验和，此处跳过。
[ -f "${TMP}/LICENSE" ] && install -m 0644 "${TMP}/LICENSE" "${INSTALL_DIR}/LICENSE" || true

# ── systemd unit ──
say "写入 ${UNIT_FILE} …"
cat > "$UNIT_FILE" <<EOF
[Unit]
Description=CCP 控制台（Command Code Proxy v2）
Documentation=https://github.com/${REPO}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
Environment=CCP_ROOT=${DATA_DIR}
Environment=PORT=${PORT}
Environment=HOST=${HOST}
ExecStart=${INSTALL_DIR}/${BIN_NAME}
Restart=on-failure
RestartSec=2
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${DATA_DIR}
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now "${SERVICE_NAME}"

# ── 等待启动并打印信息 ──
say "等待服务启动 …"
READY=0
for _ in $(seq 1 30); do
  if command -v curl >/dev/null 2>&1 && curl -fsS -o /dev/null --max-time 2 "http://127.0.0.1:${PORT}/health" 2>/dev/null; then READY=1; break; fi
  sleep 0.5
done

IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
[ -n "${IP:-}" ] || IP="127.0.0.1"
TOKEN="$(sed -n 's/.*"adminToken"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${DATA_DIR}/config.json" 2>/dev/null | head -1 || true)"

echo
say "安装完成 ✓"
say "  控制台:   http://${IP}:${PORT}/ui/"
say "  健康检查: http://${IP}:${PORT}/health"
say "  配置文件: ${DATA_DIR}/config.json"
if [ -n "$TOKEN" ]; then
  say "  管理令牌: ${TOKEN}"
else
  say "  管理令牌: 首次启动后生成，查看：sudo grep adminToken ${DATA_DIR}/config.json"
fi
say "  查看日志: journalctl -u ${SERVICE_NAME} -f"
say "  重启服务: systemctl restart ${SERVICE_NAME}"
say "  卸载:     sudo bash $0 --uninstall"
if [ "$READY" != "1" ]; then
  warn "服务尚未在 5 秒内就绪，请查看：journalctl -u ${SERVICE_NAME} -n 50"
  exit 1
fi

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
  sed -n '2,14p' "$0" 2>/dev/null | sed 's/^# \{0,1\}//' || true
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

# ── 下载（带进度条） ──
# 进度条写 stderr（\r 覆盖同一行）；非交互环境（非 TTY）自动退化为静默下载。
has_curl=0; command -v curl >/dev/null 2>&1 && has_curl=1
has_wget=0; command -v wget >/dev/null 2>&1 && has_wget=1
[ "$has_curl" = 1 ] || [ "$has_wget" = 1 ] || die "需要 curl 或 wget"

# 读取 URL 的 Content-Length（跟随重定向；拿不到返回空）
content_length() {
  local url="$1" len=""
  if [ "$has_curl" = 1 ]; then
    len="$(curl -fsIL --max-time 15 "$url" 2>/dev/null | tr -d '\r' | awk 'BEGIN{IGNORECASE=1} /^content-length:[[:space:]]*[0-9]+/ {v=$2} END{print v}')"
  elif [ "$has_wget" = 1 ]; then
    len="$(wget --spider -S --max-time 15 "$url" 2>&1 | tr -d '\r' | awk 'BEGIN{IGNORECASE=1} /content-length:/ {v=$2} END{print v}')"
  fi
  case "$len" in ''|*[!0-9]*) echo "" ;; *) echo "$len" ;; esac
}

fmt_bytes() {
  awk -v b="${1:-0}" 'BEGIN{
    if (b >= 1073741824) printf "%.2f GB", b / 1073741824;
    else if (b >= 1048576) printf "%.1f MB", b / 1048576;
    else if (b >= 1024) printf "%.1f KB", b / 1024;
    else printf "%d B", b;
  }'
}

now_ms() {
  local ms=""
  ms="$(date +%s%3N 2>/dev/null || true)"
  case "$ms" in ''|*[!0-9]*) ms=$(( $(date +%s) * 1000 )) ;; esac
  echo "$ms"
}

file_size() {
  local f="$1" n=0
  if [ -f "$f" ]; then n="$(wc -c < "$f" 2>/dev/null || echo 0)"; n="${n// /}"; fi
  echo "${n:-0}"
}

# 画一行进度： [####----] 45%  73.6 MB / 163.3 MB  12.4 MB/s  剩余 7s
draw_progress() {
  local size="$1" total="$2" speed="$3" width=28 pct=0 filled=0 bar="" i=0 line=""
  if [ -n "$total" ] && [ "$total" -gt 0 ] 2>/dev/null; then
    pct=$(( size * 100 / total ))
    [ "$pct" -gt 100 ] && pct=100
    filled=$(( pct * width / 100 ))
    while [ "$i" -lt "$width" ]; do
      if [ "$i" -lt "$filled" ]; then bar="${bar}#"; else bar="${bar}-"; fi
      i=$(( i + 1 ))
    done
    line="$(printf '  [%s] %3d%%  %s / %s' "$bar" "$pct" "$(fmt_bytes "$size")" "$(fmt_bytes "$total")")"
    if [ "${speed:-0}" -gt 0 ] 2>/dev/null; then
      line="$line  $(fmt_bytes "$speed")/s"
      local eta=$(( (total - size) / speed ))
      [ "$eta" -gt 0 ] && line="$line  剩余 ${eta}s"
    fi
  else
    line="  $(fmt_bytes "$size")"
    if [ "${speed:-0}" -gt 0 ] 2>/dev/null; then line="$line  $(fmt_bytes "$speed")/s"; fi
  fi
  printf '\r\033[K%s' "$line" >&2
}

# DL <url> <out>：下载并在 TTY 上显示进度条
DL() {
  local url="$1" out="$2" total=""
  total="$(content_length "$url")"
  # 非交互环境：静默下载
  if [ ! -t 2 ]; then
    if [ "$has_curl" = 1 ]; then
      curl -fsSL --retry 3 --retry-delay 2 -o "$out" "$url"
    else
      wget -q -O "$out" "$url"
    fi
    return $?
  fi
  # 交互：后台下载 + 轮询文件大小刷新进度条（后台任务不读 stdin，避免抢走脚本输入）
  local pid rc=0
  if [ "$has_curl" = 1 ]; then
    curl -fsSL --retry 3 --retry-delay 2 -o "$out" "$url" </dev/null &
  else
    wget -q -O "$out" "$url" </dev/null &
  fi
  pid=$!
  local last_ms last_size size=0 speed=0 cur_ms
  last_ms="$(now_ms)"; last_size=0
  while kill -0 "$pid" 2>/dev/null; do
    size="$(file_size "$out")"
    cur_ms="$(now_ms)"
    if [ $(( cur_ms - last_ms )) -ge 500 ]; then
      speed=$(( (size - last_size) * 1000 / (cur_ms - last_ms) ))
      [ "$speed" -lt 0 ] && speed=0
      last_ms="$cur_ms"; last_size="$size"
    fi
    draw_progress "$size" "$total" "$speed"
    sleep 0.2
  done
  wait "$pid" || rc=$?
  size="$(file_size "$out")"
  if [ "$rc" -eq 0 ]; then
    if [ -n "$total" ] && [ "$total" -gt 0 ] 2>/dev/null; then
      draw_progress "$total" "$total" 0
    else
      draw_progress "$size" "" 0
    fi
    printf '\n' >&2
  else
    printf '\n' >&2
  fi
  return "$rc"
}

# ── 下载基址 ──
if [ "$VERSION" = "latest" ]; then
  BASE="${CCP_RELEASE_BASE:-https://github.com/${REPO}/releases/latest/download}"
else
  BASE="${CCP_RELEASE_BASE:-https://github.com/${REPO}/releases/download}/${VERSION}"
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"; rm -f "${INSTALL_DIR}/.${BIN_NAME}.install"' EXIT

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
# 先装到同目录临时名再原子改名：服务运行中也能安全替换旧二进制（避免 Text file busy）
install -m 0755 "${TMP}/${ASSET}" "${INSTALL_DIR}/.${BIN_NAME}.install"
mv -f "${INSTALL_DIR}/.${BIN_NAME}.install" "${INSTALL_DIR}/${BIN_NAME}"
# 自更新需要在安装目录创建 .new / .old 并原子替换二进制：目录属主交给服务用户
chown -R "${SERVICE_USER}:${SERVICE_USER}" "$INSTALL_DIR"
chmod 0755 "$INSTALL_DIR"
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
Environment=CCP_UPDATE_RESTART_MODE=systemd
ExecStart=${INSTALL_DIR}/${BIN_NAME}
Restart=on-failure
RestartSec=2
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=${DATA_DIR} ${INSTALL_DIR}
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable "${SERVICE_NAME}"
# 用 restart 而非 enable --now：已运行的服务也会加载新的二进制与 unit（ReadWritePaths 等）
systemctl restart "${SERVICE_NAME}"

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

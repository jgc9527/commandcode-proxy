# ── 阶段 1：构建 WebUI（Umi Max / antd 6 / ProComponents 3） ──
FROM node:22-alpine AS ui
WORKDIR /ui
COPY ui/package.json ui/package-lock.json ui/.npmrc ./
RUN npm ci --no-audit --no-fund
COPY ui/ ./
RUN npm run build

# ── 阶段 2：构建 Go 后端（内嵌 UI 产物，静态二进制） ──
FROM golang:1.24-alpine AS gobuild
WORKDIR /src
COPY backend/ ./
COPY --from=ui /ui/dist ./cmd/ccp-console/ui-dist
RUN go run ./cmd/genbundle ./cmd/ccp-console/ui-dist
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -tags embedui -ldflags "-s -w" -o /out/ccp-console ./cmd/ccp-console

# ── 阶段 3：运行时（alpine：ca-certificates 供上游 TLS 校验；wget 供健康检查） ──
FROM alpine:3.20
RUN apk add --no-cache ca-certificates wget
WORKDIR /app
COPY --from=gobuild /out/ccp-console /app/ccp-console
EXPOSE 3050
ENV PORT=3050 HOST=0.0.0.0 CCP_ROOT=/app
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --spider http://127.0.0.1:3050/health || exit 1
CMD ["/app/ccp-console"]

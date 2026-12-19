# ── 阶段 1：构建 WebUI（Umi Max / antd 6 / ProComponents 3） ──
FROM node:22-alpine AS ui
WORKDIR /ui
COPY ui/package.json ui/package-lock.json ui/.npmrc ./
RUN npm ci --no-audit --no-fund
COPY ui/ ./
RUN npm run build

# ── 阶段 2：运行时（零依赖 Node；WebUI 以 server/ui-bundle.mjs 内嵌，或放 web/dist） ──
FROM node:22-alpine
WORKDIR /app
COPY package.json proxy.mjs ./
COPY server ./server
COPY --from=ui /ui/dist ./web/dist
EXPOSE 3050
ENV PORT=3050 HOST=0.0.0.0 CCP_ROOT=/app
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget --spider http://127.0.0.1:3050/health || exit 1
CMD ["node", "proxy.mjs"]

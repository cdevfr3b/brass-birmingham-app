# Render 免费层纯后端联机容器：node:22 内置 node:sqlite，无需 better-sqlite3 原生编译。
# 不打包 packages/web（29MB 图片素材）——静态 PWA 走 GitHub Pages，本容器只提供 /ws + /health。
FROM node:22-slim

WORKDIR /app

# ① 先只复制依赖清单，利用 Docker 层缓存；--ignore-scripts 跳过 better-sqlite3 等原生编译。
COPY package.json package-lock.json ./
COPY packages/engine/package.json packages/engine/
COPY packages/protocol/package.json packages/protocol/
COPY packages/llm/package.json packages/llm/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
RUN npm ci --ignore-scripts

# ② 复制构建配置与纯后端所需源码（engine / protocol / llm / server）。
COPY tsconfig.base.json ./
COPY packages/engine packages/engine
COPY packages/protocol packages/protocol
COPY packages/llm packages/llm
COPY packages/server packages/server

# ③ 预编译 dist/main.mjs，避免云端 vite-node 冷启动导致健康检查超时。
RUN npm run build -w @brass/server

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=10000 \
    DB_PATH=/tmp/brass.db \
    BRASS_AI_PACE_MS=2000 \
    BRASS_ROUND_BREAK_MS=2500

EXPOSE 10000

CMD ["node", "packages/server/scripts/start-server.mjs"]

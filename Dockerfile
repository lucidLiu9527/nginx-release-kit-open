# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS build
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g pnpm@10.28.0
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build && rm -rf .pnpm-store .cache

FROM node:24-bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends nginx ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app /app

ENV NODE_ENV=production \
    NGRK_ROOT=/app \
    NGRK_RUNTIME_ROOT=/data/runtime \
    NGRK_NGINX_BINARY=/usr/sbin/nginx \
    NGRK_CONSOLE_HOST=0.0.0.0 \
    NGRK_WORKER_HOST=0.0.0.0 \
    NGRK_QUICK_PORT=8080 \
    NGRK_PUBLIC_HOST=localhost \
    NGINX_RELEASE_KIT_DOCKER=1

RUN mkdir -p /data/runtime /var/www
VOLUME ["/data", "/var/www"]
EXPOSE 3210 8080 8081 8082 8083 8084 8085 8086 8087 8088 8089 8090

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:3210/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "scripts/start.mjs"]

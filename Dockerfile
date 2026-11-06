# syntax=docker/dockerfile:1
# Official multi-architecture image; only the connector and CA bundle enter runtime.
FROM cloudflare/cloudflared:2026.10.0 AS cloudflared

# Keep build/runtime Node ABI and Debian libc identical for better-sqlite3.
FROM node:24.15.0-bookworm-slim AS build
WORKDIR /app

# Native build tools stay in this stage; no credentials are needed at build time.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json vite.config.ts index.html ./
COPY server/ ./server/
COPY shared/ ./shared/
COPY web/ ./web/
RUN npm run build \
    && npm prune --omit=dev --no-audit --no-fund \
    && npm cache clean --force

FROM node:24.15.0-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    DATABASE_PATH=/app/data/uploader.sqlite \
    DOTENV_CONFIG_QUIET=true

COPY --from=cloudflared /usr/local/bin/cloudflared /usr/local/bin/cloudflared
COPY --from=cloudflared /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --chmod=0555 docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
COPY docker/ ./docker/

# Code is root-owned; the unprivileged process can only write persistent data.
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# esbuild does not copy SQL; db.ts resolves this path when running its bundle.
COPY --from=build /app/server/schema.sql ./server/schema.sql
COPY --from=build /app/server/schema-v2.sql ./server/schema-v2.sql
COPY --from=build /app/server/schema-v3.sql ./server/schema-v3.sql
COPY --from=build /app/server/schema-v4.sql ./server/schema-v4.sql
RUN mkdir -p /app/data \
    && chown node:node /app/data \
    && chmod 0700 /app/data
VOLUME ["/app/data"]
USER 1000:1000
EXPOSE 3000

# Readiness is cached by the app; probes do not request a Google token themselves.
# An unhealthy container must not trigger automatic restart loops on OAuth errors.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD ["node", "--input-type=module", "-e", "try { const response = await fetch('http://127.0.0.1:' + (process.env.PORT || '3000') + '/health/ready', { signal: AbortSignal.timeout(3000) }); process.exit(response.ok ? 0 : 1); } catch { process.exit(1); }"]
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "--enable-source-maps", "dist/server/main.js"]

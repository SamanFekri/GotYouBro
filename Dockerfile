# syntax=docker/dockerfile:1

# Build stages: toolchain → deps → (server-build ‖ webapp-build), plus prod-deps for the runtime.
# Each app builds in its own stage from only its own source, so editing one doesn't rebuild the
# other, and dependencies are reinstalled only when a manifest or the lockfile changes.
# Type-checking is not done here (tsc --noCheck emits identical JS): run `npm run typecheck` locally/CI.

# ---------- Toolchain: only needed if a prebuilt better-sqlite3 binary is unavailable ----------
FROM node:22-bookworm-slim AS toolchain
WORKDIR /app
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    rm -f /etc/apt/apt.conf.d/docker-clean \
  && apt-get update && apt-get install -y --no-install-recommends python3 make g++

# ---------- All dependencies (dev included) for building; manifests only, never source ----------
FROM toolchain AS deps
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY webapp/package.json webapp/
RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund

# ---------- Server: TypeScript → JavaScript (no type-check) ----------
FROM deps AS server-build
WORKDIR /app/server
COPY server/tsconfig.json server/tsconfig.build.json ./
COPY server/src ./src
RUN npx --no-install tsc -p tsconfig.build.json --noCheck

# ---------- Web App: static build ----------
FROM deps AS webapp-build
COPY webapp webapp
RUN npm run build -w webapp

# ---------- Production dependencies for the server only ----------
# The root manifest is narrowed to the server workspace so none of the Web App's
# (build-time) dependencies end up in the runtime image; versions still come from the lockfile.
FROM toolchain AS prod-deps
COPY package.json package-lock.json ./
COPY server/package.json server/
RUN --mount=type=cache,target=/root/.npm \
    node -e "const f='package.json',p=require('./'+f);p.workspaces=['server'];require('fs').writeFileSync(f,JSON.stringify(p))" \
  && npm install --omit=dev --no-audit --no-fund \
  && mkdir -p server/node_modules

# ---------- Runtime: Node.js + SQLite, nothing else ----------
FROM node:22-bookworm-slim
# tini runs as PID 1: it forwards signals to Node and reaps orphaned processes. Node only reaps the
# children it spawns itself, so as PID 1 every orphan in the container (health checks killed on
# timeout, `docker exec` leftovers) would stay a zombie forever.
RUN apt-get update && apt-get install -y --no-install-recommends tini \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=6969 \
    DATABASE_URL=file:/app/data/gotyoubro.db \
    WEBAPP_DIST=/app/webapp/public
WORKDIR /app

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/server/node_modules ./server/node_modules
COPY server/package.json ./server/package.json
COPY server/drizzle ./server/drizzle
COPY --from=server-build /app/server/dist ./server/dist
COPY --from=webapp-build /app/webapp/.output/public ./webapp/public

COPY --chmod=755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN mkdir -p /app/data && chown -R node:node /app/data
VOLUME ["/app/data"]
EXPOSE 6969

# Exec form (no /bin/sh wrapper): when a shell-form check times out Docker kills the shell, and its
# `node` child is orphaned into the container. The check also gives up on its own after 4s, before
# Docker's 5s timeout, so Docker never has to kill it.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||6969)+'/ready',{signal:AbortSignal.timeout(4000)}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

WORKDIR /app/server
# tini (PID 1) → the entrypoint fixes /app/data ownership, then execs the app as the non-root `node` user.
ENTRYPOINT ["/usr/bin/tini", "--", "docker-entrypoint.sh"]
CMD ["node", "dist/index.js"]

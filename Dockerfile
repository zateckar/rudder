# Base images are pinned by digest so a rebuild of the same commit produces the
# same image; the tag beside each digest is for people. .github/dependabot.yml
# proposes new digests and versions, so the pins do not quietly go stale.
#
# Worker architecture is independent of the control-plane image architecture.
FROM --platform=$BUILDPLATFORM golang:1.27.5-alpine@sha256:8a75a689dd0c842764e6df05ff6d8a06fd2c2824f3668352f747bef28e6b39fa AS worker-build
WORKDIR /worker
COPY worker/ ./
RUN set -eu; \
    for arch in amd64 arm64; do \
      mkdir -p "/out/$arch"; \
      for binary in rudder-app-proxy rudder-app-runtime; do \
        CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -trimpath -buildvcs=false -ldflags="-s -w" \
          -o "/out/$arch/$binary" "./cmd/$binary"; \
      done; \
      (cd "/out/$arch" && sha256sum rudder-app-proxy rudder-app-runtime) > "/out/$arch.checksums"; \
      tar -czf "/out/$arch.tar.gz" -C "/out/$arch" rudder-app-proxy rudder-app-runtime; \
    done

# ── Build stage ──────────────────────────────────────────────────────────────
FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS bun-base

FROM bun-base AS builder

WORKDIR /app

# Copy package files first for layer caching
COPY package.json bun.lock ./

# Install all dependencies (including devDependencies for build)
RUN bun install --frozen-lockfile

# Copy source code
COPY . .

# Build the SvelteKit application
RUN bun run build

# A second install over the builder tree leaves development packages behind.
FROM bun-base AS runtime-deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --omit=peer --frozen-lockfile --ignore-scripts

# ── Production stage ────────────────────────────────────────────────────────
FROM bun-base AS production

WORKDIR /app

# Install runtime dependencies
RUN apk add --no-cache openssh-client

# Create non-root user
RUN addgroup -g 1001 -S rudder && \
    adduser -S rudder -u 1001 -G rudder

# Copy built application and dependencies
COPY --from=builder --chown=rudder:rudder /app/build ./build
COPY --from=runtime-deps /app/node_modules ./node_modules
# Client code is bundled by Vite. Monaco loads its own workers and assets at runtime.
COPY --from=builder /app/node_modules/monaco-editor/min/vs ./node_modules/monaco-editor/min/vs
COPY --from=builder /app/node_modules/monaco-editor/package.json /app/node_modules/monaco-editor/LICENSE /app/node_modules/monaco-editor/ThirdPartyNotices.txt ./node_modules/monaco-editor/
COPY --from=builder --chown=rudder:rudder /app/package.json ./
# The entry point: adapter-node's own build/index.js cannot serve WebSocket
# upgrades, so the container terminal and `kubectl exec` would hang. server.js
# is that handler plus one `upgrade` listener.
COPY --from=builder --chown=rudder:rudder /app/server.js ./

# Keep the migration journal and SQL, omit development schema snapshots.
COPY --from=builder /app/drizzle/*.sql ./drizzle/
COPY --from=builder /app/drizzle/meta/_journal.json ./drizzle/meta/
COPY --from=worker-build /out/amd64.tar.gz /out/arm64.tar.gz /out/*.checksums ./worker-assets/

# Create data directory for SQLite database
RUN mkdir -p /app/data && chown rudder:rudder /app/data

# ── Proxy-aware defaults ─────────────────────────────────────────────────────
# PROTOCOL_HEADER lets the node adapter learn the real scheme from an upstream
# HTTPS proxy, so `secure` session cookies are set correctly.
#
# HOST_HEADER is deliberately NOT set.  Trusting X-Forwarded-Host means the
# request origin — which SvelteKit's CSRF check and the OIDC redirect URL are
# both derived from — is attacker-controlled unless a proxy always overwrites
# that header.  Set ORIGIN to your external URL instead, e.g.
#   ORIGIN=https://rudder.example.com
# Only add HOST_HEADER=X-Forwarded-Host if you serve several hostnames AND a
# trusted proxy strips client-supplied values.
#
# ADDRESS_HEADER is not set here either, for the same reason: a client-supplied
# X-Forwarded-For would let an attacker pick their own rate-limit bucket. But
# because PROTOCOL_HEADER below declares this deployment proxied, every request
# appears to come from the proxy, so the login per-address limit cannot tell
# callers apart — the app detects that from these two variables (never from the
# request, which the caller controls), logs it once, and falls back to the
# per-username limit rather than locking out every user at once. Set
# ADDRESS_HEADER=X-Forwarded-For once your proxy is known to *overwrite* the
# header rather than append to whatever the client sent.
ENV PROTOCOL_HEADER=X-Forwarded-Proto

# The port EXPOSE advertises has to be the one the server actually binds.
# `server.js` reads PORT and falls back to 7244 — the dev-server port — so
# without this the image listened on 7244 while declaring 3000, and a plain
# `docker run -p 3000:3000` reached nothing. It worked only because
# docker-compose.yml sets PORT=3000 itself, which made the image depend on its
# own compose file to be correct.
ENV PORT=3000

# Switch to non-root user
USER rudder

# Expose port
EXPOSE 3000

# Start the application
CMD ["bun", "run", "server.js"]

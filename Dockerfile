# Mobile Browser Lab — OS-Agnostic Linux Docker Images
#
# Targets:
#   1. zero-install (default): Bare Debian slim with ONLY ca-certificates + curl + tar (NO Node!)
#      Demonstrates pulling and executing the full Android + iOS lab directly via `curl ... | sh`.
#        docker build -t mobile-browser-lab .
#        docker run --rm -p 8787:8787 -e MBL_SITE_URL=http://host.docker.internal:8787 mobile-browser-lab
#
#   2. alpine-zero-install: Bare Alpine Linux (musl) with ONLY ca-certificates + curl + tar (NO Node!)
#        docker build --target alpine-zero-install -t mobile-browser-lab:alpine .
#
#   3. prebuilt: Self-contained container with the repo bundled for instant offline/cloud launch.
#        docker build --target prebuilt -t mobile-browser-lab:prebuilt .
#        docker run --rm -p 8787:8787 mobile-browser-lab:prebuilt

# ---------------------------------------------------------------------------
# Stage: alpine-zero-install (Alpine Linux / musl, NO preinstalled Node)
# ---------------------------------------------------------------------------
FROM alpine:3.20 AS alpine-zero-install

RUN apk add --no-cache ca-certificates curl tar

ENV MBL_DOCKER=1 \
    MBL_SITE_URL="http://host.docker.internal:8787" \
    MBL_CACHE_DIR="/tmp/mbl-cache" \
    PORT=8787

EXPOSE 8787

ENTRYPOINT ["/bin/sh", "-c", "curl -fsSL \"${MBL_SITE_URL}/run.sh\" | sh -s -- --host 0.0.0.0 --port \"${PORT:-8787}\" --no-open \"$@\"", "--"]

# ---------------------------------------------------------------------------
# Stage: prebuilt (Self-contained instant container with Node 22)
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS prebuilt

WORKDIR /app

COPY package.json ./
COPY runtime/ ./runtime/
COPY scripts/ ./scripts/
COPY engines/ ./engines/
COPY web/ ./web/

# Build the downloadable curl distribution bundle inside the image
RUN node scripts/build-bundle.mjs

ENV MBL_DOCKER=1 \
    NODE_ENV=production \
    PORT=8787

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["node", "runtime/cli.mjs", "--host", "0.0.0.0", "--no-open"]
CMD ["--port", "8787"]

# ---------------------------------------------------------------------------
# Stage: zero-install (DEFAULT — Bare Debian Linux, NO preinstalled Node!)
# ---------------------------------------------------------------------------
FROM debian:bookworm-slim AS zero-install

RUN apt-get update -qq \
    && apt-get install -y -qq --no-install-recommends ca-certificates curl tar \
    && rm -rf /var/lib/apt/lists/*

ENV MBL_DOCKER=1 \
    MBL_SITE_URL="http://host.docker.internal:8787" \
    MBL_CACHE_DIR="/tmp/mbl-cache" \
    PORT=8787

EXPOSE 8787

# Boots completely from zero prerequisites by fetching run.sh from MBL_SITE_URL.
# Pass any CLI flags after the image name (e.g. `--headless --bench` or `--demo ...`).
ENTRYPOINT ["/bin/sh", "-c", "curl -fsSL \"${MBL_SITE_URL}/run.sh\" | sh -s -- --host 0.0.0.0 --port \"${PORT:-8787}\" --no-open \"$@\"", "--"]

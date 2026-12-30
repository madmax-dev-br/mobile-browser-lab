#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PROJECT_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
TMP_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/mbl-curl-test.XXXXXX")
SERVER_PID=""

cleanup() {
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -rf "$TMP_ROOT" 2>/dev/null || true
}
trap cleanup EXIT INT TERM HUP

fail() {
  printf '[curl-test] FAIL: %s\n' "$*" >&2
  exit 1
}

pass() {
  printf '[curl-test] PASS: %s\n' "$*"
}

# 1. POSIX syntax check on web/run.sh
sh -n "$PROJECT_ROOT/web/run.sh" || fail "sh -n web/run.sh failed"
pass "sh -n web/run.sh strict POSIX syntax check"

# 2. Verify Linux glibc/musl/Docker code paths & Dockerfile structure
grep -q 'MBL_OS="linux"' "$PROJECT_ROOT/web/run.sh" || fail "Missing Linux OS detection in run.sh"
grep -q 'MBL_LIBC="musl"' "$PROJECT_ROOT/web/run.sh" || fail "Missing musl libc detection in run.sh"
grep -q 'unofficial-builds.nodejs.org' "$PROJECT_ROOT/web/run.sh" || fail "Missing Alpine musl Node URL in run.sh"
grep -q 'MBL_DOCKER=1' "$PROJECT_ROOT/web/run.sh" || fail "Missing Docker detection in run.sh"
grep -q 'FROM debian:bookworm-slim AS zero-install' "$PROJECT_ROOT/Dockerfile" || fail "Missing zero-install Debian target in Dockerfile"
grep -q 'FROM alpine:3.20 AS alpine-zero-install' "$PROJECT_ROOT/Dockerfile" || fail "Missing alpine-zero-install target in Dockerfile"
grep -q 'FROM node:22-bookworm-slim AS prebuilt' "$PROJECT_ROOT/Dockerfile" || fail "Missing prebuilt target in Dockerfile"
pass "Linux glibc/musl paths in run.sh & multi-stage Dockerfile validated"

# 3. Verify distribution bundle exists
[ -f "$PROJECT_ROOT/web/bundle/manifest.json" ] || fail "Missing web/bundle/manifest.json"
[ -f "$PROJECT_ROOT/web/bundle/mobile-lab-runtime.tar.gz" ] || fail "Missing web/bundle/mobile-lab-runtime.tar.gz"
pass "Distribution bundle artifacts present"

# 4. Start local native HTTP server on ephemeral port to serve /run.sh + /bundle/*
SERVER_LOG="$TMP_ROOT/server.log"
node "$PROJECT_ROOT/runtime/cli.mjs" --port 0 --no-open >"$SERVER_LOG" 2>&1 &
SERVER_PID=$!

BASE_URL=""
_i=0
while [ "$_i" -lt 60 ]; do
  if [ -f "$SERVER_LOG" ]; then
    BASE_URL=$(sed -n 's/.*URL:[[:space:]]*\(http:\/\/[^[:space:]]*\).*/\1/p' "$SERVER_LOG" | head -n 1)
    if [ -n "$BASE_URL" ]; then
      break
    fi
  fi
  sleep 0.2
  _i=$((_i + 1))
done
[ -n "$BASE_URL" ] || { cat "$SERVER_LOG" >&2; fail "Local server failed to start"; }
pass "Local server listening at $BASE_URL"

# Verify served /run.sh passes sh -n and has injected origin
curl -fsSL "$BASE_URL/run.sh" -o "$TMP_ROOT/served-run.sh" || fail "Failed to fetch /run.sh"
sh -n "$TMP_ROOT/served-run.sh" || fail "Served /run.sh failed sh -n"
grep -q "MBL_DEFAULT_BASE_URL=\"$BASE_URL\"" "$TMP_ROOT/served-run.sh" || fail "Origin not injected in served /run.sh"
pass "Served /run.sh syntax + dynamic origin injection verified"

# 5. Test REAL curl | sh --ephemeral --headless --bench (Android + iOS) AND verify zero trace left behind
EPHEM_TMP="$TMP_ROOT/ephemeral-tmpdir"
mkdir -p "$EPHEM_TMP"
EPHEM_OUT="$TMP_ROOT/ephemeral-bench.json"
TMPDIR="$EPHEM_TMP" sh -c "curl -fsSL \"$BASE_URL/run.sh\" | sh -s -- --ephemeral --headless --bench --frames 3 --json" >"$EPHEM_OUT"
node -e '
  const fs = require("node:fs");
  const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (!d.ok || !Array.isArray(d.results) || d.results.length < 2) {
    console.error("Unexpected ephemeral bench JSON:", d);
    process.exit(1);
  }
  const platforms = d.results.map(r => r.platform).sort();
  if (platforms.join(",") !== "android,ios") {
    console.error("Expected android,ios results, got:", platforms);
    process.exit(1);
  }
  console.log("[curl-test] Ephemeral bench results:", d.results.map(r => `${r.platform}:boot=${r.bootMs}ms,avg=${r.avgFrameMs}ms`).join(" | "));
' "$EPHEM_OUT"
LEFTOVERS=$(ls -A "$EPHEM_TMP" 2>/dev/null || true)
[ -z "$LEFTOVERS" ] || fail "--ephemeral left files behind in TMPDIR: $LEFTOVERS"
pass "curl | sh --ephemeral --headless --bench (Android+iOS) succeeded with ZERO leftover files"

# 6. Test REAL bare-environment zero-install path (restricted PATH=/usr/bin:/bin -> NO node, NO bun, NO zstd!)
BARE_CACHE="$TMP_ROOT/bare-cache"
BARE_OUT="$TMP_ROOT/bare-bench.json"
BARE_ERR="$TMP_ROOT/bare-stderr.log"
# Verify node/bun are genuinely absent from /usr/bin:/bin
if PATH="/usr/bin:/bin" command -v node >/dev/null 2>&1; then
  # If system somehow has /usr/bin/node, force portable Node path explicitly
  BARE_ENV_FORCE="MBL_FORCE_PORTABLE_NODE=1"
else
  BARE_ENV_FORCE="MBL_FORCE_PORTABLE_NODE=0"
fi

env -i HOME="$TMP_ROOT/bare-home" TMPDIR="$TMP_ROOT" PATH="/usr/bin:/bin" MBL_CACHE_DIR="$BARE_CACHE" "$BARE_ENV_FORCE" \
  /bin/sh -c "curl -fsSL \"$BASE_URL/run.sh\" | sh -s -- --headless --bench --frames 3 --demo android-navigation --json" \
  >"$BARE_OUT" 2>"$BARE_ERR" || { cat "$BARE_ERR" >&2; fail "Bare PATH zero-install curl | sh failed"; }

grep -q 'Downloading portable Node' "$BARE_ERR" || { cat "$BARE_ERR" >&2; fail "Expected portable Node download log in bare PATH test"; }
PORTABLE_NODE=$(find "$BARE_CACHE/node" -type f -name node 2>/dev/null | head -n 1)
[ -n "$PORTABLE_NODE" ] && [ -x "$PORTABLE_NODE" ] || fail "Portable node binary not found in $BARE_CACHE/node"

node -e '
  const fs = require("node:fs");
  const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (!d.ok || !d.results?.[0] || d.results[0].platform !== "android") {
    console.error("Unexpected bare-PATH output:", d);
    process.exit(1);
  }
  console.log(`[curl-test] Bare-PATH portable Node v${d.env.runtimeVersion}: android boot=${d.results[0].bootMs}ms, avgFrame=${d.results[0].avgFrameMs}ms`);
' "$BARE_OUT"

BARE_IOS_OUT="$TMP_ROOT/bare-ios-bench.json"
env -i HOME="$TMP_ROOT/bare-home" TMPDIR="$TMP_ROOT" PATH="/usr/bin:/bin" MBL_CACHE_DIR="$BARE_CACHE" "$BARE_ENV_FORCE" \
  /bin/sh -c "curl -fsSL \"$BASE_URL/run.sh\" | sh -s -- --headless --bench --frames 2 --demo ios-counter --json" \
  >"$BARE_IOS_OUT" 2>>"$BARE_ERR" || { cat "$BARE_ERR" >&2; fail "Bare PATH zero-install iOS curl | sh failed"; }

node -e '
  const fs = require("node:fs");
  const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (!d.ok || !d.results?.[0] || d.results[0].platform !== "ios") {
    console.error("Unexpected bare-PATH iOS output:", d);
    process.exit(1);
  }
  console.log(`[curl-test] Bare-PATH portable Node v${d.env.runtimeVersion}: ios boot=${d.results[0].bootMs}ms, avgFrame=${d.results[0].avgFrameMs}ms`);
' "$BARE_IOS_OUT"
pass "Bare PATH=/usr/bin:/bin zero-install downloaded portable Node & booted BOTH Android + iOS cleanly"

# 7. Check Docker daemon availability (run live Linux container test if daemon is running; otherwise note explicitly)
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  echo "[curl-test] Docker daemon is running — running live debian:bookworm-slim curl zero-install test..."
  DOCKER_HOST_URL=$(printf '%s' "$BASE_URL" | sed 's/127\.0\.0\.1/host.docker.internal/')
  docker run --rm --add-host=host.docker.internal:host-gateway debian:bookworm-slim \
    sh -c "apt-get update -qq && apt-get install -y -qq ca-certificates curl tar >/dev/null && curl -fsSL \"$DOCKER_HOST_URL/run.sh\" | sh -s -- --ephemeral --headless --bench --frames 2 --demo android-navigation --json" \
    >"$TMP_ROOT/docker-bench.json" || fail "Linux Docker curl zero-install failed"
  pass "Live Linux Docker container curl zero-install verified"
else
  echo "[curl-test] INFO: Docker daemon is NOT running locally (docker.sock unavailable) — skipped live container execution; verified Dockerfile & Linux glibc/musl paths statically."
fi

pass "ALL curl zero-install checks passed!"

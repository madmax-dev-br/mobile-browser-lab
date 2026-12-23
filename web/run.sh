#!/bin/sh
# Mobile Browser Lab — Zero-Install, OS-Agnostic POSIX Bootstrapper
# Runs Android APKs and iOS IPAs/APPs natively on macOS (arm64/x64) or Linux
# (glibc/musl, including bare Docker containers) with zero prerequisites
# beyond sh + (curl or wget) + tar.
#
# Usage:
#   curl -fsSL <SITE_URL>/run.sh | sh
#   curl -fsSL <SITE_URL>/run.sh | sh -s -- [options] [app.apk|app.ipa]
set -eu

MBL_DEFAULT_BASE_URL="__MBL_BASE_URL__"
MBL_BASE_URL="${MBL_BASE_URL:-$MBL_DEFAULT_BASE_URL}"
MBL_NODE_VERSION="${MBL_NODE_VERSION:-22.14.0}"
MBL_EPHEMERAL="${MBL_EPHEMERAL:-0}"
MBL_NO_CACHE="${MBL_NO_CACHE:-0}"
MBL_SHOW_HELP=0
MBL_TMP_DIR=""
MBL_EPHEMERAL_DIR=""

mbl_log() {
  printf '[mobile-lab] %s\n' "$*" >&2
}

mbl_die() {
  printf '[mobile-lab] error: %s\n' "$*" >&2
  exit 1
}

mbl_cleanup() {
  if [ -n "$MBL_TMP_DIR" ] && [ -d "$MBL_TMP_DIR" ]; then
    rm -rf "$MBL_TMP_DIR" 2>/dev/null || true
  fi
  if [ "$MBL_EPHEMERAL" = "1" ] && [ -n "$MBL_EPHEMERAL_DIR" ] && [ -d "$MBL_EPHEMERAL_DIR" ]; then
    rm -rf "$MBL_EPHEMERAL_DIR" 2>/dev/null || true
  fi
}

trap mbl_cleanup EXIT INT TERM HUP

mbl_print_help() {
  cat <<'EOF'
Mobile Browser Lab — Zero-Install Native Runner (Android APK + iOS IPA/APP)

Usage:
  curl -fsSL <SITE_URL>/run.sh | sh
  curl -fsSL <SITE_URL>/run.sh | sh -s -- [options] [app.apk|app.ipa]

Bootstrapper options:
  --base-url <url>       Override origin URL serving /bundle/manifest.json
  --ephemeral            Run inside a temporary directory and delete all files on exit
  --no-cache             Re-download bundle even if cached locally

Runtime options (forwarded to native host runtime):
  --port <port>          HTTP/WS server port (default: 8787)
  --host <host>          Bind address (default: 127.0.0.1, or 0.0.0.0 in Docker)
  --app <path>           Launch a local .apk, .ipa, .app, or .zip
  --demo <id>            Launch a bundled demo (android, ios, or demo id)
  --headless             Run directly on host CPU without HTTP UI/browser
  --screenshot <out.png> Capture real rendered frame to PNG and exit
  --bench                Run native boot + frame performance benchmark and exit
  --frames <n>           Number of frames to sample in --bench
  --no-open              Do not auto-open the browser
  --json                 Emit machine-readable JSON output (headless/bench)
  -h, --help             Show this help message
EOF
}

# Parse run.sh options while strictly preserving all forwarded CLI args in "$@"
_mbl_argc=$#
_mbl_i=0
while [ "$_mbl_i" -lt "$_mbl_argc" ]; do
  _mbl_arg=$1
  shift
  _mbl_i=$((_mbl_i + 1))
  case "$_mbl_arg" in
    --ephemeral)
      MBL_EPHEMERAL=1
      ;;
    --no-cache)
      MBL_NO_CACHE=1
      ;;
    --base-url)
      if [ "$_mbl_i" -ge "$_mbl_argc" ]; then
        mbl_die "Missing value for --base-url"
      fi
      MBL_BASE_URL=$1
      shift
      _mbl_i=$((_mbl_i + 1))
      ;;
    --base-url=*)
      MBL_BASE_URL=${_mbl_arg#--base-url=}
      ;;
    -h|--help)
      MBL_SHOW_HELP=1
      ;;
    *)
      set -- "$@" "$_mbl_arg"
      ;;
  esac
done

if [ "$MBL_SHOW_HELP" = "1" ]; then
  mbl_print_help
  exit 0
fi

# Strip trailing slash from MBL_BASE_URL (split placeholder string so replaceAll only rewrites MBL_DEFAULT_BASE_URL)
MBL_BASE_URL=${MBL_BASE_URL%/}
if [ -z "$MBL_BASE_URL" ] || [ "$MBL_BASE_URL" = "__MBL_""BASE_URL__" ]; then
  MBL_BASE_URL="http://127.0.0.1:8787"
fi

# Verify minimal download + archive prerequisites
MBL_FETCH_TOOL=""
if command -v curl >/dev/null 2>&1; then
  MBL_FETCH_TOOL="curl"
elif command -v wget >/dev/null 2>&1; then
  MBL_FETCH_TOOL="wget"
else
  mbl_die "Either 'curl' or 'wget' is required."
fi

command -v tar >/dev/null 2>&1 || mbl_die "'tar' is required."

mbl_fetch() {
  _mf_url=$1
  _mf_dest=$2
  if [ "$MBL_FETCH_TOOL" = "curl" ]; then
    curl -fsSL --retry 2 --connect-timeout 15 "$_mf_url" -o "$_mf_dest"
  else
    wget -qO "$_mf_dest" "$_mf_url"
  fi
}

mbl_fetch_stdout() {
  _mfs_url=$1
  if [ "$MBL_FETCH_TOOL" = "curl" ]; then
    curl -fsSL --retry 2 --connect-timeout 15 "$_mfs_url"
  else
    wget -qO- "$_mfs_url"
  fi
}

mbl_sha256() {
  _ms_file=$1
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$_ms_file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$_ms_file" | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$_ms_file" | awk '{print $NF}'
  else
    printf ''
  fi
}

mbl_ensure_tmp_dir() {
  if [ -z "$MBL_TMP_DIR" ]; then
    MBL_TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/mbl-work.XXXXXX")
  fi
}

# Detect OS, CPU architecture, libc (glibc vs musl), and Docker/headless status
_mbl_uname_sm=$(uname -sm)
_mbl_uname_s=${_mbl_uname_sm%% *}
_mbl_uname_m=${_mbl_uname_sm#* }
case "$_mbl_uname_s" in
  Darwin) MBL_OS="darwin" ;;
  Linux)  MBL_OS="linux" ;;
  *)      mbl_die "Unsupported operating system: $_mbl_uname_s (supported: macOS Darwin, Linux)" ;;
esac

case "$_mbl_uname_m" in
  arm64|aarch64)  MBL_ARCH="arm64" ;;
  x86_64|amd64)   MBL_ARCH="x64" ;;
  *)              mbl_die "Unsupported CPU architecture: $_mbl_uname_m (supported: arm64/aarch64, x86_64/amd64)" ;;
esac

MBL_LIBC="darwin"
if [ "$MBL_OS" = "linux" ]; then
  MBL_LIBC="glibc"
  if [ -f /etc/alpine-release ] || ls /lib/ld-musl-*.so* >/dev/null 2>&1; then
    MBL_LIBC="musl"
  elif command -v ldd >/dev/null 2>&1; then
    if ldd --version 2>&1 | grep -qi musl; then
      MBL_LIBC="musl"
    fi
  fi
fi

MBL_DOCKER=0
if [ -f /.dockerenv ] || [ -f /run/.containerenv ]; then
  MBL_DOCKER=1
elif [ -r /proc/1/cgroup ] && grep -qaE 'docker|containerd|kubepods|lxc|podman' /proc/1/cgroup 2>/dev/null; then
  MBL_DOCKER=1
fi
export MBL_DOCKER

# Determine isolated cache or ephemeral workspace directory
if [ "$MBL_EPHEMERAL" = "1" ]; then
  MBL_EPHEMERAL_DIR=$(mktemp -d "${TMPDIR:-/tmp}/mbl-ephemeral.XXXXXX")
  MBL_ROOT="$MBL_EPHEMERAL_DIR"
else
  _mbl_default_cache="${XDG_CACHE_HOME:-${HOME:-/tmp}/.cache}/mobile-browser-lab"
  MBL_ROOT="${MBL_CACHE_DIR:-$_mbl_default_cache}"
  [ -d "$MBL_ROOT" ] || mkdir -p "$MBL_ROOT"
fi

# Resolve JS runtime:
#   1. Ultra-fast cached path (avoids spawning `node -v` on repeat runs)
#   2. Fast path: existing node (>= 20) in PATH (or bun if node missing/old)
#   3. Zero-install path: download portable standalone Node.js binary into MBL_ROOT/node/
MBL_RUNTIME_BIN=""
_mbl_rt_cache="$MBL_ROOT/.runtime_bin"

mbl_check_node_bin() {
  _mn_bin=$1
  if [ -x "$_mn_bin" ]; then
    _mn_ver=$("$_mn_bin" -v 2>/dev/null || true)
    _mn_major=$(printf '%s' "$_mn_ver" | sed 's/^v//' | cut -d. -f1)
    case "$_mn_major" in
      ''|*[!0-9]*) return 1 ;;
      *)
        if [ "$_mn_major" -ge 20 ]; then
          return 0
        fi
        ;;
    esac
  fi
  return 1
}

if [ "${MBL_FORCE_PORTABLE_NODE:-0}" != "1" ]; then
  if [ "$MBL_NO_CACHE" != "1" ] && [ -r "$_mbl_rt_cache" ]; then
    read -r _mbl_cached_rt < "$_mbl_rt_cache" || _mbl_cached_rt=""
    if [ -n "$_mbl_cached_rt" ] && [ -x "$_mbl_cached_rt" ]; then
      # Ensure cached system binary still matches current PATH (so bare-PATH tests work accurately)
      case "$_mbl_cached_rt" in
        "$MBL_ROOT"/*)
          MBL_RUNTIME_BIN="$_mbl_cached_rt"
          ;;
        *)
          _mbl_path_node=$(command -v node 2>/dev/null || true)
          if [ "$_mbl_path_node" = "$_mbl_cached_rt" ]; then
            MBL_RUNTIME_BIN="$_mbl_cached_rt"
          fi
          ;;
      esac
    fi
  fi

  if [ -z "$MBL_RUNTIME_BIN" ] && command -v node >/dev/null 2>&1; then
    _mbl_sys_node=$(command -v node)
    if mbl_check_node_bin "$_mbl_sys_node"; then
      MBL_RUNTIME_BIN="$_mbl_sys_node"
      printf '%s\n' "$MBL_RUNTIME_BIN" > "$_mbl_rt_cache" 2>/dev/null || true
    fi
  fi
  if [ -z "$MBL_RUNTIME_BIN" ] && [ "${MBL_ALLOW_BUN:-1}" = "1" ] && command -v bun >/dev/null 2>&1; then
    MBL_RUNTIME_BIN=$(command -v bun)
  fi
fi

if [ -z "$MBL_RUNTIME_BIN" ]; then
  _mbl_node_key="v${MBL_NODE_VERSION}-${MBL_OS}-${MBL_ARCH}-${MBL_LIBC}"
  _mbl_node_dir="$MBL_ROOT/node/$_mbl_node_key"
  _mbl_node_bin="$_mbl_node_dir/bin/node"

  if [ "$MBL_NO_CACHE" != "1" ] && mbl_check_node_bin "$_mbl_node_bin"; then
    MBL_RUNTIME_BIN="$_mbl_node_bin"
  else
    _mbl_node_url="${MBL_NODE_URL:-}"
    if [ -z "$_mbl_node_url" ]; then
      if [ "$MBL_OS" = "darwin" ]; then
        _mbl_node_url="https://nodejs.org/dist/v${MBL_NODE_VERSION}/node-v${MBL_NODE_VERSION}-darwin-${MBL_ARCH}.tar.gz"
      elif [ "$MBL_LIBC" = "glibc" ]; then
        _mbl_node_url="https://nodejs.org/dist/v${MBL_NODE_VERSION}/node-v${MBL_NODE_VERSION}-linux-${MBL_ARCH}.tar.gz"
      elif [ "$MBL_LIBC" = "musl" ] && [ "$MBL_ARCH" = "x64" ]; then
        _mbl_node_url="https://unofficial-builds.nodejs.org/download/release/v${MBL_NODE_VERSION}/node-v${MBL_NODE_VERSION}-linux-x64-musl.tar.gz"
      elif [ "$MBL_LIBC" = "musl" ] && [ "$MBL_ARCH" = "arm64" ]; then
        if [ -e /lib/ld-linux-aarch64.so.1 ]; then
          _mbl_node_url="https://nodejs.org/dist/v${MBL_NODE_VERSION}/node-v${MBL_NODE_VERSION}-linux-arm64.tar.gz"
        elif command -v apk >/dev/null 2>&1 && [ "$(id -u)" = "0" ]; then
          mbl_log "Alpine arm64 musl detected without node; installing ephemeral nodejs via apk..."
          apk add --no-cache nodejs >/dev/null
          MBL_RUNTIME_BIN=$(command -v node)
        else
          mbl_die "No standalone musl arm64 Node tarball available. Use Debian/Ubuntu (glibc) or set MBL_NODE_URL / install nodejs."
        fi
      fi
    fi

    if [ -z "$MBL_RUNTIME_BIN" ]; then
      mbl_ensure_tmp_dir
      mbl_log "Downloading portable Node v${MBL_NODE_VERSION} (${MBL_OS}/${MBL_ARCH}/${MBL_LIBC}) — zero global install..."
      _mbl_node_tgz="$MBL_TMP_DIR/node.tar.gz"
      _mbl_node_extract="$MBL_TMP_DIR/node-extract"
      mkdir -p "$_mbl_node_extract" "$_mbl_node_dir/bin"
      mbl_fetch "$_mbl_node_url" "$_mbl_node_tgz" || mbl_die "Failed to download portable Node from $_mbl_node_url"
      tar -xzf "$_mbl_node_tgz" -C "$_mbl_node_extract" || mbl_die "Failed to extract portable Node archive"
      _mbl_found_node=$(find "$_mbl_node_extract" -maxdepth 3 -type f -name node -path '*/bin/node' | head -n 1)
      [ -n "$_mbl_found_node" ] || mbl_die "Extracted Node archive did not contain bin/node"
      chmod +x "$_mbl_found_node"
      mv "$_mbl_found_node" "$_mbl_node_bin"
      rm -rf "$_mbl_node_tgz" "$_mbl_node_extract"
      MBL_RUNTIME_BIN="$_mbl_node_bin"
      printf '%s\n' "$MBL_RUNTIME_BIN" > "$_mbl_rt_cache" 2>/dev/null || true
    fi
  fi
fi

# Fetch distribution manifest in memory and parse in a single awk pass (zero temp files on cache hit)
_mbl_manifest_body=$(mbl_fetch_stdout "${MBL_BASE_URL}/bundle/manifest.json") || \
  mbl_die "Could not fetch ${MBL_BASE_URL}/bundle/manifest.json (pass --base-url <url> if running from a custom host)"

_mbl_parsed=$(printf '%s\n' "$_mbl_manifest_body" | awk '
  /"bundleUrl"/    { sub(/.*"bundleUrl"[ \t]*:[ \t]*"/, "");    sub(/".*/, ""); bu = $0 }
  /"bundleSha256"/ { sub(/.*"bundleSha256"[ \t]*:[ \t]*"/, ""); sub(/".*/, ""); bs = $0 }
  /"zstdUrl"/      { sub(/.*"zstdUrl"[ \t]*:[ \t]*"/, "");      sub(/".*/, ""); zu = $0 }
  /"zstdSha256"/   { sub(/.*"zstdSha256"[ \t]*:[ \t]*"/, "");   sub(/".*/, ""); zs = $0 }
  END { printf "%s|%s|%s|%s\n", bu, bs, zu, zs }
')

_mbl_old_ifs=$IFS
IFS='|'
read -r _mbl_bundle_url _mbl_bundle_sha _mbl_zstd_url _mbl_zstd_sha <<EOF
$_mbl_parsed
EOF
IFS=$_mbl_old_ifs

_mbl_use_zstd=0
if [ -n "$_mbl_zstd_url" ] && [ -n "$_mbl_zstd_sha" ] && command -v zstd >/dev/null 2>&1; then
  _mbl_bundle_url="$_mbl_zstd_url"
  _mbl_bundle_sha="$_mbl_zstd_sha"
  _mbl_use_zstd=1
fi

[ -n "$_mbl_bundle_url" ] || mbl_die "Invalid manifest.json: missing bundleUrl"
[ -n "$_mbl_bundle_sha" ] || mbl_die "Invalid manifest.json: missing bundleSha256"

case "$_mbl_bundle_url" in
  http://*|https://*) _mbl_full_bundle_url="$_mbl_bundle_url" ;;
  /*)                 _mbl_full_bundle_url="${MBL_BASE_URL}${_mbl_bundle_url}" ;;
  *)                  _mbl_full_bundle_url="${MBL_BASE_URL}/${_mbl_bundle_url}" ;;
esac

_mbl_short_sha=$(printf '%.16s' "$_mbl_bundle_sha")
MBL_BUNDLE_DIR="$MBL_ROOT/bundles/$_mbl_short_sha"

if [ "$MBL_NO_CACHE" = "1" ] || [ ! -f "$MBL_BUNDLE_DIR/.ready" ]; then
  mbl_ensure_tmp_dir
  mkdir -p "$MBL_ROOT/bundles"
  _mbl_archive="$MBL_TMP_DIR/runtime-bundle.archive"
  mbl_log "Fetching runtime bundle ($_mbl_short_sha) from $_mbl_full_bundle_url..."
  mbl_fetch "$_mbl_full_bundle_url" "$_mbl_archive" || mbl_die "Failed to download bundle from $_mbl_full_bundle_url"

  _mbl_actual_sha=$(mbl_sha256 "$_mbl_archive")
  if [ -n "$_mbl_actual_sha" ] && [ "$_mbl_actual_sha" != "$_mbl_bundle_sha" ]; then
    mbl_die "SHA256 mismatch! expected=$_mbl_bundle_sha actual=$_mbl_actual_sha"
  fi

  _mbl_stage="$MBL_TMP_DIR/stage"
  mkdir -p "$_mbl_stage"
  if [ "$_mbl_use_zstd" = "1" ]; then
    zstd -dc "$_mbl_archive" | tar -xf - -C "$_mbl_stage" || mbl_die "Failed to extract zstd bundle"
  else
    tar -xzf "$_mbl_archive" -C "$_mbl_stage" || mbl_die "Failed to extract tar.gz bundle"
  fi

  touch "$_mbl_stage/.ready"
  rm -rf "$MBL_BUNDLE_DIR"
  mv "$_mbl_stage" "$MBL_BUNDLE_DIR"
  rm -f "$_mbl_archive"
fi

# Clean temporary scratch dir before launching runtime
if [ -n "$MBL_TMP_DIR" ] && [ -d "$MBL_TMP_DIR" ]; then
  rm -rf "$MBL_TMP_DIR" 2>/dev/null || true
  MBL_TMP_DIR=""
fi

if [ ! -f "$MBL_BUNDLE_DIR/runtime/cli.mjs" ]; then
  mbl_die "Corrupt bundle: missing runtime/cli.mjs in $MBL_BUNDLE_DIR"
fi

# Launch native runtime!
# In --ephemeral mode, do NOT exec so the EXIT trap cleans up MBL_EPHEMERAL_DIR cleanly.
if [ "$MBL_EPHEMERAL" = "1" ]; then
  set +e
  "$MBL_RUNTIME_BIN" "$MBL_BUNDLE_DIR/runtime/cli.mjs" "$@"
  _mbl_rc=$?
  set -e
  exit "$_mbl_rc"
else
  exec "$MBL_RUNTIME_BIN" "$MBL_BUNDLE_DIR/runtime/cli.mjs" "$@"
fi

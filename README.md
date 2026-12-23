# Mobile Browser Lab

Run real **Android `.apk`** and **iOS `.ipa` / `.app`** binaries at full native host CPU speed on **macOS (arm64/x64)** or **Linux (glibc/musl & Docker)** — with **zero installation** via a single `curl` command — OR client-side inside any modern browser.

**Live Site (GitHub Pages):** https://madmax-dev-br.github.io/mobile-browser-lab/

## Zero-Install Quick Start (`curl`)

Requires only POSIX `sh` + (`curl` or `wget`) + `tar`. No `sudo`, no global packages, no Xcode, no Android SDK, and no preinstalled Node.js required (if Node >= 20 is absent, a portable Node binary is fetched automatically into an isolated cache or ephemeral temp dir).

```sh
# Launch native host runtime + unified Android & iOS web studio
curl -fsSL https://madmax-dev-br.github.io/mobile-browser-lab/run.sh | sh

# Launch directly with a local APK or IPA (auto-detects Android vs iOS)
curl -fsSL https://madmax-dev-br.github.io/mobile-browser-lab/run.sh | sh -s -- --app ./MyApp.apk

# Ephemeral run — leaves ZERO files behind after exit
curl -fsSL https://madmax-dev-br.github.io/mobile-browser-lab/run.sh | sh -s -- --ephemeral

# Headless CLI mode (no browser needed — ideal for CI, scripts, and Linux Docker!)
curl -fsSL https://madmax-dev-br.github.io/mobile-browser-lab/run.sh | sh -s -- --headless --demo android --screenshot out.png
curl -fsSL https://madmax-dev-br.github.io/mobile-browser-lab/run.sh | sh -s -- --headless --bench
```

### Linux Docker (Zero Prerequisites)

Run directly inside a bare `debian:bookworm-slim` container (no Node preinstalled):

```sh
docker run --rm -p 8787:8787 debian:bookworm-slim sh -c \
  'apt-get update -qq && apt-get install -y -qq ca-certificates curl tar >/dev/null && curl -fsSL https://madmax-dev-br.github.io/mobile-browser-lab/run.sh | sh -s -- --host 0.0.0.0 --port 8787 --no-open'
```

Or build the provided multi-target `Dockerfile`:

```sh
# Default target: bare Debian slim (only ca-certificates + curl + tar, no Node)
docker build -t mobile-browser-lab .
docker run --rm -p 8787:8787 -e MBL_SITE_URL=http://host.docker.internal:8787 mobile-browser-lab

# Alpine Linux (musl) zero-install target
docker build --target alpine-zero-install -t mobile-browser-lab:alpine .

# Self-contained prebuilt server container
docker build --target prebuilt -t mobile-browser-lab:prebuilt .
docker run --rm -p 8787:8787 mobile-browser-lab:prebuilt
```

## Local Development

```sh
# Build the downloadable curl distribution bundle (web/bundle/mobile-lab-runtime.tar.gz + manifest.json)
npm run build:bundle

# Start the native host server (http://127.0.0.1:8787)
npm start

# Run headless native benchmark across Android + iOS demos
npm run bench

# Build static deployable site (GitHub Pages / Cloudflare Pages / Netlify)
node scripts/build-site.mjs --base-url https://your-site.example
```

## Architecture

- **`runtime/`** — Zero-dependency Node.js native host engine:
  - `server.mjs`: HTTP server with dynamic `/run.sh` origin injection, COOP/COEP headers for `SharedArrayBuffer`, CORS support for remote UIs connecting to local native hosts, static engine/demo mounts, and full Session REST API.
  - `ws.mjs`: Pure Node.js RFC 6455 binary WebSocket server with backpressure dropping, fragmentation, and ping/pong keepalive.
  - `session-manager.mjs` & `session-worker.mjs`: Multi-core `worker_threads` session isolation with adaptive frame pumping, dirty-frame deduplication, and real telemetry.
  - `png.mjs`: Pure-JS PNG encoder + `MBLF` 16-byte Big-Endian binary frame codec (with adaptive `ZLIB_RGBA` compression compatible with browser `DecompressionStream('deflate')`).
  - `cli.mjs`: Interactive server, headless runner, screenshot exporter, and performance benchmark CLI.
- **`web/`** — Zero-build unified Android + iOS web studio (`web/run.sh` is the POSIX bootstrapper).
- **`engines/android/`** — WASM Dalvik VM (`vmcore`) + AOSP framework + Skia CanvasKit native & browser engine.
- **`engines/ios/`** — AArch64-to-WASM `memory64` JIT + Apple runtime image + Skia CanvasKit native & browser engine.

## Native Host HTTP & Binary WebSocket API

| Endpoint | Description |
|---|---|
| `GET /run.sh` | Zero-install POSIX bootstrapper with live request origin injected |
| `GET /bundle/manifest.json` | Bundle SHA256 checksums, sizes, and metadata |
| `GET /bundle/mobile-lab-runtime.tar.gz` | Self-contained runtime distribution archive (+ `.tar.zst` when available) |
| `GET /api/health` | Host OS, arch, libc, CPUs, RAM, Docker flag, runtime version, and engine status |
| `GET /api/demos` | Available Android & iOS demo fixtures |
| `POST /api/sessions` | Boot session from JSON (`{ demoId }`), raw binary (`X-Filename`), or `multipart/form-data` |
| `GET /api/sessions` / `:id` / `DELETE :id` | Inspect or terminate active native sessions |
| `GET /api/sessions/:id/frame` | Fetch current frame (`?format=png\|raw\|json`) |
| `POST /api/sessions/:id/input` | Dispatch tap/pointer/swipe/key/back/home/scroll input event |
| `WS /ws/session/:id` | Real-time binary `MBLF` frame stream + JSON stats/logs/state & low-latency input |

### `MBLF` Binary Frame Header (16 bytes, Big-Endian)

```
Offset  Size  Type    Field
0       4     uint32  magic    = 0x4D424C46 ('MBLF')
4       4     uint32  seq      = monotonic frame sequence number
8       2     uint16  width    = framebuffer width in pixels
10      2     uint16  height   = framebuffer height in pixels
12      1     uint8   format   = 0:RGBA, 1:PNG, 2:SVG, 3:HTML, 4:ZLIB_RGBA
13      1     uint8   flags    = reserved bitflags (0)
14      2     uint16  reserved = 0
16      N     bytes   payload  = encoded frame data
```

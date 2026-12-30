#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { EngineRegistry } from '../runtime/engine-loader.mjs';
import { bundleRelaySource } from '../runtime/relay-bridge.mjs';
import { buildBundle } from './build-bundle.mjs';

const PROJECT_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseArgs(argv) {
  const opts = {
    outDir: path.join(PROJECT_ROOT, 'dist'),
    baseUrl: process.env.MBL_SITE_URL || '',
    skipBundle: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out' || a === '-o') opts.outDir = path.resolve(argv[++i]);
    else if (a === '--base-url') opts.baseUrl = argv[++i];
    else if (a.startsWith('--base-url=')) opts.baseUrl = a.slice('--base-url='.length);
    else if (a === '--skip-bundle') opts.skipBundle = true;
  }
  return opts;
}

function copyDir(src, dst, { excludeNames = new Set() } = {}) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (excludeNames.has(entry.name) || entry.name === '.DS_Store' || entry.name.startsWith('._')) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDir(s, d, { excludeNames });
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

async function main() {
  const t0 = performance.now();
  const opts = parseArgs(process.argv.slice(2));

  if (!opts.skipBundle) {
    await buildBundle();
  }

  fs.rmSync(opts.outDir, { recursive: true, force: true });
  fs.mkdirSync(opts.outDir, { recursive: true });

  // 1. Copy web/ (including web/bundle/ and web/coi-sw.js when present) -> dist/
  copyDir(path.join(PROJECT_ROOT, 'web'), opts.outDir);

  // 2. Inject static site base URL into dist/run.sh if provided
  const distRunSh = path.join(opts.outDir, 'run.sh');
  if (fs.existsSync(distRunSh) && opts.baseUrl) {
    const cleanUrl = opts.baseUrl.replace(/\/+$/, '');
    const content = fs.readFileSync(distRunSh, 'utf8').replaceAll('__MBL_BASE_URL__', cleanUrl);
    fs.writeFileSync(distRunSh, content, 'utf8');
    fs.chmodSync(distRunSh, 0o755);
  }

  // 3. Emit standalone zero-install APK/iOS Lab Relay script (dist/tools/apk-lab-relay.cjs)
  const toolsDir = path.join(opts.outDir, 'tools');
  fs.mkdirSync(toolsDir, { recursive: true });
  const relayOut = path.join(toolsDir, 'apk-lab-relay.cjs');
  fs.writeFileSync(relayOut, bundleRelaySource({ useCache: false }), 'utf8');
  fs.chmodSync(relayOut, 0o755);

  // 4. Copy web runtimes for both engines into dist/engines/<platform>/
  for (const platform of ['android', 'ios']) {
    const engWeb = path.join(PROJECT_ROOT, 'engines', platform, 'web');
    const dstEng = path.join(opts.outDir, 'engines', platform);
    if (fs.existsSync(engWeb)) {
      copyDir(engWeb, dstEng);
    }
    const topWebAdapter = path.join(PROJECT_ROOT, 'engines', platform, 'web-adapter.mjs');
    const dstWebAdapter = path.join(dstEng, 'web-adapter.mjs');
    if (fs.existsSync(topWebAdapter) && !fs.existsSync(dstWebAdapter)) {
      fs.mkdirSync(dstEng, { recursive: true });
      fs.copyFileSync(topWebAdapter, dstWebAdapter);
    }

    // Copy demo fixtures into dist/demos/<platform>/
    const demosSrc = path.join(PROJECT_ROOT, 'engines', platform, 'demos');
    if (fs.existsSync(demosSrc)) {
      copyDir(demosSrc, path.join(opts.outDir, 'demos', platform));
    }
  }

  // 5. Generate static dist/demos/manifest.json with subpath-safe relative URLs for browser-only mode
  const registry = new EngineRegistry(PROJECT_ROOT);
  await registry.loadAll();
  const demos = registry.listDemos().map((d) => ({
    ...d,
    url: `demos/${d.platform}/${encodeURIComponent(d.fileName)}`,
  }));
  const demosManifest = {
    ok: true,
    generatedAt: new Date().toISOString(),
    demos,
  };
  fs.mkdirSync(path.join(opts.outDir, 'demos'), { recursive: true });
  fs.writeFileSync(path.join(opts.outDir, 'demos', 'manifest.json'), JSON.stringify(demosManifest, null, 2) + '\n');

  // 6. Disable Jekyll on GitHub Pages so underscore-prefixed files and all engine assets serve untouched
  fs.writeFileSync(path.join(opts.outDir, '.nojekyll'), '', 'utf8');

  // 7. Write Cloudflare Pages / Netlify _headers file for COOP/COEP + CORP (SharedArrayBuffer support)
  const headersContent = `/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: cross-origin

/bundle/*
  Access-Control-Allow-Origin: *
  Cache-Control: public, max-age=300

/tools/*
  Access-Control-Allow-Origin: *
  Cache-Control: no-cache

/run.sh
  Content-Type: text/x-shellscript; charset=utf-8
  Access-Control-Allow-Origin: *
  Cache-Control: no-cache
`;
  fs.writeFileSync(path.join(opts.outDir, '_headers'), headersContent, 'utf8');

  const elapsedMs = Math.round(performance.now() - t0);
  console.log(`[build-site] Static site ready at ${opts.outDir} in ${elapsedMs}ms`);
  if (opts.baseUrl) {
    console.log(`[build-site] Injected run.sh base URL: ${opts.baseUrl}`);
  } else {
    console.log('[build-site] Tip: pass --base-url https://your-site.example or MBL_SITE_URL=... to bake origin into run.sh');
  }
}

main().catch((err) => {
  console.error('[build-site] Failed:', err);
  process.exit(1);
});

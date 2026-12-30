#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const BUNDLE_OUT_DIR = path.join(PROJECT_ROOT, 'web', 'bundle');

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function hasCommand(cmd) {
  const res = spawnSync(cmd, ['--version'], { stdio: 'ignore' });
  return res.status === 0;
}

function countFiles(dirPath) {
  let count = 0;
  let bytes = 0;
  if (!fs.existsSync(dirPath)) return { count, bytes };
  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    const stat = fs.lstatSync(cur);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(cur)) {
        if (
          name === '.git' ||
          name === 'node_modules' ||
          name === '.DS_Store' ||
          name === '.screenshots' ||
          name === 'tmp' ||
          name.startsWith('._') ||
          name.endsWith('.log')
        ) {
          continue;
        }
        if (cur === path.join(PROJECT_ROOT, 'web') && name === 'bundle') continue;
        stack.push(path.join(cur, name));
      }
    } else if (stat.isFile()) {
      count++;
      bytes += stat.size;
    }
  }
  return { count, bytes };
}

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export async function buildBundle({ skipZstd = false } = {}) {
  const t0 = performance.now();
  fs.mkdirSync(BUNDLE_OUT_DIR, { recursive: true });

  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  const includePaths = ['package.json', 'runtime', 'web'];

  if (fs.existsSync(path.join(PROJECT_ROOT, 'engines', 'android'))) {
    includePaths.push('engines/android');
  }
  if (fs.existsSync(path.join(PROJECT_ROOT, 'engines', 'ios'))) {
    includePaths.push('engines/ios');
  }

  const excludes = [
    '--exclude=web/bundle',
    '--exclude=web/bundle/*',
    '--exclude=.git',
    '--exclude=*/.git',
    '--exclude=node_modules',
    '--exclude=*/node_modules',
    '--exclude=.DS_Store',
    '--exclude=*/.DS_Store',
    '--exclude=.screenshots',
    '--exclude=*/.screenshots',
    '--exclude=*.log',
    '--exclude=._*',
    '--exclude=*/._*',
  ];

  const tarEnv = {
    ...process.env,
    COPYFILE_DISABLE: '1', // prevent macOS AppleDouble ._ files in tarball
    GZIP: '-6',
  };

  const gzName = 'mobile-lab-runtime.tar.gz';
  const gzPath = path.join(BUNDLE_OUT_DIR, gzName);
  const gzTmp = `${gzPath}.tmp`;

  const gzRes = spawnSync('tar', [...excludes, '-czf', gzTmp, '-C', PROJECT_ROOT, ...includePaths], {
    env: tarEnv,
    stdio: 'inherit',
  });
  if (gzRes.status !== 0) {
    throw new Error(`tar -czf failed with status ${gzRes.status}`);
  }
  fs.renameSync(gzTmp, gzPath);

  const gzSize = fs.statSync(gzPath).size;
  const gzSha = sha256File(gzPath);

  // Optional zstd bundle for ultra-fast download & extraction when host has zstd
  let zstdInfo = null;
  const zstName = 'mobile-lab-runtime.tar.zst';
  const zstPath = path.join(BUNDLE_OUT_DIR, zstName);

  if (!skipZstd && hasCommand('zstd')) {
    const rawTarTmp = path.join(BUNDLE_OUT_DIR, '.runtime.tar.tmp');
    const zstTmp = `${zstPath}.tmp`;
    const tarRes = spawnSync('tar', [...excludes, '-cf', rawTarTmp, '-C', PROJECT_ROOT, ...includePaths], {
      env: tarEnv,
      stdio: 'inherit',
    });
    if (tarRes.status === 0) {
      const zRes = spawnSync('zstd', ['-T0', '-6', '-f', '-q', rawTarTmp, '-o', zstTmp], { stdio: 'inherit' });
      fs.rmSync(rawTarTmp, { force: true });
      if (zRes.status === 0 && fs.existsSync(zstTmp)) {
        fs.renameSync(zstTmp, zstPath);
        zstdInfo = {
          file: zstName,
          url: `/bundle/${zstName}`,
          sha256: sha256File(zstPath),
          size: fs.statSync(zstPath).size,
        };
      } else {
        fs.rmSync(zstTmp, { force: true });
      }
    } else {
      fs.rmSync(rawTarTmp, { force: true });
    }
  } else if (fs.existsSync(zstPath)) {
    fs.rmSync(zstPath, { force: true });
  }

  let totalFiles = 0;
  let totalRawBytes = 0;
  const breakdown = {};
  for (const p of includePaths) {
    const stats = countFiles(path.join(PROJECT_ROOT, p));
    breakdown[p] = stats;
    totalFiles += stats.count;
    totalRawBytes += stats.bytes;
  }

  const builtAt = new Date().toISOString();
  // Keep top-level flat string keys first for 1-line POSIX sh parsing (zero jq needed!)
  const manifest = {
    name: pkg.name || 'mobile-browser-lab',
    version: pkg.version || '1.0.0',
    builtAt,
    bundleFile: gzName,
    bundleUrl: `/bundle/${gzName}`,
    bundleSha256: gzSha,
    bundleSize: gzSize,
    ...(zstdInfo
      ? {
          zstdFile: zstdInfo.file,
          zstdUrl: zstdInfo.url,
          zstdSha256: zstdInfo.sha256,
          zstdSize: zstdInfo.size,
        }
      : {}),
    rawBytes: totalRawBytes,
    fileCount: totalFiles,
    engines: {
      android: fs.existsSync(path.join(PROJECT_ROOT, 'engines', 'android', 'native-adapter.mjs')),
      ios: fs.existsSync(path.join(PROJECT_ROOT, 'engines', 'ios', 'native-adapter.mjs')),
    },
    breakdown,
  };

  const manifestPath = path.join(BUNDLE_OUT_DIR, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const elapsedMs = Math.round(performance.now() - t0);
  console.log(`[build-bundle] Built ${gzName} (${formatMB(gzSize)}, sha256:${gzSha.slice(0, 12)}) in ${elapsedMs}ms`);
  if (zstdInfo) {
    console.log(
      `[build-bundle] Built ${zstdInfo.file} (${formatMB(zstdInfo.size)}, sha256:${zstdInfo.sha256.slice(0, 12)})`
    );
  }
  console.log(
    `[build-bundle] Included ${totalFiles} files (${formatMB(totalRawBytes)} raw) | engines: android=${manifest.engines.android}, ios=${manifest.engines.ios}`
  );
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const skipZstd = process.argv.includes('--no-zstd');
  buildBundle({ skipZstd }).catch((err) => {
    console.error('[build-bundle] Failed:', err);
    process.exit(1);
  });
}

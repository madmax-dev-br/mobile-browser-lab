#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBundle } from './build-bundle.mjs';

const PROJECT_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const MANIFEST_PATH = path.join(PROJECT_ROOT, 'web', 'bundle', 'manifest.json');

async function main() {
  const passthroughArgs = [];
  let forceRebuild = false;

  for (const arg of process.argv.slice(2)) {
    if (arg === '--rebuild') {
      forceRebuild = true;
    } else {
      passthroughArgs.push(arg);
    }
  }

  if (forceRebuild || !fs.existsSync(MANIFEST_PATH)) {
    await buildBundle();
  }

  const child = spawn(process.execPath, [path.join(PROJECT_ROOT, 'runtime', 'cli.mjs'), ...passthroughArgs], {
    cwd: PROJECT_ROOT,
    stdio: 'inherit',
  });

  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error('[dev] Failed:', err);
  process.exit(1);
});

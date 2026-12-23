import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveProjectRoot, sniffPlatformFallback } from './env.mjs';

const PLATFORMS = ['android', 'ios'];

export class EngineRegistry {
  constructor(projectRoot = resolveProjectRoot()) {
    this.projectRoot = projectRoot;
    this.engines = {
      android: { available: false, reason: 'not loaded', adapter: null, capabilities: null },
      ios: { available: false, reason: 'not loaded', adapter: null, capabilities: null },
    };
  }

  adapterFilePath(platform) {
    return path.join(this.projectRoot, 'engines', platform, 'native-adapter.mjs');
  }

  async loadOne(platform, { forceReload = false } = {}) {
    const entry = this.engines[platform];
    if (entry?.available && !forceReload) return entry;

    const filePath = this.adapterFilePath(platform);
    if (!fs.existsSync(filePath)) {
      this.engines[platform] = {
        available: false,
        reason: `Adapter not found at engines/${platform}/native-adapter.mjs`,
        adapterPath: filePath,
        adapter: null,
        capabilities: null,
      };
      return this.engines[platform];
    }

    try {
      const url = pathToFileURL(filePath).href + (forceReload ? `?t=${Date.now()}` : '');
      const mod = await import(url);
      if (typeof mod.createSession !== 'function' || typeof mod.capabilities !== 'function') {
        throw new Error('Adapter missing required exports (createSession / capabilities)');
      }

      const rawCaps = await Promise.resolve(mod.capabilities());
      const normalizedCaps = this._normalizeCapabilities(platform, rawCaps);

      this.engines[platform] = {
        available: true,
        reason: null,
        adapterPath: filePath,
        adapter: mod,
        capabilities: normalizedCaps,
      };
      return this.engines[platform];
    } catch (err) {
      this.engines[platform] = {
        available: false,
        reason: err?.message || String(err),
        adapterPath: filePath,
        adapter: null,
        capabilities: null,
      };
      return this.engines[platform];
    }
  }

  async loadAll({ forceReload = false } = {}) {
    await Promise.all(PLATFORMS.map((p) => this.loadOne(p, { forceReload })));
    return this.engines;
  }

  _normalizeCapabilities(platform, caps = {}) {
    const demosDir = path.join(this.projectRoot, 'engines', platform, 'demos');
    const rawDemos = Array.isArray(caps.demos) ? caps.demos : [];
    const demos = rawDemos
      .map((d, idx) => {
        const fileName = d.fileName || (d.path ? path.basename(d.path) : `demo-${idx}`);
        let resolvedPath = d.path || path.join(demosDir, fileName);
        if (!path.isAbsolute(resolvedPath)) {
          const fromEngine = path.resolve(this.projectRoot, 'engines', platform, resolvedPath);
          const fromRoot = path.resolve(this.projectRoot, resolvedPath);
          resolvedPath = fs.existsSync(fromEngine) ? fromEngine : fromRoot;
        }
        let sizeBytes = d.sizeBytes || 0;
        if (!sizeBytes && fs.existsSync(resolvedPath)) {
          try {
            sizeBytes = fs.statSync(resolvedPath).size;
          } catch {
            // ignore
          }
        }
        const id = String(d.id || path.parse(fileName).name);
        return {
          id,
          demoId: `${platform}:${id}`,
          platform,
          name: d.name || id,
          fileName,
          path: resolvedPath,
          sizeBytes,
          description: d.description || `${platform.toUpperCase()} demo app`,
          url: `/demos/${platform}/${encodeURIComponent(fileName)}`,
        };
      })
      .filter(Boolean);

    return {
      platform,
      nativeAccelerated: Boolean(caps.nativeAccelerated ?? true),
      engineName: caps.engineName || `${platform}-native-engine`,
      modes: Array.isArray(caps.modes) ? caps.modes : ['native', 'web'],
      supportedExtensions: Array.isArray(caps.supportedExtensions)
        ? caps.supportedExtensions
        : platform === 'android'
          ? ['.apk']
          : ['.ipa', '.app', '.zip'],
      demos,
    };
  }

  getEngine(platform) {
    return this.engines[platform] || null;
  }

  getStatuses() {
    const out = {};
    for (const p of PLATFORMS) {
      const e = this.engines[p];
      if (e?.available && e.capabilities) {
        out[p] = {
          available: true,
          engineName: e.capabilities.engineName,
          nativeAccelerated: e.capabilities.nativeAccelerated,
          modes: e.capabilities.modes,
          supportedExtensions: e.capabilities.supportedExtensions,
          demoCount: e.capabilities.demos.length,
        };
      } else {
        out[p] = {
          available: false,
          reason: e?.reason || 'unavailable',
          demoCount: 0,
        };
      }
    }
    return out;
  }

  listDemos() {
    const demos = [];
    for (const p of PLATFORMS) {
      const e = this.engines[p];
      if (e?.available && e.capabilities?.demos) {
        for (const d of e.capabilities.demos) {
          demos.push({
            id: d.id,
            demoId: d.demoId,
            platform: d.platform,
            name: d.name,
            fileName: d.fileName,
            sizeBytes: d.sizeBytes,
            description: d.description,
            url: d.url,
          });
        }
      }
    }
    return demos;
  }

  findDemo(query) {
    if (!query) return null;
    const q = String(query).trim();
    const qLower = q.toLowerCase();

    const all = [];
    for (const p of PLATFORMS) {
      const e = this.engines[p];
      if (e?.available && e.capabilities?.demos) {
        all.push(...e.capabilities.demos);
      }
    }

    // Platform shorthand: "android" or "ios" selects the first demo for that platform
    if (qLower === 'android' || qLower === 'ios') {
      return all.find((d) => d.platform === qLower) || null;
    }

    return (
      all.find((d) => d.demoId.toLowerCase() === qLower) ||
      all.find((d) => d.id.toLowerCase() === qLower) ||
      all.find((d) => d.fileName.toLowerCase() === qLower) ||
      all.find((d) => d.name.toLowerCase() === qLower) ||
      null
    );
  }

  detectPlatform({ bytes, inputPath, fileName, platformHint } = {}) {
    if (platformHint) {
      const hint = String(platformHint).toLowerCase();
      if (hint === 'android' || hint === 'ios') return hint;
    }

    const sampleInput = bytes && bytes.length > 0 ? bytes : inputPath;
    const resolvedName = fileName || (inputPath ? path.basename(inputPath) : '');

    // 1. Ask each available adapter's .detect()
    const matches = [];
    for (const p of PLATFORMS) {
      const entry = this.engines[p];
      if (entry?.available && typeof entry.adapter?.detect === 'function') {
        try {
          if (entry.adapter.detect(sampleInput, resolvedName)) {
            matches.push(p);
          }
        } catch {
          // ignore adapter detect errors and fall back
        }
      }
    }
    if (matches.length === 1) return matches[0];

    // 2. Fallback magic/ZIP/extension inspection
    let inspectBytes = bytes;
    if (!inspectBytes && inputPath && fs.existsSync(inputPath)) {
      try {
        const stat = fs.statSync(inputPath);
        if (stat.isDirectory() && inputPath.toLowerCase().endsWith('.app')) {
          return 'ios';
        }
        if (stat.isFile()) {
          // Read header + tail for fast detection even on large APKs/IPAs
          const fd = fs.openSync(inputPath, 'r');
          try {
            const readSize = Math.min(stat.size, 524288);
            const buf = Buffer.allocUnsafe(readSize);
            fs.readSync(fd, buf, 0, readSize, 0);
            inspectBytes = buf;
          } finally {
            fs.closeSync(fd);
          }
        }
      } catch {
        // ignore
      }
    }

    const fallback = sniffPlatformFallback(inspectBytes, resolvedName);
    if (fallback) return fallback;
    if (matches.length > 0) return matches[0];
    return null;
  }
}

/**
 * Mobile Browser Lab — Zero-Install `curl` Launcher Modal, Local Native Connector,
 * and Browser-Mode Zero-Install APK Lab Relay (`curl | node`) helper.
 * Populates the deployed site base URL (including subpaths such as GitHub Pages
 * `/mobile-browser-lab`) dynamically into copyable 1-line commands.
 */

import { getAppBaseUrl, localNetworkAccess, probeRelay } from './ws-client.js';

export function getSiteBaseUrl() {
  return getAppBaseUrl({ allowFileFallback: true });
}

export function getSiteOrigin() {
  return getSiteBaseUrl();
}

export async function copyToClipboard(text) {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

export class CurlLauncherModal {
  constructor({ onConnectCustomUrl, onDisconnectCustomUrl, onRelayDetected, onToast }) {
    this.onConnectCustomUrl = onConnectCustomUrl;
    this.onDisconnectCustomUrl = onDisconnectCustomUrl;
    this.onRelayDetected = onRelayDetected || (() => {});
    this.onToast = onToast || (() => {});

    this.backdrop = document.getElementById('curl-modal-backdrop');
    this.closeBtn = document.getElementById('curl-modal-close');
    this.cmdList = document.getElementById('curl-command-list');
    this.tabs = Array.from(document.querySelectorAll('.curl-tab'));

    this.connectForm = document.getElementById('native-connect-form');
    this.urlInput = document.getElementById('native-url-input');
    this.connectBtn = document.getElementById('native-connect-btn');
    this.disconnectBtn = document.getElementById('native-disconnect-btn');
    this.statusPill = document.getElementById('connect-status-pill');
    this.feedbackEl = document.getElementById('native-connect-feedback');

    this.miniCodeEl = document.getElementById('curl-mini-code');
    this.miniCopyBtn = document.getElementById('curl-mini-copy');

    this.activeTab = 'instant';
    this.appExt = 'apk'; // Toggle between ./MyApp.apk and ./MyApp.ipa in the "app" tab
    this.relayPlatform = 'none'; // 'none' | 'android' | 'ios'

    this._bindEvents();
    this._syncMiniBar();
    this.renderCommands();
  }

  get origin() {
    return getSiteOrigin();
  }

  get primaryCommand() {
    return `curl -fsSL ${this.origin}/run.sh | sh`;
  }

  get relayCommand() {
    const scriptUrl = `${this.origin}/tools/apk-lab-relay.cjs`;
    const args = [];
    try {
      const parsed = new URL(this.origin);
      const defaults = ['https://madmax-dev-br.github.io', 'http://127.0.0.1:8765', 'http://localhost:8765'];
      if (!defaults.includes(parsed.origin)) {
        args.push('--origin', parsed.origin);
      }
    } catch {
      // ignore
    }
    if (this.relayPlatform === 'android' || this.relayPlatform === 'ios') {
      args.push('--platform', this.relayPlatform);
    }
    return args.length ? `curl -fsSL ${scriptUrl} | node - ${args.join(' ')}` : `curl -fsSL ${scriptUrl} | node`;
  }

  _bindEvents() {
    this.closeBtn?.addEventListener('click', () => this.close());
    this.backdrop?.addEventListener('click', (e) => {
      if (e.target === this.backdrop) this.close();
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !this.backdrop?.hidden) {
        e.preventDefault();
        this.close();
      }
    });

    for (const tab of this.tabs) {
      tab.addEventListener('click', () => {
        this.activeTab = tab.dataset.curlTab || 'instant';
        for (const t of this.tabs) {
          const active = t === tab;
          t.classList.toggle('is-active', active);
          t.setAttribute('aria-selected', String(active));
        }
        this.renderCommands();
      });
    }

    this.miniCopyBtn?.addEventListener('click', async () => {
      const ok = await copyToClipboard(this.primaryCommand);
      this.onToast(ok ? 'Copied curl command to clipboard' : 'Copy failed — select manually', ok ? 'ok' : 'error');
    });

    this.connectForm?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const rawUrl = (this.urlInput?.value || '').trim();
      if (!rawUrl) return;
      this.setFeedback('Probing local native engine…');
      this.connectBtn.disabled = true;
      try {
        const lna = await localNetworkAccess();
        if (lna === 'denied') {
          this.setFeedback(
            'Browser Local Network Access permission is blocked for this origin. Allow loopback access in site settings and retry.',
            'error'
          );
          return;
        }
        await this.onConnectCustomUrl(rawUrl);
      } finally {
        this.connectBtn.disabled = false;
      }
    });

    this.disconnectBtn?.addEventListener('click', () => {
      this.onDisconnectCustomUrl?.();
    });
  }

  _syncMiniBar() {
    if (this.miniCodeEl) {
      this.miniCodeEl.textContent = this.primaryCommand;
      this.miniCodeEl.title = this.primaryCommand;
    }
  }

  open(defaultTab) {
    if (defaultTab) {
      this.activeTab = defaultTab;
      for (const t of this.tabs) {
        const active = t.dataset.curlTab === defaultTab;
        t.classList.toggle('is-active', active);
        t.setAttribute('aria-selected', String(active));
      }
    }
    this._syncMiniBar();
    this.renderCommands();
    if (this.backdrop) {
      this.backdrop.hidden = false;
      this.closeBtn?.focus();
    }
  }

  close() {
    if (this.backdrop) {
      this.backdrop.hidden = true;
    }
  }

  setConnectionState({ connected, url, health, isSameOrigin }) {
    if (url && this.urlInput) {
      this.urlInput.value = url;
    }
    if (this.statusPill) {
      this.statusPill.textContent = connected ? 'Connected (Native)' : 'Browser Mode';
      this.statusPill.classList.toggle('connected', Boolean(connected));
    }
    if (this.disconnectBtn) {
      this.disconnectBtn.hidden = !connected || Boolean(isSameOrigin);
    }
    if (connected && health) {
      const osLabel = formatHostSummary(health);
      this.setFeedback(`Connected to Native Host Turbo (${osLabel})`, 'ok');
    } else if (!connected) {
      this.setFeedback('');
    }
  }

  setFeedback(text, kind = '') {
    if (!this.feedbackEl) return;
    this.feedbackEl.textContent = text;
    this.feedbackEl.classList.remove('is-ok', 'is-error');
    if (kind === 'ok') this.feedbackEl.classList.add('is-ok');
    if (kind === 'error') this.feedbackEl.classList.add('is-error');
  }

  getCommandsForTab(tab) {
    const o = this.origin;
    const sampleApp = this.appExt === 'ipa' ? './MyApp.ipa' : './MyApp.apk';

    switch (tab) {
      case 'instant':
        return [
          {
            title: 'macOS / Linux — Instant Native Studio',
            tag: 'Recommended',
            tagClass: '',
            cmd: `curl -fsSL ${o}/run.sh | sh`,
            note: 'Auto-detects OS/arch, bootstraps a portable Node runtime if none is installed, starts the local multi-core engine on :8787, and opens the UI.',
          },
          {
            title: 'Custom Port (No Auto-Open Browser)',
            tag: 'Options',
            tagClass: 'ios',
            cmd: `curl -fsSL ${o}/run.sh | sh -s -- --port 8787 --no-open`,
            note: 'Connect a static browser tab directly via the Local Native Engine URL field below.',
          },
        ];
      case 'app':
        return [
          {
            title: `Launch a Local ${this.appExt.toUpperCase()} Directly`,
            tag: this.appExt.toUpperCase(),
            tagClass: this.appExt === 'ipa' ? 'ios' : '',
            toggleExt: true,
            cmd: `curl -fsSL ${o}/run.sh | sh -s -- --app ${sampleApp}`,
            note: 'Auto-detects Android (.apk, .aab, .xapk) or iOS (.ipa, .app, .app.zip, Mach-O) and boots on host CPU threads with zero CORS limits.',
          },
          {
            title: 'Boot a Built-In Demo Immediately',
            tag: 'Demo',
            tagClass: 'ios',
            cmd: `curl -fsSL ${o}/run.sh | sh -s -- --demo android-dashboard`,
            note: 'Available demo IDs: android-dashboard, android-navigation, ios-counter, ios-realistic (or shorthand: android / ios).',
          },
        ];
      case 'ephemeral':
        return [
          {
            title: 'Ephemeral Zero-Trace Run',
            tag: 'Zero Files Left',
            tagClass: '',
            cmd: `curl -fsSL ${o}/run.sh | sh -s -- --ephemeral`,
            note: 'Extracts into an isolated temporary directory (mktemp -d) and wipes every file automatically on Ctrl-C / SIGTERM / exit.',
          },
          {
            title: 'Ephemeral + Specific App',
            tag: 'Zero Trace',
            tagClass: 'ios',
            cmd: `curl -fsSL ${o}/run.sh | sh -s -- --ephemeral --app ./MyApp.apk`,
            note: 'Test an untrusted or one-off APK/IPA cleanly without leaving caches on disk.',
          },
        ];
      case 'docker':
        return [
          {
            title: 'Debian Bookworm Slim (Bare Container — No Node Installed)',
            tag: 'glibc Docker',
            tagClass: 'docker',
            cmd: `docker run --rm -p 8787:8787 debian:bookworm-slim sh -c "apt-get update -qq && apt-get install -y -qq ca-certificates curl tar >/dev/null && curl -fsSL ${o}/run.sh | sh -s -- --host 0.0.0.0 --port 8787 --no-open"`,
            note: 'OS-agnostic Linux execution: pulls a portable Linux Node runtime + Mobile Browser Lab bundle automatically with zero preinstalled Node.',
          },
          {
            title: 'Alpine Linux (musl Container — Ultra Minimal)',
            tag: 'musl Docker',
            tagClass: 'docker',
            cmd: `docker run --rm -p 8787:8787 alpine:3.20 sh -c "apk add --no-cache ca-certificates curl tar >/dev/null && curl -fsSL ${o}/run.sh | sh -s -- --host 0.0.0.0 --port 8787 --no-open"`,
            note: 'Auto-detects musl libc and fetches the compatible musl portable runtime automatically.',
          },
        ];
      case 'headless':
        return [
          {
            title: 'Headless Screenshot + Performance Benchmark (No Browser Needed)',
            tag: 'CLI / CI',
            tagClass: 'docker',
            cmd: `curl -fsSL ${o}/run.sh | sh -s -- --ephemeral --headless --demo android-dashboard --screenshot out.png --bench`,
            note: 'Runs entirely on host CPU without launching Chrome or a browser window — dumps boot ms, frame ms, and saves a real PNG screenshot.',
          },
        ];
      case 'relay':
        return [
          {
            title: 'Zero-Install Browser Relay (CORS Bypass + mTLS + ADB/simctl)',
            tag: 'Browser Mode',
            tagClass: 'ios',
            relayControls: true,
            cmd: this.relayCommand,
            note: 'Runs the lightweight single-file APK Lab Relay on 127.0.0.1:8787 using Node.js 22+ (zero files written) so in-tab Browser Mode apps bypass CORS and support mTLS client certificates. Note: the Native Host server also co-hosts this relay automatically.',
          },
        ];
      default:
        return [];
    }
  }

  renderCommands() {
    if (!this.cmdList) return;
    const cards = this.getCommandsForTab(this.activeTab);
    this.cmdList.innerHTML = '';

    for (const item of cards) {
      const card = document.createElement('div');
      card.className = 'cmd-card';

      const head = document.createElement('div');
      head.className = 'cmd-card-head';

      const title = document.createElement('div');
      title.className = 'cmd-card-title';
      title.textContent = item.title;
      const tag = document.createElement('span');
      tag.className = `cmd-tag ${item.tagClass || ''}`;
      tag.textContent = item.tag;
      title.appendChild(tag);

      const controls = document.createElement('div');
      controls.className = 'cmd-card-controls';

      if (item.toggleExt) {
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'btn-ghost-xs';
        toggleBtn.textContent = this.appExt === 'apk' ? 'Switch to .ipa' : 'Switch to .apk';
        toggleBtn.addEventListener('click', () => {
          this.appExt = this.appExt === 'apk' ? 'ipa' : 'apk';
          this.renderCommands();
        });
        controls.appendChild(toggleBtn);
      }

      if (item.relayControls) {
        const cycleBtn = document.createElement('button');
        cycleBtn.type = 'button';
        cycleBtn.className = 'btn-ghost-xs';
        cycleBtn.textContent =
          this.relayPlatform === 'none'
            ? '+ ADB bridge'
            : this.relayPlatform === 'android'
            ? '+ simctl bridge'
            : 'Relay only';
        cycleBtn.addEventListener('click', () => {
          this.relayPlatform =
            this.relayPlatform === 'none'
              ? 'android'
              : this.relayPlatform === 'android'
              ? 'ios'
              : 'none';
          this.renderCommands();
        });
        controls.appendChild(cycleBtn);

        const probeBtn = document.createElement('button');
        probeBtn.type = 'button';
        probeBtn.className = 'btn-ghost-xs';
        probeBtn.textContent = 'Check Relay';
        probeBtn.addEventListener('click', async () => {
          probeBtn.disabled = true;
          probeBtn.textContent = 'Checking…';
          try {
            const res = await probeRelay((this.urlInput?.value || '').trim() || 'http://127.0.0.1:8787');
            if (res.found) {
              this.setFeedback(`APK Lab Relay detected at ${res.origin}${res.version ? ` (${res.version})` : ''}`, 'ok');
              this.onRelayDetected(res);
            } else {
              this.setFeedback(`Relay not detected: ${res.reason}`, 'error');
            }
          } finally {
            probeBtn.disabled = false;
            probeBtn.textContent = 'Check Relay';
          }
        });
        controls.appendChild(probeBtn);
      }

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn-copy-cmd';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', async () => {
        const ok = await copyToClipboard(item.cmd);
        if (ok) {
          copyBtn.textContent = 'Copied!';
          copyBtn.classList.add('copied');
          setTimeout(() => {
            copyBtn.textContent = 'Copy';
            copyBtn.classList.remove('copied');
          }, 1600);
        }
      });
      controls.appendChild(copyBtn);

      head.append(title, controls);

      const pre = document.createElement('pre');
      pre.className = 'cmd-pre';
      const code = document.createElement('code');
      code.textContent = item.cmd;
      pre.appendChild(code);

      const note = document.createElement('p');
      note.className = 'cmd-note';
      note.textContent = item.note;

      card.append(head, pre, note);
      this.cmdList.appendChild(card);
    }
  }
}

export function formatHostSummary(health) {
  if (!health) return 'Browser Sandbox';
  const rawOs = String(health.os || '').toLowerCase();
  const osName = rawOs === 'darwin' ? 'macOS' : rawOs === 'linux' ? 'Linux' : health.os || 'Host';
  const arch = health.arch || '';
  const docker = health.docker ? ' Docker' : '';
  const cpus = health.cpus ? ` · ${health.cpus}c` : '';
  const rt = health.runtime
    ? ` · ${health.runtime}${health.runtimeVersion ? ' ' + String(health.runtimeVersion).replace(/^v/, 'v') : ''}`
    : '';
  return `${osName}${arch ? ' ' + arch : ''}${docker}${cpus}${rt}`;
}

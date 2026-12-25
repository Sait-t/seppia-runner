import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as os from 'os';
import * as crypto from 'crypto';

type ServerState = 'stopped' | 'starting' | 'running' | 'crashed';

const CTX_PRESETS = [4096, 8192, 16384, 32768, 65536, 131072, 262144, 524288, 1048576];
const SEPPRIA_EXE = 'seppia.exe';

let output: vscode.OutputChannel;
let statusItem: vscode.StatusBarItem;
let serverProcess: cp.ChildProcess | undefined;
let state: ServerState = 'stopped';
let statsTimer: NodeJS.Timeout | undefined;
// One-shot vision report per server instance: the first successful stats poll
// logs whether the tower actually loaded (the server decides at load time).
let visionReported = false;
let watchTimer: NodeJS.Timeout | undefined;
let lastStats: Record<string, unknown> | undefined;
// Per-instance context override: set when the user accepts a smaller context
// after a VRAM refusal. Only affects the running server's args — the saved
// seppia.contextSize preference is never touched. Cleared on stop or when the
// user changes the context size explicitly.
let runtimeCtx = 0;
// Per-instance vision override: set to "auto" after a vision-tower VRAM
// shortfall so the retry picks whatever mode fits. Saved seppia.vision
// preference untouched; cleared on stop or explicit vision change.
let runtimeVision = '';
let visionAutoTried = false;

// Context is a preference, not a command: emit auto:CAP so the server fits the
// context to whatever VRAM is actually free at startup, capped at the user's
// pick. 0 = plain auto (fit only, no cap).
function ctxArg(): string {
  const ctx = runtimeCtx > 0 ? runtimeCtx : cfg().get<number>('contextSize', 1048576);
  return ctx > 0 ? `auto:${ctx}` : 'auto';
}
// GPU-crash (cudaErrorIllegalAddress) detection state. Reset for every
// spawned server process in startServer so each instance gets one offer.
let gpuCrashTail = '';
let gpuCrashOffered = false;
let context: vscode.ExtensionContext;

// Result of the one-shot update check against GitHub releases.
type UpdateInfo =
  | { kind: 'unknown'; detail?: string }
  | { kind: 'up-to-date'; installed: string }
  | { kind: 'outdated'; installed: string; latest: string; url: string; assetName: string; assetUrl: string; shaUrl: string }
  | { kind: 'unavailable'; detail: string };
let updateInfo: UpdateInfo = { kind: 'unknown' };
let updateCheckDone = false;
let updateCheckGeneration = 0;

let crashGuardInstalled = false;

// Runs a background async task and funnels any rejection into the process-level
// guard instead of leaving it unhandled (which used to crash VS Code's
// extension host and pop "An unexpected exception occurred").
function safeRun(where: string, promise: Promise<unknown>): void {
  promise.catch((err) => {
    try {
      const message = err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);
      output.appendLine(`[seppia] unhandled error (${where}): ${message}`);
      if (state === 'starting' && !serverProcess) {
        state = 'stopped';
        updateStatusItem();
      }
    } catch { /* disposed during shutdown; nothing left to do */ }
  });
}

export function activate(context_: vscode.ExtensionContext) {
  context = context_;
  output = vscode.window.createOutputChannel('Seppia Server');
  context.subscriptions.push(output);

  // Safety net: a rejected background promise (probe, stat sync, config hook)
  // must not crash the extension host - that pops VS Code's "Unexpected
  // exception occurred" dialog. Log it to the output channel, and if the
  // status was left mid-startup, settle it back to stopped so the button
  // never shows a stale error state nobody can explain.
  if (!crashGuardInstalled) {
    crashGuardInstalled = true;
    const handle = (where: string, err: unknown) => {
      try {
        const message = err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);
        output.appendLine(`[seppia] unhandled error (${where}): ${message}`);
      } catch { /* output channel already disposed */ }
      try {
        if (state === 'starting' && !serverProcess) {
          state = 'stopped';
          updateStatusItem();
        }
      } catch { /* status item already disposed */ }
    };
    process.on('unhandledRejection', (reason) => handle('unhandledRejection', reason));
    process.on('uncaughtException', (err) => handle('uncaughtException', err));
  }

  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusItem.command = 'seppia.showMenu';
  updateStatusItem();
  context.subscriptions.push(statusItem);

  const showMenu = vscode.commands.registerCommand('seppia.showMenu', () => showMenuImpl());
  const start = vscode.commands.registerCommand('seppia.start', startServer);
  const stop = vscode.commands.registerCommand('seppia.stop', stopServer);
  const restart = vscode.commands.registerCommand('seppia.restart', async () => {
    await stopServer();
    await startServer();
  });
  const openWebUI = vscode.commands.registerCommand('seppia.openWebUI', () => openWebUIPage());
  const openSettings = vscode.commands.registerCommand('seppia.openSettings', () => openSettingsPage());
  const showOutput = vscode.commands.registerCommand('seppia.showOutput', () => output.show(true));
  const setApiKey = vscode.commands.registerCommand('seppia.setApiKey', async () => { await setApiKeyDialog(); });
  const regenerateApiKey = vscode.commands.registerCommand('seppia.regenerateApiKey', async () => { await regenerateApiKeyImpl(); });
  const copyApiKey = vscode.commands.registerCommand('seppia.copyApiKey', async () => { await copyApiKeyToClipboard(); });
  const setApiKeyPath = vscode.commands.registerCommand('seppia.setApiKeyPath', async () => { await setApiKeyPathDialog(); });
  const setVisionCmd = vscode.commands.registerCommand('seppia.setVision', async () => { await pickVisionChoice('Seppia — vision tower'); });
  const warmupCmd = vscode.commands.registerCommand('seppia.warmup', async () => { await warmupImpl(); });
  const benchCmd = vscode.commands.registerCommand('seppia.runBench', async () => { await runBenchImpl(); });

  context.subscriptions.push(showMenu, start, stop, restart, openWebUI, openSettings, showOutput);
  context.subscriptions.push(setApiKey, regenerateApiKey, copyApiKey, setApiKeyPath, setVisionCmd);
  context.subscriptions.push(warmupCmd, benchCmd);

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('seppia.showStatusBar')) {
        updateStatusItem();
      }
      if (e.affectsConfiguration('seppia.contextSizeSlider')) {
        safeRun('config:contextSizeSlider', syncSliderToContext());
      }
      // Host/port can also change in settings.json, not just via the menu.
      if (e.affectsConfiguration('seppia.host') || e.affectsConfiguration('seppia.port')) {
        safeRun('config:host', syncHostToCopilotEntry());
        if (continueEnabled()) {
          safeRun('config:host:continue', ensureContinueEntry());
        }
      }
      // The Continue toggle writes/removes the entry directly; other config
      // changes only need a re-sync while it is enabled.
      if (e.affectsConfiguration('seppia.continue')) {
        safeRun('config:continue', continueEnabled() ? ensureContinueEntry() : Promise.resolve());
      }
      // Vision changes must reach both the Copilot entry and a running server.
      if (e.affectsConfiguration('seppia.vision')) {
        safeRun('config:vision', ensureCopilotEntry());
        offerVisionRestart();
      }
      // Switching wire format rewrites the Copilot entry's url and apiType.
      if (e.affectsConfiguration('seppia.apiType')) {
        safeRun('config:apiType', ensureCopilotEntry());
        if (continueEnabled()) {
          safeRun('config:apiType:continue', ensureContinueEntry());
        }
      }
      // The KV preset is a convenience over the raw quant spec.
      if (e.affectsConfiguration('seppia.kvQuant')) {
        safeRun('config:kvQuant', syncQuantFromKvPreset());
      }
      // Engine-affecting changes invalidate the parked warm prefix — re-warm
      // in the background (debounced so slider drags don't storm it).
      const engineKeys = ['modelPath', 'modelFolders', 'drafter', 'drafterPath', 'quant',
        'vision', 'visionQuant', 'contextSize', 'embedHost', 'vramBudget', 'kvHostBudget', 'kvDisk',
        'loraPaths', 'loraDir', 'executablePath'];
      if (engineKeys.some((k) => e.affectsConfiguration(`seppia.${k}`))) {
        scheduleAutoWarmup('config change');
      }
    })
  );

  // Keep the slider setting in sync with contextSize when set elsewhere.
  safeRun('initialSliderSync', syncSliderToContext());

  // First-time setup: ask where models are stored if not configured yet.
  safeRun('modelFoldersPrompt', promptModelFolders());

  safeRun('apiKeyInit', initApiKeyAndCopilotEntry());

  // Version + update check: one quiet background pass, opt-out via
  // seppia.checkForUpdates. Never blocks activation or prompts the user.
  safeRun('versionInfo', refreshVersionInfo());

  // Detect a seppia server that is already running (started manually or by
  // another window) so we never launch a duplicate, and keep watching so a
  // server started later from a terminal (e.g. the seppi CLI) is picked up.
  safeRun('detectExistingServer', detectExistingServer());
  startWatchdog();

  if (cfg().get<boolean>('startOnStartup', false)) {
    startServer();
  }

  context.subscriptions.push(new vscode.Disposable(() => {
    const proc = serverProcess;
    serverProcess = undefined;
    stopStatsPolling();
    stopWatchdog();
    // Only kill the process we own; leave externally-started servers alone.
    // Whether to kill on window close depends on the shutdown policy.
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      const policy = cfg().get<string>('shutdownPolicy', 'close');
      // Tree-kill so Windows doesn't orphan seppia.exe behind cmd.exe.
      const killTree = () => { void killOwnedProcess(proc); };
      if (policy === 'close') {
        killTree();
      } else if (policy === 'lastWindow') {
        // Kill only if no other VS Code window is running.
        noOtherCodeWindows().then((alone) => {
          if (alone) { killTree(); }
        });
      }
      // 'keep' leaves the server running.
    }
  }));
}

export function deactivate() {
  stopStatsPolling();
  stopWatchdog();
}

// Returns true when no other VS Code window/process is running. Used by the
// 'lastWindow' shutdown policy so the server survives until the final window
// closes.
async function noOtherCodeWindows(): Promise<boolean> {
  const platform = globalThis.process.platform;
  if (platform !== 'win32') {
    // macOS/Linux: best-effort count of VS Code main processes via pgrep. Our
    // own process counts as one, so >1 means another window is open. When
    // pgrep is unavailable, assume no other windows (fail-open keeps the
    // server only if this window is the last one, matching 'close' policy).
    const pattern = platform === 'darwin'
      ? 'Visual Studio Code.app/Contents/MacOS/Electron|/Applications/Visual Studio Code'
      : 'code|codium';
    return new Promise((resolve) => {
      cp.exec(`pgrep -f '${pattern}' | wc -l`, (err, stdout) => {
        if (err) { resolve(true); return; }
        const count = parseInt(stdout.trim(), 10);
        resolve(Number.isNaN(count) ? true : count <= 1);
      });
    });
  }
  // Count Code.exe processes; our own PID is included, so >1 means others.
  return new Promise((resolve) => {
    cp.exec('tasklist /FI "IMAGENAME eq Code.exe" /FO CSV /NH', (err, stdout) => {
      if (err) { resolve(true); return; }
      const lines = stdout.split('\n').filter((l) => l.trim());
      resolve(lines.length <= 1);
    });
  });
}

function cfg() {
  return vscode.workspace.getConfiguration('seppia');
}

// Platform-aware path to the user's chatLanguageModels.json:
// Windows %APPDATA%\Code\User, macOS ~/Library/Application Support/Code/User,
// Linux ~/.config/Code/User (or $XDG_CONFIG_HOME/Code/User).
function chatLanguageModelsPath(): string {
  const { platform, env } = process;
  if (platform === 'win32' && env.APPDATA) {
    return path.join(env.APPDATA, 'Code', 'User', 'chatLanguageModels.json');
  }
  const home = env.HOME || env.USERPROFILE || '';
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Code', 'User', 'chatLanguageModels.json');
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Code', 'User', 'chatLanguageModels.json');
}

// Vision tower state as configured: only an explicit "off" disables it, so the
// Copilot entry never claims vision support the server doesn't have.
function visionEnabled(): boolean {
  return cfg().get<string>('vision', '').trim().toLowerCase() !== 'off';
}

// ---------------------------------------------------------------------------
// seppia version + update check
// ---------------------------------------------------------------------------

// Version strings like 0.7.0 / 0.7.0-rc1; the numeric part is what matters.
const VERSION_RE = /^\d+(\.\d+)*([-+].*)?$/;

// Compares dotted versions numerically per segment. Returns >0 when a > b.
function compareVersions(a: string, b: string): number {
  const pa = a.split(/[-+]/)[0].split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split(/[-+]/)[0].split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) { return d; }
  }
  return 0;
}

// Runs the seppia executable with `--version` and returns a normalized
// version string ('0.7.0') or undefined. Uses the configured executable so a
// non-PATH install is detected too; failures (missing exe, timeout) resolve
// to undefined rather than throwing.
function getInstalledVersion(): Promise<string | undefined> {
  return new Promise((resolve) => {
    const exe = cfg().get<string>('executablePath', 'seppia').trim() || 'seppia';
    cp.execFile(exe, ['--version'], { timeout: 10000, windowsHide: true }, (err, stdout) => {
      if (err) { resolve(undefined); return; }
      const match = String(stdout).match(/(\d+(?:\.\d+)*(?:[-+][^\s]*)?)/);
      resolve(match && VERSION_RE.test(match[1]) ? match[1] : undefined);
    });
  });
}

// Latest seppia release from GitHub (sfumato-ai/seppia). Uses node:https (the
// API 301-redirects plain HTTP) and no extra dependency, mirroring fetchStats.
interface ReleaseInfo { tag: string; url: string; assetName: string; assetUrl: string; shaUrl: string }

function fetchLatestRelease(): Promise<ReleaseInfo> {
  return new Promise((resolve, reject) => {
    const req = https.get({
      host: 'api.github.com',
      path: '/repos/sfumato-ai/seppia/releases/latest',
      timeout: 8000,
      headers: { 'User-Agent': 'seppia-runner', 'Accept': 'application/vnd.github+json' },
    }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        try {
          const data = JSON.parse(body);
          if (!data.tag_name) { throw new Error('no tag_name'); }
          const asset = pickReleaseAsset(Array.isArray(data.assets) ? data.assets : [], detectCudaVariant());
          const sums = (Array.isArray(data.assets) ? data.assets : [])
            .find((a: unknown) => assetNameOf(a) === 'SHA256SUMS.txt');
          resolve({
            tag: String(data.tag_name).replace(/^v/, ''),
            url: String(data.html_url ?? ''),
            assetName: asset?.name ?? '',
            assetUrl: String(asset?.browser_download_url ?? ''),
            shaUrl: String((sums as Record<string, unknown>)?.browser_download_url ?? ''),
          });
        } catch (e) { reject(e as Error); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
  });
}

// Asset helpers shared by the release lookup.
function assetNameOf(a: unknown): string {
  const n = (a as Record<string, unknown> | undefined)?.name;
  return typeof n === 'string' ? n : '';
}

function assetUrlOf(a: unknown): string {
  const u = (a as Record<string, unknown> | undefined)?.browser_download_url;
  return typeof u === 'string' ? u : '';
}

// The release ships per-platform archives. seppia has no macOS build, so only
// Windows and Linux x86_64 are candidates. The CUDA variant mirrors the
// upstream install scripts: cu134 for NVIDIA driver CUDA 13+, else cu128 (the
// unsuffixed legacy archives alias cu128).
function pickReleaseAsset(assets: unknown[], cudaVariant: string): { name: string; browser_download_url: string } | undefined {
  const os = process.platform === 'win32' ? 'windows' : 'linux';
  const ext = process.platform === 'win32' ? 'zip' : 'tar\\.gz';
  const pool = assets.map((a) => ({ n: assetNameOf(a), u: assetUrlOf(a) })).filter((x) => x.n && x.u);
  const matches = (n: string, variant: string) =>
    new RegExp(`^seppia-${os}-x86_64-${variant}\\.${ext}$`, 'i').test(n);

  const chosen = pool.find((x) => matches(x.n, cudaVariant))
    ?? pool.find((x) => matches(x.n, 'cu128'))
    ?? pool.find((x) => new RegExp(`^seppia-${os}-x86_64(-cu\\d+)?\\.${ext}$`, 'i').test(x.n))
    ?? pool.find((x) => new RegExp(`^seppia-${os}-x86_64`, 'i').test(x.n) && /cu\d+/i.test(x.n));
  return chosen ? { name: chosen.n, browser_download_url: chosen.u } : undefined;
}

// NVIDIA driver's CUDA version -> the cu variant upstream installers pick.
// Newer drivers (R570+/CUDA 13) print "CUDA UMD Version:" instead of the
// legacy "CUDA Version:" line — match both (upstream PR #518). The
// seppia.cudaVariant setting overrides detection ('' = auto).
function detectCudaVariant(): string {
  const override = String(cfg().get('cudaVariant', '') || '').trim().toLowerCase();
  if (override === 'cu134' || override === 'cu128') { return override; }
  try {
    const out = cp.execSync('nvidia-smi', { timeout: 5000, windowsHide: true }).toString();
    const m = out.match(/CUDA(?:\s+UMD)?\s+Version:\s*(\d+)/);
    return m && parseInt(m[1], 10) >= 13 ? 'cu134' : 'cu128';
  } catch {
    return 'cu128'; // no GPU / nvidia-smi missing: the safe fallback
  }
}

// Installed seppia version, probed once per session ('' when unavailable).
let installedVersionCache: string | undefined;
async function installedVersion(): Promise<string> {
  if (installedVersionCache === undefined) {
    installedVersionCache = (await getInstalledVersion()) ?? '';
  }
  return installedVersionCache;
}

// True when the installed server is >= min. An unknown version returns false:
// never pass flags an old server would reject.
async function serverAtLeast(min: string): Promise<boolean> {
  const v = await installedVersion();
  return !!v && compareVersions(v, min) >= 0;
}

// One background pass per session: installed version (always, cheap and
// offline) and, when enabled, the latest release from GitHub. Results feed
// the tooltip and the control menu; a failure here never blocks activation.
async function refreshVersionInfo(): Promise<void> {
  const gen = ++updateCheckGeneration;
  const installed = await getInstalledVersion();
  if (gen !== updateCheckGeneration) { return; } // superseded by a later pass
  if (cfg().get<boolean>('checkForUpdates', true)) {
    try {
      const latest = await fetchLatestRelease();
      if (gen !== updateCheckGeneration) { return; }
      if (!installed) {
        updateInfo = { kind: 'unknown', detail: 'seppia version unavailable' };
      } else if (compareVersions(latest.tag, installed) > 0) {
        updateInfo = {
          kind: 'outdated', installed, latest: latest.tag, url: latest.url,
          assetName: latest.assetName, assetUrl: latest.assetUrl, shaUrl: latest.shaUrl,
        };
        output.appendLine(`[seppia] seppia ${latest.tag} is available (installed: ${installed})`);
      } else {
        updateInfo = { kind: 'up-to-date', installed };
      }
    } catch (err) {
      if (gen !== updateCheckGeneration) { return; }
      updateInfo = installed
        ? { kind: 'up-to-date', installed }
        : { kind: 'unavailable', detail: err instanceof Error ? err.message : String(err) };
    }
  } else {
    updateInfo = installed
      ? { kind: 'up-to-date', installed }
      : { kind: 'unavailable', detail: 'seppia version unavailable' };
  }
  updateCheckDone = true;
  updateStatusItem();
}

function updateInfoLine(): string | undefined {
  switch (updateInfo.kind) {
    case 'up-to-date': return `seppia ${updateInfo.installed} (up to date)`;
    case 'outdated': return `$(cloud-download) seppia ${updateInfo.latest} available (installed: ${updateInfo.installed})`;
    case 'unavailable': return `seppia: ${updateInfo.detail}`;
    default: return updateInfo.detail; // 'unknown' - not checked yet
  }
}

// ---------------------------------------------------------------------------
// Status dot + tooltip
// ---------------------------------------------------------------------------

function statusDot(): string {
  switch (state) {
    case 'running': return '$(circle-filled)'; // rendered green via theme below
    case 'starting': return '$(sync~spin)';
    case 'crashed': return '$(error)';
    default: return '$(circle-outline)';
  }
}

function updateStatusItem() {
  const show = cfg().get<boolean>('showStatusBar', true);
  if (!show) {
    statusItem.hide();
    return;
  }
  switch (state) {
    case 'running':
      statusItem.text = '$(pass-filled) Seppia';
      statusItem.tooltip = buildTooltip('Server running');
      statusItem.backgroundColor = new vscode.ThemeColor('statusBarItem.prominentBackground');
      break;
    case 'starting':
      statusItem.text = '$(sync~spin) Seppia starting…';
      statusItem.tooltip = buildTooltip('Server starting…');
      statusItem.backgroundColor = undefined;
      break;
    case 'crashed':
      statusItem.text = '$(error) Seppia';
      statusItem.tooltip = buildTooltip('Server exited unexpectedly');
      statusItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
      break;
    default:
      statusItem.text = '$(circle-outline) Seppia';
      statusItem.tooltip = buildTooltip('Server stopped');
      statusItem.backgroundColor = undefined;
      break;
  }
  statusItem.show();
}

function buildTooltip(statusLine: string): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.isTrusted = true;
  md.supportThemeIcons = true;

  const c = cfg();
  const modelPath = c.get<string>('modelPath', '');
  const modelName = modelPath ? modelPath.split(/[\\/]/).pop()! : c.get<string[]>('modelFolders', []).length > 0 ? '(auto-select)' : 'not set';
  const drafter = c.get<string>('drafter', 'mtp');
  const ctx = c.get<number>('contextSize', 1048576);

  md.appendMarkdown(`**$(server-environment) Seppia**  \n`);
  md.appendMarkdown(`${statusLine}  \n\n`);

  md.appendMarkdown(`**Model**  \n`);
  md.appendMarkdown(`$(file-media) ${modelName}  \n`);
  md.appendMarkdown(`$(gear) Drafter: ${drafter} · Context size max: ${ctx > 0 ? fmtCtx(ctx) : 'auto'}  \n`);
  const updateLine = updateInfoLine();
  if (updateLine) { md.appendMarkdown(`$(info) ${updateLine}  \n`); }
  if (updateInfo.kind === 'outdated' && updateInfo.url) {
    md.appendMarkdown(`[Download ${updateInfo.latest}](${updateInfo.url})  \n`);
  }
  md.appendMarkdown(`\n`);

  if (lastStats) {
    const s = lastStats as Record<string, any>;
    const lr = s.last_request || {};
    const kv = s.kv || {};
    const gpu = s.gpu || {};
    const sys = s.system || {};

    md.appendMarkdown(`**Performance**  \n`);
    const tps = lr.decode_tok_s > 0 ? lr.decode_tok_s.toFixed(1) : null;
    if (tps) { md.appendMarkdown(`$(rocket) Decode: **${tps} tok/s**  \n`); }
    if (lr.ttft_s > 0) { md.appendMarkdown(`$(time) TTFT: ${lr.ttft_s.toFixed(2)}s  \n`); }
    if (kv.max_tokens > 0) {
      md.appendMarkdown(`$(database) KV ${bar(kv.used_tokens, kv.max_tokens)} ${fmtTok(kv.used_tokens)}/${fmtTok(kv.max_tokens)}  \n`);
    }
    if (gpu.vram_total_bytes > 0) {
      md.appendMarkdown(`$(gpu) VRAM ${bar(gpu.vram_used_bytes, gpu.vram_total_bytes)} ${(gpu.vram_used_bytes / 2**30).toFixed(1)}/${(gpu.vram_total_bytes / 2**30).toFixed(1)} GB  \n`);
    }
    if (sys.ram_total_bytes > 0) {
      md.appendMarkdown(`$(memory) RAM ${bar(sys.ram_used_bytes, sys.ram_total_bytes)} ${(sys.ram_used_bytes / 2**30).toFixed(1)}/${(sys.ram_total_bytes / 2**30).toFixed(1)} GB  \n`);
    }
    // SpillStats (seppia >= 0.8.3): spilled-MoE tier bytes, when reported.
    const spillStats = s.spill;
    if (spillStats && typeof spillStats === 'object') {
      const sp = spillStats as Record<string, unknown>;
      const bits: string[] = [];
      if (typeof sp.mode === 'string' && sp.mode) { bits.push(sp.mode); }
      for (const [key, label] of [['host_bytes', 'host'], ['disk_bytes', 'disk'], ['gpu_bytes', 'gpu']] as const) {
        const n = sp[key];
        if (typeof n === 'number' && n > 0) { bits.push(`${label} ${(n / 2 ** 30).toFixed(2)}GB`); }
      }
      if (bits.length) { md.appendMarkdown(`$(cloud) Spill: ${bits.join(' · ')}  \n`); }
    }
    md.appendMarkdown(`\n`);
  }

  md.appendMarkdown(`---  \n`);
  md.appendMarkdown(`*Click for controls · [Web UI](${serverUrl()})*`);

  return md;
}

// Address to reach the server on. Follows seppia.host so a server bound to a
// specific interface is probed there; '0.0.0.0' is a listen-all address rather
// than a reachable one, so it still maps to loopback.
// Address the server binds to. Reachability is deliberately not special-cased:
// 0.0.0.0/:: are listen-all bind addresses with no meaning as a client target,
// and every other value the user can pick (loopback, a LAN/VPN IP, or a
// listen-all hostname) is reachable as-is by Copilot and by loopback clients.
function bindAddress(host: string): string | undefined {
  const trimmed = host.trim();
  return trimmed && trimmed !== '*' ? trimmed : undefined;
}

// Copilot speaks one of three wire formats; each has its own endpoint path and
// its own name for the reasoning-effort field. Seppia serves all three, so the
// choice only changes the URL and reasoningEffortFormat written for Copilot.
type ApiType = 'chat-completions' | 'responses' | 'messages';
const API_TYPES: ApiType[] = ['chat-completions', 'responses', 'messages'];

function apiType(): ApiType {
  const value = cfg().get<string>('apiType', 'chat-completions').trim() as ApiType;
  return API_TYPES.includes(value) ? value : 'chat-completions';
}

// Endpoint path for the active wire format. The setting names the format, not
// the route: chat completions live at /v1/chat/completions, so the setting id
// cannot be interpolated into the path.
const API_PATHS: Record<ApiType, string> = {
  'chat-completions': '/v1/chat/completions',
  'responses': '/v1/responses',
  'messages': '/v1/messages',
};

function apiPath(): string {
  return API_PATHS[apiType()];
}

// Host clients connect to. Copilot and loopback browsers must be able to reach
// the server, so a listen-only placeholder such as 0.0.0.0 becomes loopback.
function clientHost(): string {
  const host = cfg().get<string>('host', '').trim();
  if (!host || host === '0.0.0.0' || host === '::') { return '127.0.0.1'; }
  return host;
}

// Host used for health checks and stats polls against this machine's server.
// Probing a hostname can leave a pending DNS lookup that makes everything
// report "not ready", so an unusable address falls back to loopback rather
// than letting the probe hang for the full startup window.
function probeHost(): string {
  const host = cfg().get<string>('host', '').trim();
  if (!host) { return '127.0.0.1'; }
  if (isLocalAddress(host)) { return host; }
  output.appendLine(`[seppia] probed host "${host}" is not assigned to this machine; using 127.0.0.1 for health checks`);
  return '127.0.0.1';
}

// True when the address is IPv4/IPv6 loopback.
function isLoopback(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

// True when the host is a literal IP already assigned to a local interface.
// Hostnames are not checked: resolving them would block and slow startup.
function isLocalAddress(host: string): boolean {
  if (isLoopback(host)) { return true; }
  const ipv6 = host.replace(/^\[|\]$/g, '').split('%')[0]; // strip zone id
  if (ipv6.includes(':')) {
    return ipv6 === '::' || ipv6.toLowerCase().startsWith('fe80');
  }
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ipv6)) { return false; }
  try {
    return Object.values(os.networkInterfaces())
      .some((addrs) => (addrs ?? []).some((a) => a.family === 'IPv4' && a.address === ipv6));
  } catch {
    // If interface lookup fails, assume it is local rather than silently
    // probing the wrong address.
    return true;
  }
}

function serverUrl(): string {
  return `http://${clientHost()}:${cfg().get<number>('port', 8003)}`;
}

async function openWebUIPage() {
  if (cfg().get<boolean>('openInVsCode', true)) {
    await vscode.commands.executeCommand('simpleBrowser.show', serverUrl());
  } else {
    await vscode.env.openExternal(vscode.Uri.parse(serverUrl()));
  }
}

async function openSettingsPage() {
  await vscode.commands.executeCommand('workbench.action.openSettings', 'seppia');
}

// ---------------------------------------------------------------------------
// Existing-server detection (single instance guarantee)
// ---------------------------------------------------------------------------

function probeServer(): Promise<boolean> {
  return new Promise((resolve) => {
    const port = cfg().get<number>('port', 8003);
    const req = http.get({ host: probeHost(), port, path: '/health', timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

// A single failed probe is not evidence the server died: it may be busy
// generating (the health route shares the event loop), the 1.5s timeout can
// lapse under load, or the socket can hiccup. Requiring consecutive misses
// stops the watchdog from flapping between "adopting" and "stopped" while a
// server started by the seppi CLI keeps running.
const STOP_PROBE_MISSES = 3;
let stopProbeMisses = 0;

// Probe and track the consecutive-miss streak. Returns the raw result so
// owned-process crash detection is unaffected; only the external-server
// "stopped" transition consults the streak.
async function probeAndCountMiss(): Promise<boolean> {
  const up = await probeServer();
  stopProbeMisses = up ? 0 : stopProbeMisses + 1;
  return up;
}

async function detectExistingServer() {
  if (await probeServer()) {
    state = 'running';
    updateStatusItem();
    startStatsPolling();
    output.appendLine('[seppia] detected an already-running server; adopting it.');
    return;
  }
  // Not answering yet. If a seppia server process is already alive (started
  // by the CLI, another window, or VS Code's own autostart during window
  // load), the port may take a while to open while the model loads - show it
  // as "starting" instead of a plain "stopped".
  if (findForeignSeppiaPids().length > 0) {
    state = 'starting';
    updateStatusItem();
    output.appendLine('[seppia] a seppia process is running but not answering yet (still loading?); status set to starting.');
  }
}

// PIDs of live seppia server processes that this extension did not spawn
// (i.e. started via the seppi CLI, another window, or a startup script).
function findForeignSeppiaPids(): number[] {
  if (globalThis.process.platform !== 'win32') {
    // Best effort on macOS/Linux: pgrep for the server binary.
    try {
      const out = cp.execSync('pgrep -x seppia', { timeout: 5000 }).toString();
      return out.trim().split('\n')
        .map((s) => parseInt(s, 10))
        .filter((p) => !Number.isNaN(p));
    } catch {
      return []; // no pgrep or no matches
    }
  }
  try {
    // PowerShell keeps quoting stable; wmic is removed on recent Windows.
    const out = cp.execSync(
      'powershell -NoProfile -Command "Get-Process seppia -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id"',
      { timeout: 5000, windowsHide: true }
    ).toString();
    const mine = new Set<number>();
    if (serverProcess?.pid !== undefined) { mine.add(serverProcess.pid); }
    return out.trim().split('\n')
      .map((s) => parseInt(s, 10))
      .filter((p) => !Number.isNaN(p) && !mine.has(p));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Server watch: keeps the status in sync no matter where the server started
// ---------------------------------------------------------------------------

const WATCH_INTERVAL_MS = 3000;
let watchInFlight = false;
let ownedMisses = 0; // consecutive failed probes of our own process

// Lightweight background watchdog. Once per interval, when the extension is
// not mid start/stop, it re-probes the server port so servers started outside
// VS Code (e.g. the `seppi` CLI) show up in the status bar - and vice versa.
// While the extension owns the server this is basically a no-op that also
// notices a crash between exit events.
function startWatchdog() {
  stopWatchdog();
  watchTimer = setInterval(() => void watchTick(), WATCH_INTERVAL_MS);
}

function stopWatchdog() {
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = undefined;
  }
}

async function watchTick() {
  if (watchInFlight) { return; }
  watchInFlight = true;
  try {
    const up = await probeAndCountMiss();
    if (serverProcess) {
      // We own the process; the exit event normally handles shutdown. The
      // probes catch a crash that bypassed it, but only once the start-up
      // window ended - and two consecutive misses are required, so a briefly
      // busy server isn't falsely declared crashed.
      if (up || state !== 'running') {
        ownedMisses = 0;
        return;
      }
      if (++ownedMisses >= 2) {
        ownedMisses = 0;
        state = 'crashed';
        updateStatusItem();
      }
      return;
    }
    // No server owned by the extension. Three external situations:
    //  - 'running' and the port went quiet  -> server stopped
    //  - 'starting' (no child of ours) -> becomes running once the port
    //    answers, or reverts once the launching process is gone
    //  - nothing shown, and the port answers -> a CLI start just finished
    //    loading its model
    if (up && state !== 'running') {
      state = 'running';
      stopProbeMisses = 0;
      updateStatusItem();
      startStatsPolling();
      output.appendLine('[seppia] server detected (started outside this window); adopting it.');
      vscode.window.setStatusBarMessage('Seppia: server is running', 3000);
      return;
    }
    if (state === 'running') {
      // Only declare the server gone after several consecutive misses; one
      // failed probe must not tear down a healthy status.
      if (stopProbeMisses < STOP_PROBE_MISSES) { return; }
      state = 'stopped';
      lastStats = undefined;
      stopStatsPolling();
      updateStatusItem();
      output.appendLine(`[seppia] server stopped after ${stopProbeMisses} missed probes; status updated.`);
      return;
    }
    if (state === 'starting' && !serverProcess) {
      // Only externals can be in 'starting' here: for our own child the
      // block above returned. If the launching process died without opening
      // the port, fall back to the plain stopped state.
      if (findForeignSeppiaPids().length === 0) {
        state = 'stopped';
        updateStatusItem();
        output.appendLine('[seppia] the externally-started server exited before answering; status reset to stopped.');
      }
    }
  } finally {
    watchInFlight = false;
  }
}

// ---------------------------------------------------------------------------
// Quick pick menu
// ---------------------------------------------------------------------------

async function showMenuImpl() {
  const c = cfg();
  const models = listModels();
  const currentModel = c.get<string>('modelPath', '');
  const currentDrafter = c.get<string>('drafter', 'mtp');
  const currentCtx = c.get<number>('contextSize', 1048576);

  type Item = vscode.QuickPickItem & { action?: string; value?: unknown };
  const items: Item[] = [];

  if (state === 'running' || state === 'starting') {
    items.push({ label: '$(debug-stop) Stop Server', action: 'stop' });
    items.push({ label: '$(refresh) Restart Server', action: 'restart' });
  } else {
    items.push({ label: '$(debug-start) Start Server', action: 'start' });
  }
  items.push({ label: '$(globe) Open Web UI', action: 'webui' });
  items.push({ label: '$(folder-opened) Manage Model Folders…', action: 'folders' });
  items.push({ label: '$(output) Show Logs', action: 'logs' });
  items.push({ label: '$(gear) Open Settings', action: 'settings' });
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
  items.push({ label: 'Tools', kind: vscode.QuickPickItemKind.Separator });
  items.push({ label: '$(flame) Warm Up Model…', description: 'prefill the KV cache (Copilot or OpenCode presets)', action: 'warmup' });
  items.push({ label: '$(graph) Run Bench…', description: 'serving benchmark suite', action: 'bench' });
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });

  // Version line: installed seppia version; when the background check found a
  // newer release it becomes an entry that starts the update. seppia's own
  // installer is not scripted upstream, so the flow downloads the platform
  // archive, verifies it, and extracts it over the install directory.
  if (updateInfo.kind === 'outdated') {
    items.push({
      label: `$(cloud-download) Update seppia → v${updateInfo.latest}`,
      description: updateInfo.assetName || 'download & install',
      action: 'update',
    });
    items.push({
      label: 'Open release page',
      action: 'releasePage',
    });
  } else {
    const label = updateInfo.kind === 'up-to-date'
      ? `$(info) seppia v${updateInfo.installed}`
      : updateInfo.kind === 'unknown'
        ? `$(info) seppia version: ${updateInfo.detail ?? 'checking…'}`
        : '';
    if (label) {
      items.push({
        label,
        description: updateInfo.kind === 'up-to-date' ? 'up to date' : undefined,
      });
    }
  }
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });

  items.push({ label: 'Model', kind: vscode.QuickPickItemKind.Separator });
  for (const m of models) {
    items.push({
      label: m.label,
      description: m.path === currentModel ? '$(check) current' : undefined,
      action: 'model',
      value: m.path,
    });
  }
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });

  items.push({ label: 'Drafter', kind: vscode.QuickPickItemKind.Separator });
  for (const d of ['mtp', 'dflash2', 'auto', 'none', 'dspark', 'suffix', 'hybrid']) {
    items.push({
      label: d === 'mtp' ? 'MTP' : d === 'dflash2' ? 'DFlash2' : d,
      description: d === currentDrafter ? '$(check) current' : undefined,
      action: 'drafter',
      value: d,
    });
  }
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });

  // Live models from the running server (multi-model presets, seppia >= 0.8.3).
  // Only probed while running so the menu stays instant when stopped.
  items.push({ label: 'Live Models (server)', kind: vscode.QuickPickItemKind.Separator });
  const liveModels = state === 'running' ? await fetchLiveModels() : [];
  for (const lm of liveModels) {
    items.push({
      label: lm.id,
      description: 'preload into VRAM / send a warm-up request',
      action: 'modelLive',
      value: lm.id,
    });
  }
  if (!liveModels.length) {
    items.push({
      label: state === 'running' ? '(server did not list models — too old for presets?)' : '(server not running)',
      kind: vscode.QuickPickItemKind.Separator,
    });
  }
  items.push({
    label: '$(file-add) Manage models.ini…',
    description: 'generate a multi-model preset from detected models',
    action: 'preset',
  });
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });

  items.push({ label: 'Context Size Maximum', kind: vscode.QuickPickItemKind.Separator });
  for (const p of CTX_PRESETS) {
    items.push({
      label: fmtCtx(p),
      description: p === currentCtx ? '$(check) current' : undefined,
      action: 'ctx',
      value: p,
    });
  }
  items.push({
    label: 'auto',
    description: currentCtx === 0 ? '$(check) current' : undefined,
    action: 'ctx',
    value: 0,
  });
  items.push({ label: '$(edit) Custom…', action: 'ctxCustom' });
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });

  items.push({ label: 'API Key', kind: vscode.QuickPickItemKind.Separator });
  items.push({ label: '$(key) Set API Key…', description: 'enter a custom key or leave empty to generate', action: 'apikey-set' });
  items.push({ label: '$(key) Regenerate API Key', description: 'generate a new random key', action: 'apikey-regen' });
  items.push({ label: '$(key) Copy API Key', description: 'copy current key to clipboard', action: 'apikey-copy' });
  const keyFile = getApiKeyFilePath();
  items.push({
    label: '$(file-symlink-file) Key File Location…',
    description: keyFile || 'not set',
    action: 'apikey-path',
  });
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });

  // Host selection: known hosts plus a custom entry.
  const currentHost = c.get<string>('host', '').trim();
  const knownHosts = c.get<string[]>('hosts', []) || [];
  items.push({ label: 'Host', kind: vscode.QuickPickItemKind.Separator });
  for (const h of knownHosts) {
    items.push({
      label: h || '(omit --host)',
      description: h === currentHost
        || (!currentHost && !h.trim()) ? '$(check) current' : undefined,
      action: 'host',
      value: h,
    });
  }
  if (!knownHosts.includes(currentHost)) {
    items.push({
      label: currentHost || '$(add) Custom host…',
      description: currentHost ? '$(check) current' : 'enter any IP or hostname',
      action: 'hostCustom',
      value: undefined,
    });
  }
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });

  // Vision tower: the quick switch that maps to --vision=<value>.
  const currentVision = c.get<string>('vision', '').trim();
  items.push({ label: 'Vision', kind: vscode.QuickPickItemKind.Separator });
  const visionOptions: [string, string][] = [
    ['', 'server default — omits --vision'],
    ['auto', 'let the server decide'],
    ['on', 'always load the vision tower'],
    ['off', 'never load it (--vision=off)'],
    ['resident', 'keep the tower loaded in memory'],
    ['dynamic', 'load the tower on demand, unload when idle'],
  ];
  for (const [value, description] of visionOptions) {
    items.push({
      label: value ? value : '(server default)',
      description: value === currentVision ? `$(check) current — ${description}` : description,
      action: 'vision',
      value,
    });
  }
  items.push({
    label: currentVision && !visionOptions.some(([v]) => v === currentVision)
      ? `$(eye) Custom: ${currentVision}` : '$(eye) Custom mmproj path…',
    action: 'visionCustom',
    value: currentVision,
  });
  const currentVQ = c.get<string>('visionQuant', '').trim();
  items.push({
    label: currentVQ ? `$(eye) Tower quant: ${currentVQ}` : '$(eye) Tower quant: auto…',
    description: currentVQ ? 'vision section — click to change' : 'engine default; fp8 halves tower VRAM',
    action: 'visionQuant',
  });
  // Continue integration (opt-in): register the server as a chat + autocomplete model.
  items.push({ label: 'Continue', kind: vscode.QuickPickItemKind.Separator });
  items.push({
    label: continueEnabled()
      ? '$(check) Registered in Continue'
      : '$(plug) Register in Continue…',
    description: continueEnabled() ? 'click to remove' : 'chat + tab autocomplete via ~/.continue/config.yaml',
    action: 'continue',
  });
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });

  // Wire format for the Copilot entry: each maps to a different endpoint.
  const currentApi = apiType();
  items.push({ label: 'API Format', kind: vscode.QuickPickItemKind.Separator });
  const apiOptions: [ApiType, string][] = [
    ['chat-completions', 'POST /v1/chat/completions'],
    ['responses', 'POST /v1/responses'],
    ['messages', 'POST /v1/messages (Anthropic)'],
  ];
  for (const [value, description] of apiOptions) {
    items.push({
      label: value,
      description: value === currentApi ? `$(check) current — ${description}` : description,
      action: 'api',
      value,
    });
  }
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });

  // KV cache preset (rewrites seppia.quant as kv=<value>).
  const currentKv = (c.get<string>('quant', '').match(/^kv=([a-z0-9_]+)$/)?.[1]) || '';
  items.push({ label: 'KV Cache', kind: vscode.QuickPickItemKind.Separator });
  // seppia >= 0.8.3: ternary/k8v4/int4/fp4 KV formats are Inkling-2-Mini only.
  const inklingOnly = new Set(['tq3', 'tq4', 'k8v4', 'int4', 'fp4']);
  const kvOptions = ['seal2', 'seal3', 'seal4', 'seal42', 'tq3', 'tq4', 'k8v4', 'fp8', 'int8', 'int4', 'fp4', 'bf16'];
  for (const kv of kvOptions) {
    items.push({
      label: inklingOnly.has(kv) ? `${kv} (Inkling-2 only)` : kv,
      description: kv === currentKv ? '$(check) current' : undefined,
      action: 'kv',
      value: kv,
    });
  }
  items.push({
    label: currentKv ? `$(check) custom: ${c.get<string>('quant', '')}` : '$(gear) Custom quant spec…',
    action: 'kvCustom',
  });

  // Memory budgets: both default off (fast path); turning either on trades
  // speed for capacity by moving data into host RAM over PCIe.
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
  items.push({ label: 'Memory', kind: vscode.QuickPickItemKind.Separator });
  const vramB = c.get<string>('vramBudget', '').trim();
  const kvHostB = c.get<string>('kvHostBudget', '').trim();
  items.push({
    label: vramB ? `$(check) VRAM budget: ${vramB}` : 'VRAM budget: off',
    description: vramB
      ? 'MoE experts spill to host RAM (slower) — click to change'
      : "no --vram-budget — click to set (auto, 8gb, …)",
    action: 'vramBudget',
  });
  items.push({
    label: kvHostB ? `$(check) KV host parking: ${kvHostB}` : 'KV host parking: off',
    description: kvHostB
      ? 'KV cache lives in host RAM (slower) — click to change'
      : 'no --kv-host-budget — click to set (auto, 8gb, …)',
    action: 'kvHostBudget',
  });
  const kvDisk = c.get<string>('kvDisk', 'auto').trim();
  items.push({
    label: kvDisk ? `$(check) KV disk parking: ${kvDisk}` : 'KV disk parking: off',
    description: kvDisk
      ? 'warm prefixes park on NVMe — click to change'
      : 'no --kv-disk — warmup park will fail; click to set (auto)',
    action: 'kvDisk',
  });
  const kvGrowOff = c.get<boolean>('kvGrow', true) === false;
  items.push({
    label: kvGrowOff ? 'Elastic KV grow: off' : '$(check) Elastic KV grow: on',
    description: kvGrowOff
      ? '--no-kv-grow — cache stays fixed size'
      : 'server default — cache expands on demand (v0.8.3: lossless shrink)',
    action: 'kvgrow',
  });
  const spillMode = String(c.get('spillMode', '') || '').trim();
  items.push({
    label: spillMode ? `$(check) Spill mode: ${spillMode}` : 'Spill mode: auto (server)',
    description: 'hybrid CPU+GPU MoE spilling (seppia >= 0.8.3)',
    action: 'spillmode',
  });
  const pleIo = String(c.get('pleIo', '') || '').trim();
  items.push({
    label: pleIo ? `$(check) PLE table IO: ${pleIo}` : 'PLE table IO: auto (server)',
    description: 'ram = pinned zero-copy; direct = NVMe streaming',
    action: 'pleio',
  });
  const pleCache = String(c.get('pleCache', '') || '').trim();
  items.push({
    label: pleCache ? `$(check) PLE cache: ${pleCache}` : 'PLE cache: auto (server)',
    description: 'host-RAM cache for direct-mode PLE reads',
    action: 'plecache',
  });
  const moeHost = String(c.get('moeHostBudget', '') || '').trim();
  items.push({
    label: moeHost ? `$(check) MoE host budget: ${moeHost}` : 'MoE host budget: auto (server)',
    description: 'pinned host RAM for spilled MoE experts — off forces full VRAM residency',
    action: 'moehost',
  });
  const embedRaw = c.get('embedHost', true);
  const embedNorm = embedRaw === true ? 'on' : embedRaw === false ? 'off' : String(embedRaw || 'on');
  items.push({
    label: embedNorm === 'off' ? 'Embed host RAM: off' : embedNorm === 'auto' ? 'Embed host RAM: auto' : '$(check) Embed host RAM: on',
    description: 'BF16 embedding table in pinned host RAM (frees VRAM)',
    action: 'embedhost',
  });

  // Thinking controls: reserve tokens for the final answer, loop guard.
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
  items.push({ label: 'Thinking', kind: vscode.QuickPickItemKind.Separator });
  const reserve = c.get<number>('thinkingReserve', 0);
  const guard = c.get<string>('thinkingLoopGuard', '').trim();
  items.push({
    label: reserve > 0 ? `$(check) Answer reserve: ${reserve}` : 'Answer reserve…',
    description: reserve > 0 ? 'tokens kept for the final answer' : 'off (seppia default)',
    action: 'reserve',
  });
  items.push({
    label: `Loop guard: ${guard || 'default'}`,
    description: guard ? `$(check) current — --thinking-loop-guard=${guard}` : 'not passed (seppia default: off)',
    action: 'guard',
    value: guard,
  });
  items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });

  if (lastStats) {
    const s = lastStats as Record<string, any>;
    const lr = s.last_request || {};
    const kv = s.kv || {};
    const gpu = s.gpu || {};
    const sys = s.system || {};
    const tps = lr.decode_tok_s > 0 ? lr.decode_tok_s.toFixed(1) + ' tok/s' : '—';
    const kvTxt = kv.max_tokens > 0 ? `${fmtTok(kv.used_tokens)} / ${fmtTok(kv.max_tokens)}` : '—';
    const vramTxt = gpu.vram_total_bytes > 0
      ? `${(gpu.vram_used_bytes / 2**30).toFixed(1)}/${(gpu.vram_total_bytes / 2**30).toFixed(1)} GB`
      : '—';
    const ramTxt = sys.ram_total_bytes > 0
      ? `${(sys.ram_used_bytes / 2**30).toFixed(1)}/${(sys.ram_total_bytes / 2**30).toFixed(1)} GB`
      : '—';
    items.push({ label: `Decode: ${tps}   KV: ${kvTxt}`, kind: vscode.QuickPickItemKind.Separator });
    items.push({ label: `GPU: ${vramTxt}   RAM: ${ramTxt}`, kind: vscode.QuickPickItemKind.Separator });
    if (lr.ttft_s > 0) {
      items.push({ label: `TTFT: ${lr.ttft_s.toFixed(2)}s`, kind: vscode.QuickPickItemKind.Separator });
    }
    // SpillStats (seppia >= 0.8.3): spilled-MoE tier bytes, when reported.
    const spillStats = s.spill;
    if (spillStats && typeof spillStats === 'object') {
      const sp = spillStats as Record<string, unknown>;
      const bits: string[] = [];
      if (typeof sp.mode === 'string' && sp.mode) { bits.push(sp.mode); }
      for (const [key, label] of [['host_bytes', 'host'], ['disk_bytes', 'disk'], ['gpu_bytes', 'gpu']] as const) {
        const n = sp[key];
        if (typeof n === 'number' && n > 0) { bits.push(`${label} ${(n / 2 ** 30).toFixed(2)}GB`); }
      }
      if (bits.length) {
        items.push({ label: `Spill: ${bits.join(' · ')}`, kind: vscode.QuickPickItemKind.Separator });
      }
    }
  }

  const pick = await vscode.window.showQuickPick(items, {
    placeHolder: `Seppia — ${state}`,
    matchOnDescription: true,
  });
  if (!pick || !pick.action) { return; }

  switch (pick.action) {
    case 'start': await startServer(); break;
    case 'stop': await stopServer(); break;
    case 'restart': await stopServer(); await startServer(); break;
    case 'webui': await openWebUIPage(); break;
    case 'folders': await promptModelFolders(true); break;
    case 'logs': output.show(true); break;
    case 'settings': await openSettingsPage(); break;
    case 'model':
      await cfg().update('modelPath', pick.value, vscode.ConfigurationTarget.Global);
      vscode.window.setStatusBarMessage('Seppia: model updated', 3000);
      break;
    case 'drafter':
      await cfg().update('drafter', pick.value, vscode.ConfigurationTarget.Global);
      vscode.window.setStatusBarMessage(`Seppia: drafter set to ${pick.value}`, 3000);
      break;
    case 'ctx':
      await setContextSize(pick.value as number);
      break;
    case 'ctxCustom': {
      const input = await vscode.window.showInputBox({
        prompt: 'Context size maximum in tokens (0 = auto)',
        value: String(currentCtx),
        validateInput: (v) => /^\d+$/.test(v) ? null : 'Enter a non-negative integer',
      });
      if (input !== undefined) {
        await setContextSize(parseInt(input, 10));
      }
      break;
    }
    case 'host':
      await setHost(String(pick.value ?? ''));
      break;
    case 'hostCustom': {
      const input = await vscode.window.showInputBox({
        title: 'Custom Host',
        prompt: 'IP or hostname to pass to --host (leave empty to omit)',
        value: c.get<string>('host', ''),
        ignoreFocusOut: true,
      });
      if (input !== undefined) {
        await setHost(input.trim());
      }
      break;
    }
    case 'kv':
      await cfg().update('kvQuant', pick.value, vscode.ConfigurationTarget.Global);
      await cfg().update('quant', `kv=${pick.value}`, vscode.ConfigurationTarget.Global);
      vscode.window.setStatusBarMessage(`Seppia: KV cache set to ${pick.value}`, 3000);
      if (inklingOnly.has(String(pick.value)) && !/inkling/i.test(c.get<string>('modelPath', ''))) {
        vscode.window.showWarningMessage(
          `Seppia: kv=${pick.value} is Inkling-2-only — seppia >= 0.8.3 rejects it for other model families.`,
        );
      }
      break;
    case 'kvgrow': {
      const next = !(c.get<boolean>('kvGrow', true) !== false);
      await cfg().update('kvGrow', next, vscode.ConfigurationTarget.Global);
      vscode.window.setStatusBarMessage(`Seppia: elastic KV grow ${next ? 'on' : 'off'} — restart the server to apply`, 4000);
      break;
    }
    case 'spillmode': {
      const picked = await vscode.window.showQuickPick([
        { label: 'auto (server default)', description: 'hybrid when the CPU can compute misses, else gpu', value: '' },
        { label: 'hybrid', description: 'CPU miss-compute + GPU LRU for spilled MoE experts', value: 'hybrid' },
        { label: 'gpu', description: 'GPU-only LRU cache for spilled experts', value: 'gpu' },
      ], { title: 'Spill mode (seppia >= 0.8.3)' });
      if (picked) {
        await cfg().update('spillMode', picked.value, vscode.ConfigurationTarget.Global);
        vscode.window.setStatusBarMessage(`Seppia: spill mode ${picked.value || 'auto'} — restart the server to apply`, 4000);
      }
      break;
    }
    case 'pleio': {
      const picked = await vscode.window.showQuickPick([
        { label: 'auto (server)', description: 'pinned RAM → mmap → direct, as resources allow', value: '' },
        { label: 'ram', description: 'pin the table in host RAM — fastest; needs pin budget', value: 'ram' },
        { label: 'mmap', description: 'OS page cache', value: 'mmap' },
        { label: 'direct', description: 'batched O_DIRECT NVMe streaming (low-RAM path)', value: 'direct' },
      ], { title: 'PLE table IO (--ple-io)' });
      if (picked) {
        await cfg().update('pleIo', picked.value, vscode.ConfigurationTarget.Global);
        vscode.window.setStatusBarMessage(`Seppia: PLE IO ${picked.value || 'auto'} — restart the server to apply`, 4000);
      }
      break;
    }
    case 'plecache': {
      const picked = await vscode.window.showQuickPick([
        { label: 'auto (server)', description: 'omit the flag — server default', value: '' },
        { label: 'off', description: 'disable the cache', value: 'off' },
        { label: 'custom size…', description: 'MiB integer or size+unit (512mb, 2gb)', value: '__custom__' },
      ], { title: 'PLE cache (--ple-cache)' });
      if (!picked) { break; }
      let next = picked.value;
      if (next === '__custom__') {
        const input = await vscode.window.showInputBox({
          title: 'PLE cache size',
          prompt: 'auto, off, or a size (512mb, 2gb)',
          value: String(cfg().get('pleCache', '') || ''),
          validateInput: (v) => (!v.trim() || /^(auto|off|none|\d+(\.\d+)?(kib|mib|gib|kb|mb|gb|k|m|g|b)?)$/i.test(v.trim())) ? null : 'auto, off, or a size',
          ignoreFocusOut: true,
        });
        if (input === undefined) { break; }
        next = input.trim();
      }
      await cfg().update('pleCache', next, vscode.ConfigurationTarget.Global);
      vscode.window.setStatusBarMessage(`Seppia: PLE cache ${next || '(auto)'} — restart the server to apply`, 4000);
      break;
    }
    case 'moehost': {
      const picked = await vscode.window.showQuickPick([
        { label: '(omit — server default)', description: 'planner decides expert hosting', value: '' },
        { label: 'auto', description: 'explicit auto budget', value: 'auto' },
        { label: 'off', description: 'no host backing — every expert layer must fit in VRAM', value: 'off' },
        { label: 'custom size…', description: 'e.g. 8gb of pinned host RAM', value: '__custom__' },
      ], { title: 'MoE host budget (--moe-host-budget)' });
      if (!picked) { break; }
      let next = picked.value;
      if (next === '__custom__') {
        const input = await vscode.window.showInputBox({
          title: 'MoE host budget',
          prompt: 'size+unit, e.g. 8gb',
          value: String(cfg().get('moeHostBudget', '') || ''),
          validateInput: (v) => /^\d+(\.\d+)?\s?(b|k|kb|m|mb|g|gb)$/i.test(v.trim()) ? null : 'use a size like 8gb',
          ignoreFocusOut: true,
        });
        if (input === undefined) { break; }
        next = input.trim();
      }
      await cfg().update('moeHostBudget', next, vscode.ConfigurationTarget.Global);
      vscode.window.setStatusBarMessage(`Seppia: MoE host budget ${next || '(auto)'} — restart the server to apply`, 4000);
      break;
    }
    case 'embedhost': {
      const picked = await vscode.window.showQuickPick([
        { label: 'auto', description: 'memory planner decides (server default)', value: 'auto' },
        { label: 'on', description: '--embed-host: BF16 table in pinned host RAM (frees VRAM)', value: 'on' },
        { label: 'off', description: '--no-embed-host: keep the table in VRAM', value: 'off' },
      ], { title: 'Embed host RAM' });
      if (picked) {
        await cfg().update('embedHost', picked.value, vscode.ConfigurationTarget.Global);
        vscode.window.setStatusBarMessage(`Seppia: embed host ${picked.value} — restart the server to apply`, 4000);
      }
      break;
    }
    case 'modelLive':
      await preloadLiveModel(String(pick.value ?? ''));
      break;
    case 'preset':
      await manageModelsPreset();
      break;
    case 'kvCustom': {
      const input = await vscode.window.showInputBox({
        title: 'Quantization spec',
        prompt: 'Full --quant spec (leave empty to omit; e.g. kv=fp8,dense=int8)',
        value: c.get<string>('quant', ''),
        ignoreFocusOut: true,
      });
      if (input !== undefined) {
        await cfg().update('quant', input.trim(), vscode.ConfigurationTarget.Global);
        vscode.window.setStatusBarMessage(`Seppia: quant set to ${input.trim() || '(omitted)'}`, 3000);
      }
      break;
    }
    case 'vramBudget': {
      const input = await vscode.window.showInputBox({
        title: 'VRAM budget',
        prompt: "Empty = off (fast path). 'auto' caps at free VRAM and spills MoE experts to host RAM (slower). Or a size like 8gb.",
        value: c.get<string>('vramBudget', ''),
        validateInput: (v) => (!v.trim() || /^auto$/i.test(v.trim()) || /^\d+(\.\d+)?\s?(b|k|kb|m|mb|g|gb)$/i.test(v.trim()))
          ? null : 'Use empty, auto, or a size like 8gb',
        ignoreFocusOut: true,
      });
      if (input !== undefined) {
        await cfg().update('vramBudget', input.trim(), vscode.ConfigurationTarget.Global);
        vscode.window.setStatusBarMessage(`Seppia: VRAM budget ${input.trim() || '(off)'} — restart the server to apply`, 4000);
      }
      break;
    }
    case 'kvHostBudget': {
      const input = await vscode.window.showInputBox({
        title: 'KV host parking',
        prompt: "Empty = off (fast path). 'auto' or a size like 8gb lets the KV cache exceed VRAM over PCIe (slower).",
        value: c.get<string>('kvHostBudget', ''),
        validateInput: (v) => (!v.trim() || /^auto$/i.test(v.trim()) || /^\d+(\.\d+)?\s?(b|k|kb|m|mb|g|gb)$/i.test(v.trim()))
          ? null : 'Use empty, auto, or a size like 8gb',
        ignoreFocusOut: true,
      });
      if (input !== undefined) {
        await cfg().update('kvHostBudget', input.trim(), vscode.ConfigurationTarget.Global);
        vscode.window.setStatusBarMessage(`Seppia: KV host parking ${input.trim() || '(off)'} — restart the server to apply`, 4000);
      }
      break;
    }
    case 'kvDisk': {
      const input = await vscode.window.showInputBox({
        title: 'KV disk parking',
        prompt: "'auto' uses the default dir (~/.cache/seppia/kv); a path overrides it; empty = off (warmup park will fail).",
        value: c.get<string>('kvDisk', 'auto'),
        validateInput: () => null,
        ignoreFocusOut: true,
      });
      if (input !== undefined) {
        await cfg().update('kvDisk', input.trim(), vscode.ConfigurationTarget.Global);
        vscode.window.setStatusBarMessage(`Seppia: KV disk parking ${input.trim() || '(off)'} — restart the server to apply`, 4000);
      }
      break;
    }
    case 'reserve': {
      const input = await vscode.window.showInputBox({
        title: 'Thinking answer reserve',
        prompt: 'Tokens reserved for the final answer (0 = off)',
        value: String(c.get<number>('thinkingReserve', 0)),
        validateInput: (v) => /^\d+$/.test(v.trim()) ? null : 'Enter a non-negative integer',
        ignoreFocusOut: true,
      });
      if (input !== undefined) {
        await cfg().update('thinkingReserve', parseInt(input.trim(), 10), vscode.ConfigurationTarget.Global);
        vscode.window.setStatusBarMessage('Seppia: thinking reserve updated — restart the server to apply', 4000);
      }
      break;
    }
    case 'guard': {
      const picked = await vscode.window.showQuickPick([
        { label: 'default', description: 'do not pass the flag (seppia default: off)', value: '' },
        { label: 'on', description: '--thinking-loop-guard=on', value: 'on' },
        { label: 'off', description: '--thinking-loop-guard=off', value: 'off' },
      ], { title: 'Thinking loop guard' });
      if (picked) {
        await cfg().update('thinkingLoopGuard', picked.value, vscode.ConfigurationTarget.Global);
        vscode.window.setStatusBarMessage('Seppia: loop guard updated — restart the server to apply', 4000);
      }
      break;
    }
    case 'continue':
      await toggleContinueIntegration();
      break;
    case 'api':
      await cfg().update('apiType', pick.value, vscode.ConfigurationTarget.Global);
      vscode.window.setStatusBarMessage(`Seppia: API format set to ${pick.value}`, 3000);
      break;
    case 'vision':
      await setVision(String(pick.value ?? ''));
      break;
    case 'visionCustom':
      await pickVisionChoice('Seppia — custom vision value');
      break;
    case 'visionQuant': {
      const cur = c.get<string>('visionQuant', '').trim();
      const opts: [string, string][] = [
        ['', 'auto (engine default)'], ['fp8', 'halves tower VRAM vs bf16'],
        ['int8', 'same size as fp8'], ['mxfp8', 'microscaling fp8'],
        ['nvfp4', 'smallest tower'], ['int4', '4-bit'], ['w4a8', '4-bit/8-bit'],
        ['bf16', 'full precision'],
      ];
      const chosen = await vscode.window.showQuickPick(opts.map(([value, d]) => ({
        label: d, description: value === cur ? 'current' : undefined, value,
      })), { placeHolder: 'Vision tower quant' });
      if (chosen) { await cfg().update('visionQuant', chosen.value, vscode.ConfigurationTarget.Global); }
      break;
    }
    case 'apikey-set':
      await setApiKeyDialog();
      break;
    case 'apikey-regen':
      await regenerateApiKeyImpl();
      break;
    case 'apikey-copy':
      await copyApiKeyToClipboard();
      break;
    case 'apikey-path':
      await setApiKeyPathDialog();
      break;
    case 'warmup':
      await warmupImpl();
      break;
    case 'bench':
      await runBenchImpl();
      break;
    case 'update':
      await runUpdate();
      break;
    case 'releasePage':
      if (updateInfo.kind === 'outdated' && updateInfo.url) {
        await vscode.env.openExternal(vscode.Uri.parse(updateInfo.url));
      }
      break;
  }
}

// ---------------------------------------------------------------------------
// Live models, cold-swap preload, and models.ini presets (seppia >= 0.8.3)
// ---------------------------------------------------------------------------

// Resolve the server key (key file first, then secret storage) and hand it to
// `send` — same precedence the stats poller uses.
function withServerKey<T>(send: (key?: string) => T): Promise<T> {
  return new Promise((resolve) => {
    try {
      const keyFile = getApiKeyFilePath();
      if (keyFile && fs.existsSync(keyFile)) {
        const fileKey = fs.readFileSync(keyFile, 'utf8').trim().replace(/^["']|["']$/g, '');
        if (fileKey) { resolve(send(fileKey)); return; }
      }
    } catch { /* fall through to secret storage */ }
    getApiKey().then((k) => resolve(send(k)), () => resolve(send(undefined)));
  });
}

// GET /v1/models; [] on any failure (the menu shows a placeholder then).
async function fetchLiveModels(): Promise<{ id: string }[]> {
  const port = cfg().get<number>('port', 8003);
  const get = (key?: string) => new Promise<{ id: string }[]>((resolve) => {
    const headers: Record<string, string> = {};
    if (key) { headers['Authorization'] = `Bearer ${key}`; }
    const req = http.get({ host: probeHost(), port, path: '/v1/models', timeout: 4000, headers }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) { resolve([]); return; }
        try {
          const data = JSON.parse(body) as { data?: { id?: unknown }[] };
          const list = Array.isArray(data.data) ? data.data : [];
          resolve(list.map((m) => ({ id: String(m?.id ?? '') })).filter((m) => m.id));
        } catch { resolve([]); }
      });
    });
    req.on('error', () => resolve([]));
    req.on('timeout', () => { req.destroy(); resolve([]); });
  });
  return withServerKey(get);
}

// A cold model swap pays the full load time on the first request (minutes for
// a big model from NVMe). Send a 1-token completion with a generous timeout so
// the swap happens now and the next real request is instant.
async function preloadLiveModel(id: string): Promise<void> {
  if (!id) { return; }
  const port = cfg().get<number>('port', 8003);
  const timeoutMs = ((cfg().get<number>('queueTimeoutS', 600) || 600) + 300) * 1000;
  output.appendLine(`[seppia] preloading model ${id} (cold swap can take minutes)`);
  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Seppia: loading model "${id}"…`, cancellable: false },
    async () => {
      const post = (key?: string) => new Promise<boolean>((resolve) => {
        const payload = JSON.stringify({ model: id, messages: [{ role: 'user', content: 'hi' }], max_tokens: 1, stream: false });
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload)),
        };
        if (key) { headers['Authorization'] = `Bearer ${key}`; }
        const req = http.request(
          { host: probeHost(), port, path: '/v1/chat/completions', method: 'POST', timeout: timeoutMs, headers },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode === 200));
          },
        );
        req.on('error', () => resolve(false));
        req.on('timeout', () => { req.destroy(); resolve(false); });
        req.write(payload);
        req.end();
      });
      const ok = await withServerKey(post);
      if (ok) {
        vscode.window.setStatusBarMessage(`Seppia: model ${id} is resident`, 5000);
      } else {
        vscode.window.showWarningMessage(`Seppia: preload of ${id} failed — check the server output.`);
      }
    },
  );
}

// Tower quant lives in the vision setting, not the global quant spec; older
// configs kept it as a vision= component of quant, so fall back to that.
function visionQuantSpec(): string {
  const q = String(cfg().get('visionQuant', '') || '').trim().toLowerCase();
  if (q) { return q; }
  const m = /vision=([a-z0-9]+)/i.exec(String(cfg().get('quant', '') || ''));
  return m ? m[1].toLowerCase() : '';
}

// Quant spec as passed to the engine: global spec minus any vision= component,
// plus the vision-section tower quant.
function effectiveQuant(): string {
  const base = String(cfg().get('quant', '') || '')
    .split(',').filter((p) => !/^vision=/i.test(p.trim())).join(',');
  const vq = visionQuantSpec();
  return vq ? (base ? `${base},vision=${vq}` : `vision=${vq}`) : base;
}

// mmproj weights: explicit setting first, then a scan of the model folder and
// its parent (the engine only looks next to the model file itself).
function detectVisionWeights(): string {
  const cur = String(cfg().get('visionPath', '') || '').trim();
  if (cur) { return cur; }
  const dir = path.dirname(String(cfg().get('modelPath', '') || ''));
  for (const d of [dir, path.dirname(dir)]) {
    try {
      const hit = fs.readdirSync(d).find((f) => /^mmproj.*\.(gguf|safetensors)$/i.test(f));
      if (hit) { return path.join(d, hit); }
    } catch { /* unreadable dir */ }
  }
  return '';
}

// Auto VRAM cap: when seppia.vramBudget is unset, derive it from currently
// free VRAM minus reserves — vision tower peak (quant aware), CUDA context &
// workspace (~0.9 GiB), desktop churn (~0.5 GiB). KV auto-fit fills up to the
// cap; the vision tower's share stays guaranteed (vision-first ordering).
function calcVramBudget(): string {
  try {
    const out = cp.execSync('nvidia-smi --query-gpu=memory.free --format=csv,noheader,nounits',
      { encoding: 'utf8', timeout: 5000 });
    const freeMiB = parseInt(out.trim().split(/\r?\n/)[0], 10);
    if (!Number.isFinite(freeMiB)) { return ''; }
    let reserveMiB = 1000;
    const vm = String(cfg().get('vision', '') || '').trim().toLowerCase();
    if (vm !== 'off') {
      const fmt = visionQuantSpec() || 'bf16';
      reserveMiB += ['nvfp4', 'int4', 'w4a8'].includes(fmt) ? 400
        : ['fp8', 'int8', 'mxfp8'].includes(fmt) ? 650
          : 1100;
    }
    const gb = Math.floor(((freeMiB - reserveMiB) / 1024) * 10) / 10;
    return gb >= 12 ? `${gb}gb` : '';
  } catch { return ''; }
}

// Builds the [*] section lines from the current preferences. Shared by the
// preset generator and syncPresetIni so a regenerated INI and a synced INI
// never drift apart. runtimeVision/runtimeCtx overrides win for the running
// instance without touching saved preferences.
function presetStarLines(loadOnStartup: string): string[] {
  const lines: string[] = [];
  if (loadOnStartup) { lines.push(`load-on-startup = ${loadOnStartup}`); }
  lines.push(`ctx = ${ctxArg()}`);
  const drafter = String(cfg().get('drafter', 'mtp'));
  if (drafter && drafter !== 'none') { lines.push(`drafter = ${drafter}`); }
  const quant = effectiveQuant();
  if (quant) { lines.push(`quant = ${quant}`); }
  const embedRawP = cfg().get('embedHost', true);
  const embedP = embedRawP === true ? 'on' : embedRawP === false ? 'off' : String(embedRawP || '');
  if (embedP === 'on') { lines.push('embed-host = on'); }
  else if (embedP === 'off') { lines.push('embed-host = off'); }
  const vision = (runtimeVision || String(cfg().get('vision', ''))).trim();
  if (vision) { lines.push(`vision = ${vision}`); }
  const pleIoP = String(cfg().get('pleIo', '') || '').trim();
  if (pleIoP) { lines.push(`ple-io = ${pleIoP}`); }
  const pleCacheP = String(cfg().get('pleCache', '') || '').trim();
  if (pleCacheP) { lines.push(`ple-cache = ${pleCacheP}`); }
  const moeHostP = String(cfg().get('moeHostBudget', '') || '').trim();
  if (moeHostP) { lines.push(`moe-host-budget = ${moeHostP}`); }
  // Engine keys the preset loader honours but the old writer dropped — without
  // kv-disk the KV auto-fit eats all VRAM and the vision tower can't load.
  const kvDiskP = String(cfg().get('kvDisk', 'auto') || '').trim();
  if (kvDiskP && kvDiskP !== 'off') { lines.push(`kv-disk = ${kvDiskP}`); }
  const vramBP = String(cfg().get('vramBudget', '') || '').trim() || calcVramBudget();
  if (vramBP) { lines.push(`vram-budget = ${vramBP}`); }
  const kvHostP = String(cfg().get('kvHostBudget', '') || '').trim();
  if (kvHostP) { lines.push(`kv-host-budget = ${kvHostP}`); }
  const spillP = String(cfg().get('spillMode', '') || '').trim();
  if (spillP) { lines.push(`spill-mode = ${spillP}`); }
  const draftP = Number(cfg().get('draftTokens', 0)) || 0;
  if (draftP > 0) { lines.push(`draft-tokens = ${draftP}`); }
  const minConfP = String(cfg().get('minConfidence', '') || '').trim();
  if (minConfP) { lines.push(`min-confidence = ${minConfP}`); }
  const chunkP = Number(cfg().get('prefillChunk', 4096)) || 0;
  if (chunkP > 0) { lines.push(`prefill-chunk = ${chunkP}`); }
  return lines;
}

// Rewrites an existing models.ini's [*] section from the current preferences,
// preserving model sections and the load-on-startup choice. Without this,
// settings edits (vision fallbacks, PLE/MoE menu changes) never reach a
// preset-launched server — the stale INI silently wins and retries no-op.
function syncPresetIni(iniPath: string): void {
  let raw = '';
  try { raw = fs.readFileSync(iniPath, 'utf8'); } catch { return; }
  const sections: { name: string; lines: string[] }[] = [];
  let cur: { name: string; lines: string[] } | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*\[([^\]]+)\]\s*$/);
    if (m) { cur = { name: m[1], lines: [] }; sections.push(cur); }
    else if (cur) { cur.lines.push(line); }
  }
  const star = sections.find((s) => s.name === '*');
  if (!star) { return; }
  const losLine = star.lines.find((l) => /^\s*load-on-startup\s*=/.test(l)) || '';
  const los = losLine.includes('=') ? losLine.split('=').slice(1).join('=').trim() : '';
  star.lines = presetStarLines(los);
  const out: string[] = ['version = 1', ''];
  for (const s of sections) {
    out.push(`[${s.name}]`);
    out.push(...s.lines);
    out.push('');
  }
  fs.writeFileSync(iniPath, out.join(os.EOL));
}

// Generate a models.ini preset from the detected model folders: toggle which
// models join, pick one to load on startup, write the INI, and point
// seppia.modelsPreset at it. The [*] section inherits current engine prefs.
async function manageModelsPreset(): Promise<void> {
  const models = listModels();
  if (!models.length) {
    vscode.window.showErrorMessage('Seppia: no models found — configure seppia.modelFolders first.');
    return;
  }
  const chosen: { label: string; path: string }[] = [];
  for (;;) {
    const items: (vscode.QuickPickItem & { path?: string })[] = models.map((m) => ({
      label: `${chosen.some((c) => c.path === m.path) ? '[x] ' : '[ ] '}${m.label}`,
      description: path.dirname(m.path),
      path: m.path,
    }));
    items.push({ label: 'Done', description: chosen.length ? `${chosen.length} selected` : 'select at least one' });
    const sel = await vscode.window.showQuickPick(items, { placeHolder: 'Toggle models, then Done', matchOnDescription: true });
    if (!sel) { return; }
    if (!sel.path) { break; } // Done
    const i = chosen.findIndex((c) => c.path === sel.path);
    if (i >= 0) { chosen.splice(i, 1); }
    else { chosen.push({ label: sel.label.replace(/^\[[x ]\] /, ''), path: sel.path }); }
  }
  if (!chosen.length) { return; }
  // Section ids (the /v1/models names), de-duplicated.
  const ids = new Map<string, string>();
  const used = new Set<string>();
  for (const m of chosen) {
    const base = m.label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'model';
    let id = base;
    for (let n = 2; used.has(id); n++) { id = `${base}-${n}`; }
    used.add(id);
    ids.set(m.path, id);
  }
  const los = await vscode.window.showQuickPick(
    [
      { label: '(lazy — load on first request)', value: '' },
      ...chosen.map((m) => ({ label: m.label, description: ids.get(m.path), value: ids.get(m.path) as string })),
    ],
    { placeHolder: 'Load on startup' },
  );
  if (!los) { return; }
  const drafter = String(cfg().get('drafter', 'mtp'));
  const lines = ['version = 1', '', '[*]', ...presetStarLines(los.value), ''];
  for (const m of chosen) {
    lines.push(`[${ids.get(m.path)}]`);
    lines.push(`model = ${m.path}`);
    // No `alias =` line: seppia treats alias as the model id, which desyncs
    // load-on-startup. Drafter weights are model-relative — write the path.
    if (drafter === 'dflash2') {
      const dp = findDrafterPath(m.path);
      if (dp) { lines.push(`drafter-path = ${dp}`); }
      else { output.appendLine(`[seppia] warning: dflash2 selected but no drafter weights found for ${m.label}`); }
    }
    lines.push('');
  }
  const iniPath = path.join(context.globalStorageUri.fsPath, 'models.ini');
  fs.mkdirSync(path.dirname(iniPath), { recursive: true });
  fs.writeFileSync(iniPath, lines.join(os.EOL));
  await cfg().update('modelsPreset', iniPath, vscode.ConfigurationTarget.Global);
  vscode.window.setStatusBarMessage('Seppia: models.ini written — restart the server to serve the preset', 6000);
  output.appendLine(`[seppia] wrote models preset ${iniPath} (${chosen.length} models)`);
}

// Install root the upstream installer uses: %LOCALAPPDATA%\seppia on Windows,
// ~/.local elsewhere. Falls back to the parent of the configured executable so
// a custom install location keeps updating in place.
function resolveInstallRoot(): string {
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'seppia');
  }
  const exe = cfg().get<string>('executablePath', 'seppia').trim();
  if (path.isAbsolute(exe)) { return path.dirname(exe); }
  const home = process.env.HOME || process.env.USERPROFILE;
  if (home) { return path.join(home, '.local'); }
  return exe;
}

// ---------------------------------------------------------------------------
// Update flow: download + verify + install the latest release
// ---------------------------------------------------------------------------

function sha256OfFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', (d) => hash.update(d))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

// Downloads the latest release archive, verifies it against SHA256SUMS.txt,
// and extracts it over the current install directory (bin\ on Windows, bin
// elsewhere). The running server is left alone: the files are replaced on
// disk and the new version applies at the next start.
async function runUpdate(): Promise<void> {
  if (updateInfo.kind !== 'outdated') { return; }
  const { latest, assetUrl, assetName, shaUrl } = updateInfo;
  if (!assetUrl) {
    await vscode.env.openExternal(vscode.Uri.parse(updateInfo.url || 'https://github.com/sfumato-ai/seppia/releases'));
    return;
  }
  const isWin = process.platform === 'win32';
  if (!isWin && process.platform !== 'linux') {
    await vscode.window.showErrorMessage('Seppia has no build for this platform (Windows and Linux only).');
    return;
  }
  if (isWin && process.arch !== 'x64') {
    await vscode.window.showErrorMessage('Seppia ships Windows x64 prebuilts only.');
    return;
  }
  const tmpDir = path.join(os.tmpdir(), `seppia-update-${latest}`);
  // Archives extract a `bin/` folder into the install root, so aim at the
  // parent of the current executable (or the upstream default install root).
  const installRoot = resolveInstallRoot();
  const binDir = path.join(installRoot, 'bin');

  const choice = await vscode.window.showWarningMessage(
    `Seppia ${latest} is available (you have ${updateInfo.installed}). Download and install it?`,
    { modal: true, detail: `Archive: ${assetName}\nInstall folder: ${binDir}\nThe running server keeps the current version until it is restarted.` },
    'Download & Install', 'Cancel'
  );
  if (choice !== 'Download & Install') { return; }

  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Downloading seppia ${latest}…`, cancellable: false },
      async (progress) => {
        fs.mkdirSync(tmpDir, { recursive: true });
        const archive = path.join(tmpDir, assetName);
        await downloadToFile(assetUrl, archive, (received) =>
          progress.report({ message: `${(received / 1e6).toFixed(0)} MB` }));

        progress.report({ message: 'Verifying…' });
        // Verify against the release's SHA256SUMS.txt when it is available.
        const sumEntry = await downloadText(shaUrl);
        const expected = sumEntry?.match(new RegExp(`([a-fA-F0-9]{64})\\s+\\S*${assetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))?.[1];
        if (expected) {
          const actual = await sha256OfFile(archive);
          if (actual.toLowerCase() !== expected.toLowerCase()) {
            throw new Error('checksum mismatch — the download is corrupt or tampered with');
          }
          output.appendLine(`[seppia] update archive verified (${actual.slice(0, 12)}…)`);
        } else {
          output.appendLine('[seppia] no matching checksum in SHA256SUMS.txt; skipping verification');
        }

        // Drop the old binary first: an update may shrink the archive (the
        // cu134 build is ~300 MB smaller), and on Windows a running server
        // holds seppia.exe open, which is the honest failure mode here.
        progress.report({ message: 'Installing…' });
        const oldExe = path.join(binDir, isWin ? 'seppia.exe' : 'seppia');
        try { fs.rmSync(oldExe, { force: true }); } catch { /* locked by a running server */ }
        await extractArchive(archive, installRoot);
        if (!fs.existsSync(oldExe)) {
          throw new Error(`archive extracted but ${oldExe} is missing`);
        }
      }
    );
    await vscode.window.showInformationMessage(
      `Seppia ${latest} installed to ${binDir}. Restart the server to use it.`
    );
    // Re-run the version check so the menu/tooltip reflect the new binary.
    await refreshVersionInfo();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    output.appendLine(`[seppia] update failed: ${message}`);
    await vscode.window.showErrorMessage(`Seppia update failed: ${message}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// Streams a URL to a file. Plain http is enough for GitHub release asset
// URLs (they redirect to the CDN, which we follow once).
function downloadToFile(url: string, dest: string, onProgress?: (bytes: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const get = (u: string, redirects: number) => {
      const req = https.get(u, { headers: { 'User-Agent': 'seppia-runner' } }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode ?? 0) && redirects < 5) {
          res.resume();
          get(String(res.headers.location), redirects + 1);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} while downloading`));
          return;
        }
        const total = parseInt(String(res.headers['content-length'] ?? '0'), 10);
        let seen = 0;
        const out = fs.createWriteStream(dest);
        res.on('data', (d: Buffer) => {
          seen += d.length;
          if (onProgress && (!total || seen % (16 * 1024 * 1024) < d.length)) { onProgress(seen); }
        });
        res.pipe(out);
        out.on('finish', () => out.close(() => resolve()));
        out.on('error', reject);
        res.on('error', reject);
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(new Error('download timeout')); });
    };
    get(url, 0);
  });
}

function downloadText(url: string): Promise<string | undefined> {
  if (!url) { return Promise.resolve(undefined); }
  return new Promise((resolve) => {
    const req = https.get(url, { headers: { 'User-Agent': 'seppia-runner' } }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve(res.statusCode === 200 ? body : undefined));
    });
    req.on('error', () => resolve(undefined));
    req.on('timeout', () => { req.destroy(); resolve(undefined); });
  });
}

// Extracts a release archive into the install root (the archives contain a
// bin/ folder). Windows uses Expand-Archive for the zips, elsewhere tar for
// the tarballs. stdio is left to inherit so multi-hundred-MB extractions do
// not buffer through the extension host.
async function extractArchive(archive: string, installRoot: string): Promise<void> {
  fs.mkdirSync(installRoot, { recursive: true });
  if (process.platform === 'win32') {
    const ps = `Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${installRoot.replace(/'/g, "''")}' -Force`;
    cp.execSync(`powershell -NoProfile -Command "${ps}"`, { timeout: 900000, windowsHide: true, stdio: 'ignore' });
    return;
  }
  cp.execSync(`tar -xzf "${archive}" -C "${installRoot}"`, { timeout: 900000, windowsHide: true, stdio: 'ignore' });
}

// Rewrites the url in chatLanguageModels.json after the user changes host or
// port, so Copilot never keeps calling an address the server no longer binds.
async function syncHostToCopilotEntry(): Promise<void> {
  if (!cfg().get<boolean>('syncCopilotUrl', true)) { return; }
  const file = chatLanguageModelsPath();
  if (!fs.existsSync(file)) { return; }
  const url = `http://${clientHost()}:${cfg().get<number>('port', 8003)}${apiPath()}`;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) { return; }
    let changed = false;
    for (const entry of parsed) {
      if (!entry || entry.name !== 'Seppia' || !Array.isArray(entry.models)) { continue; }
      for (const model of entry.models) {
        if (!model || typeof model !== 'object' || model.id !== SEPPIA_MODEL_ID) { continue; }
        if (model.url !== url) {
          output.appendLine(`[seppia] Copilot endpoint url ${model.url} -> ${url}`);
          model.url = url;
          changed = true;
        }
      }
    }
    if (changed) {
      fs.writeFileSync(file, JSON.stringify(parsed, null, '\t'), 'utf8');
    }
  } catch (err) {
    output.appendLine(`[seppia] failed to update Copilot endpoint url: ${err}`);
  }
}

// Applies a --host selection from the control menu.
async function setHost(host: string): Promise<void> {
  await cfg().update('host', host, vscode.ConfigurationTarget.Global);
  await syncHostToCopilotEntry();
  if (serverProcess) {
    vscode.window.showWarningMessage(
      'Restart the server for the new host to take effect — it is still bound to the old address.',
      'Restart now'
    ).then((choice) => { if (choice === 'Restart now') { void restartServer(); } });
    return;
  }
  vscode.window.setStatusBarMessage(`Seppia: host set to ${host || '(server default)'}`, 3000);
}

async function restartServer(): Promise<void> {
  await stopServer();
  await startServer();
}

// Vision toggle: quick pick used by the control menu and the palette command.
const VISION_CHOICES: [string, string][] = [
  ['on', 'Always load the vision tower (--vision=on)'],
  ['off', 'Never load it (--vision=off)'],
  ['resident', 'Keep it loaded in memory (--vision=resident)'],
  ['dynamic', 'Load on demand, unload when idle (--vision=dynamic)'],
  ['auto', 'Let the server decide (--vision=auto)'],
  ['', 'Server default (omit --vision)'],
];

async function pickVisionChoice(title: string): Promise<void> {
  const current = cfg().get<string>('vision', '').trim();
  const picked = await vscode.window.showQuickPick([
    ...VISION_CHOICES.map(([value, detail]) => ({
      label: value || '(server default)',
      description: value === current ? '$(check) current' : detail,
      value,
    })),
    {
      label: current && !VISION_CHOICES.some(([v]) => v === current)
        ? `Custom value: ${current}` : 'Custom value… (e.g. a path to mmproj weights)',
      description: 'passed through to --vision as-is',
      value: '__custom__',
    },
  ], { title, placeHolder: 'Vision tower' });
  if (!picked) { return; }
  if (picked.value !== '__custom__') {
    await setVision(picked.value);
    return;
  }
  const input = await vscode.window.showInputBox({
    title: 'Custom vision value',
    prompt: 'Value for --vision (empty = omit the flag, or a path to mmproj weights)',
    value: current,
    ignoreFocusOut: true,
  });
  if (input !== undefined) {
    await setVision(input.trim());
  }
}

// Applies a vision choice ("" = server default, auto, on, off, or a path).
// The Copilot entry sync and the restart prompt come from the settings listener.
async function setVision(mode: string): Promise<void> {
  // An explicit choice wins over any per-instance auto-fallback.
  runtimeVision = '';
  visionAutoTried = false;
  await cfg().update('vision', mode, vscode.ConfigurationTarget.Global);
  if (!serverProcess) {
    vscode.window.setStatusBarMessage(`Seppia: vision set to ${mode || 'server default'}`, 3000);
  }
}

// The KV preset rewrites seppia.quant so both settings tell one story: the
// preset is the friendly face, quant is the escape hatch for a fuller spec.
async function syncQuantFromKvPreset(): Promise<void> {
  const preset = cfg().get<string>('kvQuant', '').trim();
  if (!preset) { return; }
  await cfg().update('quant', `kv=${preset}`, vscode.ConfigurationTarget.Global);
  vscode.window.setStatusBarMessage(`Seppia: KV quantization set to ${preset}`, 3000);
}

// A running server keeps the vision tower it loaded at start-up.
function offerVisionRestart(): void {
  if (!serverProcess) { return; }
  vscode.window.showWarningMessage(
    'Restart the server for the new vision setting to take effect.',
    'Restart now'
  ).then((choice) => { if (choice === 'Restart now') { void restartServer(); } });
}

// ---------------------------------------------------------------------------
// Continue integration (opt-in via seppia.continue)
// ---------------------------------------------------------------------------

// Registers the local server as a chat + autocomplete model in the Continue
// extension's ~/.continue/config.yaml. Off by default; enabling the setting
// (or the menu toggle) writes the entry, and host/port/apiType changes keep it
// in sync, mirroring the Copilot entry above.

// Continue's YAML config lives in the user's home directory.
function continueConfigPath(): string {
  return path.join(process.env.USERPROFILE || process.env.HOME || '.', '.continue', 'config.yaml');
}

function continueEnabled(): boolean {
  return cfg().get<boolean>('continue', false) === true;
}

function continueApiBase(): string {
  return `http://${clientHost()}:${cfg().get<number>('port', 8003)}/v1`;
}

// Marks the Seppia entry so syncs recognise entries this extension owns.
const CONTINUE_MARKER = '# seppia-runner';

// The entry we keep in sync; the model name mirrors the Copilot entry. The
// apiKey is written from secret storage (same protection level as the api.key
// file) so Continue can authenticate against the server's --api-key-file.
async function continueEntryText(apiBase: string): Promise<string> {
  const key = await getApiKey();
  const lines = [
    `  # ${CONTINUE_MARKER}`,
    '  - name: Seppia',
    '    provider: openai',
    `    model: ${SEPPIA_MODEL_ID}`,
    `    apiBase: ${apiBase}`,
    '    title: Qwen4 35B A3B (Seppia)',
  ];
  if (key) {
    lines.push(`    apiKey: "${key}"`);
  }
  lines.push('    roles:', '      - chat', '      - autocomplete');
  return lines.join('\n');
}

// Finds the Seppia entry in config.yaml: first the marker comment line, then
// a fallback on the entry's own fields so entries written by older versions
// still match. Returns the entry's line span [start, end) in 0-based indices,
// including the marker comment when present (so replacement rewrites both).
function findContinueEntry(lines: string[]): { start: number; end: number } | null {
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes(CONTINUE_MARKER)) {
      // The marker comment sits directly above the entry it describes.
      if (lines[i + 1] && /^ {2}-\s/.test(lines[i + 1])) { start = i; }
      break;
    }
  }
  if (start < 0) {
    for (let i = 0; i < lines.length; i++) {
      if (!/^ {2}-\s/.test(lines[i])) { continue; }
      let end = i + 1;
      while (end < lines.length && !/^ {2}-\s/.test(lines[end])) { end++; }
      const body = lines.slice(i, end).join('\n');
      if (body.includes('provider: openai') && body.includes(`model: ${SEPPIA_MODEL_ID}`)) {
        start = i;
        break;
      }
    }
  }
  if (start < 0) { return null; }
  // Advance to the entry's own list line (start may be the marker comment),
  // then past the entry's block up to the next top-level list item.
  let end = start;
  while (end < lines.length && !/^ {2}-\s/.test(lines[end])) { end++; }
  end++;
  while (end < lines.length && !/^ {2}-\s/.test(lines[end])) { end++; }
  return { start, end };
}

// Ensures the Seppia entry exists and matches the current host/port/api type.
// Never touches other models; when the entry is absent it is appended under
// the top-level `models:` list (creating that key when the file is a stub).
async function ensureContinueEntry(): Promise<void> {
  const file = continueConfigPath();
  try {
    let raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    let lines = raw.split('\n');
    const entry = findContinueEntry(lines);
    const text = await continueEntryText(continueApiBase());
    if (entry) {
      if (lines.slice(entry.start, entry.end).join('\n') === text) { return; }
      lines.splice(entry.start, entry.end - entry.start, ...text.split('\n'));
    } else {
      let models = lines.findIndex((l) => /^models\s*:/.test(l));
      if (models < 0) {
        // No models key yet: append one at the end of the document.
        while (lines.length && !lines[lines.length - 1].trim()) { lines.pop(); }
        lines.push('models:');
        models = lines.length - 1;
      }
      let insert = models + 1;
      while (insert < lines.length && (!lines[insert].trim() || /^[ #-]/.test(lines[insert]))) { insert++; }
      lines.splice(insert, 0, ...text.split('\n'));
    }
    fs.writeFileSync(file, lines.join('\n'), 'utf8');
    output.appendLine(`[seppia] ${entry ? 'updated' : 'added'} Seppia entry in Continue config (${continueApiBase()})`);
  } catch (err) {
    output.appendLine(`[seppia] failed to update Continue config: ${err}`);
  }
}

// Menu toggle: flips seppia.continue and writes/removes the entry.
async function toggleContinueIntegration(): Promise<void> {
  const next = !continueEnabled();
  await cfg().update('continue', next, vscode.ConfigurationTarget.Global);
  if (next) {
    await ensureContinueEntry();
    vscode.window.setStatusBarMessage('Seppia: registered in Continue (chat + autocomplete)', 4000);
  } else {
    const file = continueConfigPath();
    if (fs.existsSync(file)) {
      try {
        const lines = fs.readFileSync(file, 'utf8').split('\n');
        const entry = findContinueEntry(lines);
        if (entry) {
          const cutStart = entry.start;
          lines.splice(cutStart, entry.end - cutStart);
          // Drop one blank line the removal left directly above the cut.
          if (cutStart > 0 && cutStart <= lines.length && !lines[cutStart - 1].trim()) {
            lines.splice(cutStart - 1, 1);
          }
          fs.writeFileSync(file, lines.join('\n'), 'utf8');
        }
      } catch (err) {
        output.appendLine(`[seppia] failed to remove Continue entry: ${err}`);
      }
    }
    vscode.window.setStatusBarMessage('Seppia: removed from Continue', 4000);
  }
}

// ---------------------------------------------------------------------------
// Context size: setting + Copilot chat model sync
// ---------------------------------------------------------------------------

async function setContextSize(tokens: number) {
  runtimeCtx = 0; // explicit change wins over any per-instance fallback
  await cfg().update('contextSize', tokens, vscode.ConfigurationTarget.Global);
  // Keep the slider setting aligned (0 = auto maps to slider 0; presets map 1:1).
  const idx = CTX_PRESETS.indexOf(tokens);
  await cfg().update('contextSizeSlider', idx >= 0 ? idx : 0, vscode.ConfigurationTarget.Global);
  vscode.window.setStatusBarMessage(`Seppia: context size maximum set to ${fmtCtx(tokens)}`, 3000);
  await syncCopilotContext(tokens);
}

// Maps the slider setting (0..10) to a token count and applies it.
const SLIDER_VALUES = [...CTX_PRESETS, 2097152, 4194304]; // 4K..1M presets + 2M, 4M
async function syncSliderToContext() {
  const pos = cfg().get<number>('contextSizeSlider', 8);
  const tokens = SLIDER_VALUES[Math.max(0, Math.min(SLIDER_VALUES.length - 1, pos))];
  const current = cfg().get<number>('contextSize', 1048576);
  if (tokens !== current) {
    await cfg().update('contextSize', tokens, vscode.ConfigurationTarget.Global);
    await syncCopilotContext(tokens);
  }
}

// ---------------------------------------------------------------------------
// API key management
// ---------------------------------------------------------------------------

// Startup key/entry bootstrap:
//  1. migrate any legacy plaintext seppia.apiKey setting into secret storage
//  2. first install (no Seppia entry in chatLanguageModels.json): ask where
//     the key file should live and whether to generate or enter a key
//  3. create/repair the chatLanguageModels.json entry and key file
async function initApiKeyAndCopilotEntry(): Promise<void> {
  await migrateLegacyApiKeySetting();

  const entryExists = await seppiaEntryExists();
  if (!entryExists) {
    await promptApiKeySetup();
  }

  ensureCopilotEntry();
  ensureCopilotApiKeyPlaceholder();
  await syncApiKey();
  if (continueEnabled()) {
    await ensureContinueEntry();
  }
}

// Keys must not live in plaintext settings. Move a legacy seppia.apiKey
// value into secret storage, then remove it from settings.
async function migrateLegacyApiKeySetting(): Promise<void> {
  const legacy = cfg().get<string>('apiKey', '');
  if (!legacy.trim()) { return; }
  try {
    if (!(await context.secrets.get(SEPPIA_SECRET_KEY))) {
      await context.secrets.store(SEPPIA_SECRET_KEY, legacy.trim());
    }
    await cfg().update('apiKey', undefined, vscode.ConfigurationTarget.Global);
    output.appendLine('[seppia] moved legacy seppia.apiKey setting into secret storage');
  } catch (err) {
    output.appendLine(`[seppia] failed to migrate legacy apiKey setting: ${err}`);
  }
}

function seppiaEntryExists(): Promise<boolean> {
  return new Promise((resolve) => {
    fs.readFile(chatLanguageModelsPath(), 'utf8', (err, data) => {
      if (err) { resolve(false); return; }
      try {
        const parsed = JSON.parse(data);
        resolve(Array.isArray(parsed) && parsed.some((e: any) => e && e.name === 'Seppia'));
      } catch {
        resolve(false);
      }
    });
  });
}

// Generates a key in the same format as the seppia tooling: sk-<guid>.
function generateApiKey(): string {
  return 'sk-' + crypto.randomUUID().replace(/-/g, '');
}

// First-install wizard: ask for the key file location, then generate a key
// automatically or let the user enter one.
async function promptApiKeySetup(): Promise<void> {
  const choice = await vscode.window.showInformationMessage(
    "Seppia Runner: first-time setup — configure the server's API key.",
    'Generate automatically', 'Enter my own key', 'Skip'
  );
  if (!choice || choice === 'Skip') { return; }

  const homeDir = process.env.USERPROFILE || process.env.HOME || '';
  const defaultPath = path.join(homeDir, 'AI', 'Seppia', 'api.key');
  const location = await vscode.window.showInputBox({
    title: 'API Key File Location',
    prompt: 'Where should the api.key file be stored?',
    value: cfg().get<string>('apiKeyPath', '').trim() || defaultPath,
    ignoreFocusOut: true,
  });
  if (location === undefined) { return; }
  if (location.trim()) {
    await cfg().update('apiKeyPath', location.trim(), vscode.ConfigurationTarget.Global);
  }

  let key: string | undefined;
  if (choice === 'Enter my own key') {
    key = (await vscode.window.showInputBox({
      title: 'Seppia API Key',
      prompt: 'Enter your API key (leave empty to generate one)',
      password: true,
      ignoreFocusOut: true,
    }))?.trim();
  }
  if (!key) { key = generateApiKey(); }
  await context.secrets.store(SEPPIA_SECRET_KEY, key);
  await syncApiKey();
  await vscode.env.clipboard.writeText(key);
  vscode.window.showInformationMessage(
    'Seppia: API key created, key file written, and the key copied to the clipboard. ' +
    'Paste it the first time VS Code asks for the Seppia model key — it is then remembered.'
  );
  output.appendLine('[seppia] first-run API key setup completed');
}

async function setApiKeyDialog(): Promise<void> {
  const input = await vscode.window.showInputBox({
    title: 'Set Seppia API Key',
    prompt: 'Enter a custom API key, or leave empty to generate one automatically',
    password: true,
    ignoreFocusOut: true,
  });
  if (input === undefined) { return; }
  // Trim whitespace and strip surrounding quotes so pasted keys "quoted" by
  // mistake still work.
  const key = input.trim().replace(/^["']|["']$/g, '') || generateApiKey();
  await context.secrets.store(SEPPIA_SECRET_KEY, key);
  await syncApiKey();
  await ensureCopilotApiKeyPlaceholder();
  vscode.window.showInformationMessage(
    'Seppia: API key set and saved to the key file. When VS Code prompts for the Seppia model key, paste this same key (or use "Seppia: Copy API Key").'
  );
  output.appendLine('[seppia] API key set by user');
}

async function regenerateApiKeyImpl(): Promise<void> {
  const confirm = await vscode.window.showWarningMessage(
    'Regenerate API key? This will replace the current key.',
    'Regenerate', 'Cancel'
  );
  if (confirm !== 'Regenerate') { return; }
  const key = generateApiKey();
  await context.secrets.store(SEPPIA_SECRET_KEY, key);
  await syncApiKey();
  await ensureCopilotApiKeyPlaceholder();
  await vscode.env.clipboard.writeText(key);
  vscode.window.showInformationMessage(
    'Seppia: new API key generated, written to the key file, and copied to the clipboard. Paste it into the VS Code prompt when asked for the Seppia model key.'
  );
  output.appendLine('[seppia] API key regenerated');
}

async function copyApiKeyToClipboard(): Promise<void> {
  const key = await getApiKey();
  if (!key) {
    vscode.window.showErrorMessage('Seppia: no API key available');
    return;
  }
  await vscode.env.clipboard.writeText(key);
  vscode.window.setStatusBarMessage('Seppia: API key copied to clipboard', 3000);
}

// Lets the user pick where the api.key file lives (stored in seppia.apiKeyPath,
// default empty = next to the model). Writable the key to the new location
// immediately so a restart always picks the right one.
async function setApiKeyPathDialog(): Promise<void> {
  const current = cfg().get<string>('apiKeyPath', '').trim();
  const saved = await vscode.window.showInputBox({
    title: 'API Key File Location',
    prompt: 'Path to the api.key file (empty = next to the model file)',
    value: current || (getApiKeyFilePath() || ''),
    valueSelection: current ? undefined : [0, 0],
    ignoreFocusOut: true,
    validateInput: (v) => v.trim().length > 0 && /[\r\n]/.test(v) ? 'Path cannot contain line breaks' : null,
  });
  if (saved === undefined) { return; }
  await cfg().update('apiKeyPath', saved.trim(), vscode.ConfigurationTarget.Global);
  await syncApiKey();
  const loc = getApiKeyFilePath();
  vscode.window.setStatusBarMessage(`Seppia: API key file set to ${loc}`, 5000);
  output.appendLine(`[seppia] api key file location set to ${loc}`);
}

// Keeps the Seppia entry in chatLanguageModels.json in sync with the context
// size so Copilot's model picker advertises the same limits as --ctx.
// maxOutputTokens stays fixed; maxInputTokens = ctx - maxOutputTokens.
const MAX_OUTPUT_TOKENS = 16384;

const SEPPIA_MODEL_ID = 'qwen4-35b-a3b';
const SEPPIA_SECRET_KEY = 'seppia.apiKey';

// The key file the server reads via --api-key-file. The configured
// seppia.apiKeyPath wins; otherwise the key lives next to the model file.
// Relative paths resolve against the workspace folder, falling back to the
// user's home directory (so "~/..." and plain relative names stay sane).
function getApiKeyFilePath(): string | undefined {
  const configured = cfg().get<string>('apiKeyPath', '').trim();
  if (configured) {
    const expanded = configured.replace(/^~(?=[\\/]|$)/, process.env.USERPROFILE || process.env.HOME || '~');
    return path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd(), expanded);
  }
  const modelPath = cfg().get<string>('modelPath', '').trim();
  if (!modelPath) { return undefined; }
  return path.join(path.dirname(modelPath), 'api.key');
}

// Returns the current API key from VS Code secret storage, generating a new
// one if none exists yet. Keys never live in plaintext settings.
async function getApiKey(): Promise<string | undefined> {
  const stored = await context.secrets.get(SEPPIA_SECRET_KEY);
  if (stored) { return stored; }
  const generated = generateApiKey();
  await context.secrets.store(SEPPIA_SECRET_KEY, generated);
  return generated;
}

// Writes the API key to the key file the server reads. chatLanguageModels.json
// never contains the raw key; it uses a ${input:...} placeholder and VS Code
// keeps the secret hidden in its own secret storage.
async function syncApiKey(): Promise<void> {
  const key = await getApiKey();
  if (!key) { return; }
  const keyFile = getApiKeyFilePath();
  if (keyFile) {
    try {
      const dir = path.dirname(keyFile);
      if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
      // Write without a trailing newline/quotes: seppia compares the file
      // contents to the key literally.
      fs.writeFileSync(keyFile, key, 'utf8');
      output.appendLine(`[seppia] api.key written to ${keyFile}`);
    } catch (err) {
      output.appendLine(`[seppia] failed to write api.key: ${err}`);
    }
  }
  if (continueEnabled()) {
    await ensureContinueEntry();
  }
}

// Ensures the Seppia entry in chatLanguageModels.json uses the hidden
// ${input:seppiaApiKey} placeholder instead of a raw key. VS Code moves any
// literal value into its secret storage and rewrites it as
// ${input:chat.lm.secret.<hash>}; normalizing back to a stable, readable id
// keeps the file tidy. The actual secret is still entered/prompted by VS
// Code itself (extensions cannot write to it), so this only fixes the file.
async function ensureCopilotApiKeyPlaceholder(): Promise<void> {
  const file = chatLanguageModelsPath();
  if (!fs.existsSync(file)) { return; }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) { return; }
    let changed = false;
    for (const entry of parsed) {
      if (entry && entry.name === 'Seppia' && typeof entry.apiKey === 'string' && !entry.apiKey.startsWith('${input:')) {
        entry.apiKey = '${input:seppiaApiKey}';
        changed = true;
      }
    }
    if (changed) {
      fs.writeFileSync(file, JSON.stringify(parsed, null, '\t'), 'utf8');
      output.appendLine('[seppia] normalized apiKey in chatLanguageModels.json to ${input:seppiaApiKey}');
    }
  } catch (err) {
    output.appendLine(`[seppia] failed to normalize chatLanguageModels.json apiKey: ${err}`);
  }
}

// Creates the Seppia entry in chatLanguageModels.json if it does not exist
// yet. Never touches an existing entry (the user may have customized it).
// The Seppia entry uses an ${input:seppiaApiKey} placeholder for apiKey so the
// raw key never lives in this file; VS Code prompts for it once and keeps the
// value hidden in its own secret storage.
async function ensureCopilotEntry() {
  const file = chatLanguageModelsPath();
  const port = cfg().get<number>('port', 8003);
  const ctx = cfg().get<number>('contextSize', 1048576);
  const inputTokens = Math.max(0, ctx - MAX_OUTPUT_TOKENS);
  const url = `http://${clientHost()}:${port}${apiPath()}`;
  try {
    let parsed: unknown = [];
    if (fs.existsSync(file)) {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(parsed)) { return; }
    } else {
      const dir = path.dirname(file);
      if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true }); }
      (parsed as any[]).push({
        name: 'Seppia',
        vendor: 'customendpoint',
        apiKey: '${input:seppiaApiKey}',
        apiType: apiType(),
        models: [
          {
            id: SEPPIA_MODEL_ID,
            name: 'Qwen4 35B A3B (Seppia)',
            url,
            toolCalling: true,
            vision: visionEnabled(),
            thinking: true,
            supportsReasoningEffort: ['low', 'medium', 'high'],
            reasoningEffortFormat: apiType(),
            maxInputTokens: inputTokens,
            maxOutputTokens: MAX_OUTPUT_TOKENS,
          },
        ],
      });
      fs.writeFileSync(file, JSON.stringify(parsed, null, '\t'), 'utf8');
      output.appendLine('[seppia] added Seppia entry to chatLanguageModels.json');
    }
    // Keep the entry's url, context size, and capability flags truthful.
    // Manual customization is preserved because only these specific fields
    // change; supportsReasoningEffort stays user-owned.
    let changed = false;
    for (const entry of (parsed as any[])) {
      if (!entry || entry.name !== 'Seppia' || !Array.isArray(entry.models)) { continue; }
      for (const model of entry.models) {
        if (!model || typeof model !== 'object' || model.id !== SEPPIA_MODEL_ID) { continue; }
        if (model.url !== url && cfg().get<boolean>('syncCopilotUrl', true)) {
          output.appendLine(`[seppia] updating Copilot endpoint url -> ${url}`);
          model.url = url;
          changed = true;
        }
        if (model.maxInputTokens !== inputTokens) {
          model.maxInputTokens = inputTokens;
          changed = true;
        }
        // Qwen4-35B-A3B is a vision model with tool calling and thinking.
        // Older entries may have been created without (or with wrong) flags,
        // which made Copilot ignore e.g. image attachments. The vision flag
        // follows seppia.vision so Copilot never sends images to a server
        // running with --vision=off.
        const fixups: [string, boolean, string][] = [
          ['toolCalling', true, 'tool calling'],
          ['vision', visionEnabled(), 'vision'],
          ['thinking', true, 'thinking'],
        ];
        for (const [key, value, label] of fixups) {
          if (model[key] !== value) {
            output.appendLine(`[seppia] ${value ? 'enabling' : 'disabling'} ${label} in chatLanguageModels.json entry`);
            model[key] = value;
            changed = true;
          }
        }
        if (model.reasoningEffortFormat !== apiType()) {
          model.reasoningEffortFormat = apiType();
          changed = true;
        }
        // The API type lives on the entry, not the model, so a switch of wire
        // format has to move it too.
        if (entry.apiType !== apiType()) {
          output.appendLine(`[seppia] apiType ${entry.apiType ?? '(none)'} -> ${apiType()}`);
          entry.apiType = apiType();
          changed = true;
        }
      }
    }
    if (changed) {
      fs.writeFileSync(file, JSON.stringify(parsed, null, '\t'), 'utf8');
    }
  } catch (err) {
    output.appendLine(`[seppia] failed to add Seppia entry to chatLanguageModels.json: ${err}`);
  }
}

async function syncCopilotContext(tokens: number) {
  const file = chatLanguageModelsPath();
  if (!fs.existsSync(file)) { return; }
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) { return; }
    const inputTokens = Math.max(0, tokens - MAX_OUTPUT_TOKENS);
    let changed = false;
    for (const entry of parsed) {
      if (entry && entry.name === 'Seppia' && Array.isArray(entry.models)) {
        for (const model of entry.models) {
          if (model && typeof model === 'object') {
            if (model.maxInputTokens !== inputTokens) {
              model.maxInputTokens = inputTokens;
              changed = true;
            }
            if (model.maxOutputTokens !== MAX_OUTPUT_TOKENS) {
              model.maxOutputTokens = MAX_OUTPUT_TOKENS;
              changed = true;
            }
          }
        }
      }
    }
    if (changed) {
      fs.writeFileSync(file, JSON.stringify(parsed, null, '\t'), 'utf8');
      output.appendLine(`[seppia] synced chatLanguageModels.json maxInputTokens=${inputTokens} maxOutputTokens=${MAX_OUTPUT_TOKENS} (ctx=${tokens})`);
    }
  } catch (err) {
    output.appendLine(`[seppia] failed to sync chatLanguageModels.json: ${err}`);
  }
}

function fmtCtx(n: number): string {
  if (n === 0) { return 'auto'; }
  if (n >= 1048576) { return (n / 1048576) + 'M'; }
  if (n >= 1024) { return (n / 1024) + 'K'; }
  return String(n);
}

function fmtTok(n: number): string {
  if (n == null || Number.isNaN(n)) { return '—'; }
  if (n >= 1048576 && !(n % 1048576)) { return (n / 1048576) + 'M'; }
  if (n >= 1e6) { return (n / 1e6).toFixed(2) + 'M'; }
  if (n >= 8192 && !(n % 1024)) { return (n / 1024) + 'k'; }
  if (n >= 10000) { return Math.round(n / 1000) + 'k'; }
  return Number(n).toLocaleString('en-US');
}

// Renders a progress bar like the seppia web UI's .hw-track/.hw-fill elements.
// MarkdownString supports inline HTML, so we emit styled spans.
function bar(used: number, total: number, width = 10): string {
  if (!total || total <= 0) { return ''; }
  const ratio = Math.max(0, Math.min(1, used / total));
  const filled = Math.round(ratio * width);
  const pct = Math.round(ratio * 100);
  const fill = '█'.repeat(filled);
  const track = '░'.repeat(width - filled);
  const color = pct >= 90 ? '#e5534b' : pct >= 70 ? '#daaa3f' : '#57ab5a';
  return `<code><span style="color:${color}">${fill}</span><span style="opacity:.35">${track}</span></code> ${pct}%`;
}

function listModels(): { label: string; path: string }[] {
  const roots = cfg().get<string[]>('modelFolders', []);
  const models: { label: string; path: string }[] = [];
  const seen = new Set<string>();

  // One folder per model, scanned in every configured root folder.
  // A folder is a model if it contains a .gguf file or a model.safetensors.
  for (const root of roots) {
    if (!fs.existsSync(root)) { continue; }
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) { continue; }
      const dir = path.join(root, e.name);
      if (seen.has(dir)) { continue; }
      let hasGguf = false;
      let hasSafetensors = false;
      let ggufLabel = '';
      let sub: fs.Dirent[];
      try { sub = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const s of sub) {
        if (s.isFile() && /\.gguf$/i.test(s.name) && !/-0000[2-9]-of-/.test(s.name)) {
          hasGguf = true;
          ggufLabel = s.name;
        }
        if (s.isFile() && /^model\.safetensors$/i.test(s.name)) {
          hasSafetensors = true;
        }
      }
      if (hasGguf) {
        seen.add(dir);
        models.push({ label: e.name, path: path.join(dir, ggufLabel) });
      } else if (hasSafetensors && !/dflash/i.test(e.name)) {
        // Drafters (e.g. Qwen4-35B-A3B-Dflash2) are weights for --drafter-path,
        // not servable models — keep them out of the model list (seppi parity).
        seen.add(dir);
        models.push({ label: e.name, path: dir });
      }
    }
  }
  return models;
}

// First-run setup: if no model folders are configured, ask the user where
// their models live. Supports adding multiple folders over time. When
// `force` is true, the prompt is shown regardless (used by the menu item).
async function promptModelFolders(force = false) {
  const configured = cfg().get<string[]>('modelFolders', []);
  if (!force && configured.length > 0) { return; }

  const pick = force ? 'Choose Folder…' : await vscode.window.showInformationMessage(
    'Seppia: where are your models stored? You can add more folders later from the control menu.',
    'Choose Folder…',
    'Skip'
  );
  if (pick !== 'Choose Folder…') { return; }

  const folders = [...configured];
  for (;;) {
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: true,
      openLabel: 'Select model folder(s)',
      title: folders.length === 0
        ? 'Select the folder that contains your model folders'
        : 'Add another model folder',
    });
    if (!picked || picked.length === 0) { break; }
    for (const uri of picked) {
      const p = uri.fsPath;
      if (!folders.includes(p)) { folders.push(p); }
    }
    const more = await vscode.window.showInformationMessage(
      `Added: ${folders.join(', ')}`,
      'Add Another…',
      'Done'
    );
    if (more !== 'Add Another…') { break; }
  }

  if (folders.length > 0) {
    await cfg().update('modelFolders', folders, vscode.ConfigurationTarget.Global);
    vscode.window.setStatusBarMessage(`Seppia: model folders set (${folders.length})`, 3000);
  }
}

// True when a folder directly holds drafter weights (model or consolidated).
function hasDrafterWeights(dir: string): boolean {
  for (const f of ['model.safetensors', 'consolidated.safetensors']) {
    try { if (fs.existsSync(path.join(dir, f))) { return true; } } catch { /* ignore */ }
  }
  return false;
}

// Finds the DFlash2 drafter weights folder for a model directory, if present.
// An explicit seppia.drafterPath wins. Otherwise try seppia's own conventions
// (<MODEL>/dflash2 and <MODEL>-DFlash2 next to it), then any folder whose name
// mentions dflash and that holds weights — closest first: the model dir's own
// subfolders (up to 2 deep), then ancestors (up to 3 levels), so a drafter
// nested inside the model folder or kept beside a nested root (e.g.
// Models\Qwen4-35B-A3B-Dflash2 for a model in Models\X\Y\) is found even when
// its name doesn't exactly match the model folder. As a last resort a single
// weight-bearing subfolder (no .gguf) counts as the drafter, whatever it's named.
function findDrafterPath(modelPath: string): string | undefined {
  const explicit = cfg().get<string>('drafterPath', '').trim();
  if (explicit) {
    const p = path.resolve(explicit.replace(/^~(?=[\\/]|$)/, process.env.USERPROFILE || process.env.HOME || '~'));
    try {
      if (hasDrafterWeights(p)) { return p; }
    } catch { /* ignore */ }
  }
  const dir = fs.statSync(modelPath).isDirectory() ? modelPath : path.dirname(modelPath);
  for (const c of [path.join(dir, 'dflash2'), `${dir}-DFlash2`, `${dir}-dflash2`]) {
    if (hasDrafterWeights(c)) { return c; }
  }
  let level: string[] = [dir];
  for (let depth = 0; depth < 2; depth++) {
    const next: string[] = [];
    for (const cur of level) {
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.')) { continue; }
        const full = path.join(cur, e.name);
        if (/dflash/i.test(e.name) && hasDrafterWeights(full)) { return full; }
        next.push(full);
      }
    }
    level = next;
    if (level.length === 0) { break; }
  }
  let cur = path.dirname(dir);
  for (let up = 0; up <= 3; up++) {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { break; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || !/dflash/i.test(e.name)) { continue; }
      const cand = path.join(cur, e.name);
      if (hasDrafterWeights(cand)) { return cand; }
    }
    const parent = path.dirname(cur);
    if (parent === cur) { break; }
    cur = parent;
  }
  try {
    const subs = fs.readdirSync(dir, { withFileTypes: true })
      .filter((s) => s.isDirectory() && !s.name.startsWith('.'))
      .map((s) => path.join(dir, s.name))
      .filter((s) => hasDrafterWeights(s) && !fs.readdirSync(s).some((f) => /\.gguf$/i.test(f)));
    if (subs.length === 1) { return subs[0]; }
  } catch { /* unreadable */ }
  return undefined;
}

// Adapters for --lora: single-file weights (*.gguf / *.safetensors) plus
// directories that contain an adapter_config.json (HF-style LoRA folders).
function listLoraAdapters(dir: string): string[] {
  const out: string[] = [];
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.')) { continue; }
    const full = path.join(dir, e.name);
    if (e.isFile() && /\.(gguf|safetensors)$/i.test(e.name)) { out.push(full); continue; }
    try {
      if (e.isDirectory() && fs.existsSync(path.join(full, 'adapter_config.json'))) { out.push(full); }
    } catch { /* ignored */ }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Server lifecycle
// ---------------------------------------------------------------------------

async function buildArgs(): Promise<string[] | undefined> {
  const c = cfg();

  // Multi-model preset mode (seppia >= 0.8.3): the INI carries the engine
  // flags; the command line only gets server-wide ones.
  const presetRaw = String(c.get('modelsPreset', '') || '').trim();
  const presetPath = presetRaw ? path.resolve(presetRaw.replace(/^~(?=[\\/]|$)/, os.homedir())) : '';
  if (presetPath) {
    if (!fs.existsSync(presetPath) || !(await serverAtLeast('0.8.3'))) {
      output.appendLine('[seppia] models preset inactive (file missing or seppia < 0.8.3) — single-model mode');
    } else {
      // Settings are the source of truth: refresh [*] from them on every
      // launch so menu edits and per-run vision fallbacks reach the server.
      syncPresetIni(presetPath);
      const args: string[] = ['serve', '--models-preset', presetPath];
      const bindAddr = bindAddress(c.get<string>('host', ''));
      if (bindAddr) { args.push('--host', bindAddr); }
      const mlm = c.get<number>('maxLoadedModels', 0) || 0;
      if (mlm > 1) { args.push('--max-loaded-models', String(mlm)); }
      const qts = c.get<number>('queueTimeoutS', 600) || 0;
      if (qts > 0) { args.push('--queue-timeout-s', String(qts)); }
      const port = c.get<number>('port', 8003);
      args.push('--port', String(port));
      if (c.get<boolean>('useApiKeyFile', true)) {
        await syncApiKey();
        const keyFile = getApiKeyFilePath();
        if (keyFile && fs.existsSync(keyFile)) { args.push('--api-key-file', keyFile); }
      }
      const extra = c.get<string>('extraArgs', '').trim();
      if (extra) { args.push(...extra.split(/\s+/).filter(Boolean)); }
      return args;
    }
  }

  let modelPath = c.get<string>('modelPath', '').trim();

  // If no model is selected, pick the first one found in the configured
  // folders so a fresh install works without manual configuration.
  if (!modelPath) {
    const models = listModels();
    if (models.length === 0) {
      vscode.window.showErrorMessage(
        'Seppia: no models found. Add folders containing your models via the control menu or "seppia.modelFolders".'
      );
      return undefined;
    }
    modelPath = models[0].path;
    await c.update('modelPath', modelPath, vscode.ConfigurationTarget.Global);
    output.appendLine(`[seppia] auto-selected model: ${modelPath}`);
  }

  let resolvedModel = path.resolve(modelPath);
  if (!fs.existsSync(resolvedModel)) {
    // The stored path is stale (model moved/renamed). Re-scan the folders.
    const models = listModels();
    const match = models.find((m) => path.resolve(m.path) === resolvedModel);
    if (match) {
      resolvedModel = path.resolve(match.path);
    } else if (models.length > 0) {
      output.appendLine(`[seppia] stored model path is stale (${resolvedModel}); falling back to ${models[0].path}`);
      await c.update('modelPath', models[0].path, vscode.ConfigurationTarget.Global);
      return buildArgs();
    } else {
      vscode.window.showErrorMessage(
        `Seppia: model file not found: ${resolvedModel}. No models found in the configured folders.`
      );
      return undefined;
    }
  }

  const args: string[] = ['serve', resolvedModel];
  const profile = String(c.get('profile', '') || '').trim();
  if (profile) { args.push('--profile', profile); }

const bindAddr = bindAddress(c.get<string>('host', ''));
  if (bindAddr) {
  args.push('--host', bindAddr);
  }

  const drafter = c.get<string>('drafter', 'mtp');
  if (drafter && drafter !== 'none') {
    args.push('--drafter', drafter);
    // DFlash2 needs explicit drafter weights; point at the folder if found.
    if (drafter === 'dflash2') {
      const drafterPath = findDrafterPath(resolvedModel);
      if (drafterPath) {
        args.push('--drafter-path', drafterPath);
      } else {
        output.appendLine('[seppia] warning: dflash2 selected but no drafter weights folder found');
      }
    }
  }

  const quant = effectiveQuant();
  if (quant) {
    args.push('--quant', quant);
  }

  args.push('--ctx', ctxArg());

  // A single image must fit in one prefill chunk; the server default (2048) is
  // below the --image-max-tokens gate (4096), so larger images die in
  // plan::validate ("single prompt image exceeds prefill_chunk_tokens").
  // 0 omits the flag (server default).
  const prefillChunk = c.get<number>('prefillChunk', 4096);
  if (prefillChunk > 0) { args.push('--prefill-chunk', String(prefillChunk)); }

  // Seppia only accepts the value glued on: `--vision=off`, not `--vision off`.
  // runtimeVision wins after a shortfall auto-fallback (this run only).
  const vision = (runtimeVision || c.get<string>('vision', '')).trim();
  if (vision) {
    args.push(`--vision=${vision}`);
  }
  const visW = detectVisionWeights();
  if (visW && vision !== 'off') { args.push(`--vision-path=${visW}`); }

  // Thinking controls: 0 reserveTokens = off; '' loopGuard = omit the flag.
  const reserve = c.get<number>('thinkingReserve', 0);
  if (reserve > 0) {
    args.push(`--thinking-answer-reserve=${reserve}`);
  }
  const guard = c.get<string>('thinkingLoopGuard', '').trim();
  if (guard) {
    args.push(`--thinking-loop-guard=${guard}`);
  }

  const embedRaw = c.get('embedHost', true);
  const embedMode = embedRaw === true ? 'on' : embedRaw === false ? 'off' : String(embedRaw || 'on');
  if (embedMode === 'on') {
    args.push('--embed-host');
  } else if (embedMode === 'off') {
    args.push('--no-embed-host');
  }

  const vram = c.get<string>('vramBudget', '').trim() || calcVramBudget();
  if (vram) {
    args.push('--vram-budget', vram);
  }

  const kvHost = c.get<string>('kvHostBudget', '').trim();
  if (kvHost) {
    args.push('--kv-host-budget', kvHost);
  }

  const kvDisk = c.get<string>('kvDisk', 'auto').trim();
  if (kvDisk) {
    args.push('--kv-disk', kvDisk);
  }

  if (c.get<boolean>('kvGrow', true) === false) {
    args.push('--no-kv-grow');
  }

  // v0.8.3 engine tuning — gated: older servers reject unknown flags.
  if (await serverAtLeast('0.8.3')) {
    const spill = String(c.get('spillMode', '') || '').trim();
    if (spill) { args.push('--spill-mode', spill); }
    const draftTokens = c.get<number>('draftTokens', 0) || 0;
    if (draftTokens > 0) { args.push('--draft-tokens', String(draftTokens)); }
    const minConf = String(c.get('minConfidence', '') || '').trim();
    if (minConf) { args.push(`--min-confidence=${minConf}`); }
    const moeHost = String(c.get('moeHostBudget', '') || '').trim();
    if (moeHost) { args.push('--moe-host-budget', moeHost); }
    const pleCache = String(c.get('pleCache', '') || '').trim();
    if (pleCache) { args.push('--ple-cache', pleCache); }
  }
  const pleIo = String(c.get('pleIo', '') || '').trim();
  if (pleIo) { args.push('--ple-io', pleIo); }

  // LoRA adapters: explicit paths plus anything found in the LoRA folder.
  const loraSeen = new Set<string>();
  for (const p of c.get<string[]>('loraPaths', []) || []) {
    const t = p.trim();
    if (t && !loraSeen.has(t)) {
      loraSeen.add(t);
      args.push('--lora', t);
    }
  }
  const loraDir = c.get<string>('loraDir', '').trim();
  if (loraDir) {
    for (const adapter of listLoraAdapters(loraDir)) {
      if (!loraSeen.has(adapter)) {
        loraSeen.add(adapter);
        args.push('--lora', adapter);
      }
    }
  }

  const port = c.get<number>('port', 8003);
  args.push('--port', String(port));

  if (c.get<boolean>('useApiKeyFile', true)) {
    await syncApiKey();
    const keyFile = getApiKeyFilePath();
    if (keyFile && fs.existsSync(keyFile)) {
      args.push('--api-key-file', keyFile);
    }
  }

  const extra = c.get<string>('extraArgs', '').trim();
  if (extra) {
    args.push(...extra.split(/\s+/).filter(Boolean));
  }

  return args;
}

// ---- Warmup & Bench --------------------------------------------------------

/** Model resolution shared by warmup and benchmarks (buildArgs keeps its own). */
function resolveWarmupModel(): string | undefined {
  const c = cfg();
  let modelPath = c.get<string>('modelPath', '').trim();
  if (!modelPath) {
    const models = listModels();
    if (models.length === 0) {
      vscode.window.showErrorMessage(
        'Seppia: no models found. Configure "seppia.modelFolders" and pick a model first.'
      );
      return undefined;
    }
    modelPath = models[0].path;
    void c.update('modelPath', modelPath, vscode.ConfigurationTarget.Global);
    output.appendLine(`[seppia] auto-selected model: ${modelPath}`);
  }
  const resolved = path.resolve(modelPath);
  if (fs.existsSync(resolved)) { return resolved; }
  // Stored path is stale: fall back to the first configured model.
  const models = listModels();
  if (models.length === 0) {
    vscode.window.showErrorMessage(`Seppia: model file not found: ${resolved}`);
    return undefined;
  }
  output.appendLine(`[seppia] stored model path is stale (${resolved}); falling back to ${models[0].path}`);
  void c.update('modelPath', models[0].path, vscode.ConfigurationTarget.Global);
  return path.resolve(models[0].path);
}

/** Engine flags mirroring buildArgs' serve args (engine-relevant subset). */
function engineArgs(resolvedModel: string, gated = false): string[] {
  const c = cfg();
  const args: string[] = [resolvedModel];
  const profile = String(c.get('profile', '') || '').trim();
  if (profile) { args.push('--profile', profile); }
  const drafter = c.get<string>('drafter', 'mtp');
  if (drafter && drafter !== 'none') {
    args.push('--drafter', drafter);
    if (drafter === 'dflash2') {
      const drafterPath = findDrafterPath(resolvedModel);
      if (drafterPath) {
        args.push('--drafter-path', drafterPath);
      } else {
        output.appendLine('[seppia] warning: dflash2 selected but no drafter weights folder found');
      }
    }
  }
  const quant = effectiveQuant();
  if (quant) { args.push('--quant', quant); }
  args.push('--ctx', ctxArg());
  // Keep in sync with buildArgs: images must fit one prefill chunk.
  const prefillChunk = c.get<number>('prefillChunk', 4096);
  if (prefillChunk > 0) { args.push('--prefill-chunk', String(prefillChunk)); }
  const vision = c.get<string>('vision', '').trim();
  if (vision) { args.push(`--vision=${vision}`); }
  const visW = detectVisionWeights();
  if (visW && vision !== 'off') { args.push(`--vision-path=${visW}`); }
  const embedRaw = c.get('embedHost', true);
  const embedMode = embedRaw === true ? 'on' : embedRaw === false ? 'off' : String(embedRaw || 'on');
  if (embedMode === 'on') { args.push('--embed-host'); }
  else if (embedMode === 'off') { args.push('--no-embed-host'); }
  const vram = c.get<string>('vramBudget', '').trim() || calcVramBudget();
  if (vram) { args.push('--vram-budget', vram); }
  const kvHost = c.get<string>('kvHostBudget', '').trim();
  if (kvHost) { args.push('--kv-host-budget', kvHost); }
  const kvDisk = c.get<string>('kvDisk', 'auto').trim();
  if (kvDisk) { args.push('--kv-disk', kvDisk); }
  if (c.get<boolean>('kvGrow', true) === false) { args.push('--no-kv-grow'); }
  if (gated) {
    const spill = String(c.get('spillMode', '') || '').trim();
    if (spill) { args.push('--spill-mode', spill); }
    const moeHost = String(c.get('moeHostBudget', '') || '').trim();
    if (moeHost) { args.push('--moe-host-budget', moeHost); }
    const draftTokens = c.get<number>('draftTokens', 0) || 0;
    if (draftTokens > 0) { args.push('--draft-tokens', String(draftTokens)); }
    const minConf = String(c.get('minConfidence', '') || '').trim();
    if (minConf) { args.push(`--min-confidence=${minConf}`); }
    const pleCache = String(c.get('pleCache', '') || '').trim();
    if (pleCache) { args.push('--ple-cache', pleCache); }
  }
  const pleIo = String(c.get('pleIo', '') || '').trim();
  if (pleIo) { args.push('--ple-io', pleIo); }
  const loraSeen = new Set<string>();
  for (const p of c.get<string[]>('loraPaths', []) || []) {
    const t = p.trim();
    if (t && !loraSeen.has(t)) { loraSeen.add(t); args.push('--lora', t); }
  }
  const loraDir = c.get<string>('loraDir', '').trim();
  if (loraDir) {
    for (const adapter of listLoraAdapters(loraDir)) {
      if (!loraSeen.has(adapter)) { loraSeen.add(adapter); args.push('--lora', adapter); }
    }
  }
  return args;
}

function hashStr(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function buildWarmupMessages(): string {
  const custom = cfg().get<string>('warmupPrompt', '').trim();
  const text = custom || 'Summarize the main features of the Visual Studio Code editor.';
  // The prefix must exceed the server's --min-park-tokens (default 256), or
  // warmup is rejected and serve would never restore a prefix that small.
  const system = 'You are an expert AI coding assistant integrated into Visual Studio Code. You help software engineers write, understand, debug, refactor, and document code across many programming languages, frameworks, and build systems. When answering, prefer clear, idiomatic, production-ready code; explain non-obvious choices briefly; and respect the conventions of the surrounding codebase, including naming, formatting, error handling, and test style. For questions about code, base your answer on what the code actually does, citing the relevant files and symbols rather than guessing. For edits, produce minimal, targeted changes that preserve existing behavior unless a change is explicitly requested. Never invent APIs, files, configuration values, or command-line flags; if something is unknown, say so and propose how to find out. When a task is ambiguous, state your assumptions and proceed with the most reasonable interpretation instead of stalling. Verify that your changes compile and that existing tests still pass before presenting them, and call out any environment-specific steps such as installing dependencies or setting configuration. Prefer simple solutions over clever ones, and delete dead code rather than leaving it commented out. When unsure about a detail, read the relevant source before answering rather than relying on memory. Format responses in Markdown with fenced code blocks that include a language identifier, and keep prose concise unless the user asks for depth.';
  return JSON.stringify({
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: text },
    ],
    tools: [],
  });
}

async function warmupImpl() {
  const exe = cfg().get<string>('executablePath', 'seppia').trim() || 'seppia';

  const pick = await vscode.window.showQuickPick<{ label: string; value: string; description?: string }>(
    [
      { label: '$(flame) Copilot warmup', value: 'copilot', description: 'custom prompt via --messages' },
      { label: 'OpenCode preset', value: 'opencode', description: 'seppia built-in opencode prefix' },
      { label: 'OpenCode preset (+build)', value: 'opencode-build', description: 'seppia built-in opencode prefix' },
      { label: 'OpenCode preset (+plan)', value: 'opencode-plan', description: 'seppia built-in opencode prefix' },
    ],
    { placeHolder: 'Warm up the Seppia model with…' }
  );
  if (!pick) { return; }

  const resolvedModel = resolveWarmupModel();
  if (!resolvedModel) { return; }
  const gated083 = await serverAtLeast('0.8.3');
  const engine = engineArgs(resolvedModel, gated083);
  const engineHash = hashStr(engine.join(' '));

  if (pick.value === 'copilot') {
    const cacheKey = 'warmup.copilot';
    const promptText = cfg().get<string>('warmupPrompt', '').trim()
      || 'Summarize the main features of the Visual Studio Code editor.';
    const promptHash = `${engineHash}:${hashStr(resolvedModel + '\n' + promptText)}`;
    if (context.globalState.get<string>(cacheKey) === promptHash) {
      vscode.window.showInformationMessage('Seppia: prompt already warmed up for this model — skipping.');
      return;
    }
    // Persist the synthetic payload so the server-side CLI can consume it as-is.
    const tmpDir = path.join(context.globalStorageUri.fsPath, 'warmup');
    fs.mkdirSync(tmpDir, { recursive: true });
    const file = path.join(tmpDir, `messages-${Date.now()}.json`);
    fs.writeFileSync(file, buildWarmupMessages(), 'utf8');

    const args = ['warmup', ...engine, '--messages', file];
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Seppia: warmup (Copilot prompt)…' },
      async () => {
        const code = await runCaptured(exe, args);
        if (code === 0) {
          await context.globalState.update(cacheKey, promptHash);
          vscode.window.showInformationMessage('Seppia: warmup complete.');
        } else {
          vscode.window.showErrorMessage(`Seppia: warmup exited with code ${code}. See Seppia Server output.`);
        }
      }
    );
    return;
  }

  // OpenCode presets need no prompt file; cache per preset so repeats are skipped.
  await context.globalState.update('seppia.lastWarmupPreset', pick.value);
  await warmupPreset(pick.value);
}

// ---------------------------------------------------------------------------
// Auto-warm: re-park the warm prefix when the engine changes or the server
// (re)starts. Silent by design — failures (e.g. tight VRAM) only reach the
// output channel, never a modal error.
// ---------------------------------------------------------------------------

const DEFAULT_WARMUP_PRESET = 'opencode';

function lastWarmupPreset(): string {
  return context.globalState.get<string>('seppia.lastWarmupPreset') || DEFAULT_WARMUP_PRESET;
}

/** Shared preset warmup. Resolves true when the prefix is warm for the
 *  current engine+model (already cached, or freshly parked). */
async function warmupPreset(preset: string, opts: { silent?: boolean } = {}): Promise<boolean> {
  const resolvedModel = resolveWarmupModel();
  if (!resolvedModel) { return false; }
  const gated083 = await serverAtLeast('0.8.3');
  const engine = engineArgs(resolvedModel, gated083);
  const engineHash = hashStr(engine.join(' '));
  const cacheKey = `warmup.${preset}`;
  const wantHash = `${engineHash}:${hashStr(resolvedModel)}`;
  if (context.globalState.get<string>(cacheKey) === wantHash) { return true; }
  const exe = cfg().get<string>('executablePath', 'seppia').trim() || 'seppia';
  const args = ['warmup', ...engine, '--preset', preset];
  const run = async (): Promise<boolean> => {
    const code = await runCaptured(exe, args);
    if (code === 0) {
      await context.globalState.update(cacheKey, wantHash);
      if (!opts.silent) { vscode.window.showInformationMessage(`Seppia: ${preset} warmup complete.`); }
      return true;
    }
    if (!opts.silent) {
      vscode.window.showErrorMessage(`Seppia: warmup (${preset}) exited with code ${code}. See Seppia Server output.`);
    }
    return false;
  };
  if (opts.silent) { return run(); }
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Seppia: warmup (${preset})…` },
    run
  );
}

let autoWarmupRunning = false;
let autoWarmupTimer: ReturnType<typeof setTimeout> | undefined;

async function autoWarmup(reason: string): Promise<void> {
  if (!cfg().get<boolean>('autoWarmup', true)) { return; }
  if (autoWarmupRunning) { return; }
  const c = cfg();
  if (!c.get<string>('modelPath', '').trim() && listModels().length === 0) { return; }
  autoWarmupRunning = true;
  try {
    const preset = lastWarmupPreset();
    output.appendLine(`[seppia] auto-warmup (${reason}): ${preset}`);
    const ok = await warmupPreset(preset, { silent: true });
    if (ok) {
      vscode.window.setStatusBarMessage(`Seppia: warm prefix ready (${preset})`, 4000);
    } else {
      output.appendLine('[seppia] auto-warmup did not complete — see above.');
    }
  } finally {
    autoWarmupRunning = false;
  }
}

function scheduleAutoWarmup(reason: string): void {
  if (autoWarmupTimer) { clearTimeout(autoWarmupTimer); }
  autoWarmupTimer = setTimeout(() => {
    autoWarmupTimer = undefined;
    void autoWarmup(reason);
  }, 3000);
}

function runCaptured(exe: string, args: string[]): Promise<number> {
  return new Promise((resolve) => {
    let proc: cp.ChildProcess;
    try {
      proc = cp.spawn(exe, args, {
        cwd: undefined,
        shell: globalThis.process.platform === 'win32',
        windowsHide: false,
      });
    } catch (err) {
      output.appendLine(`[seppia] spawn error: ${err instanceof Error ? err.message : String(err)}`);
      resolve(1);
      return;
    }
    output.appendLine(`> ${exe} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`);
    proc.stdout?.on('data', (d: Buffer) => output.append(d.toString()));
    proc.stderr?.on('data', (d: Buffer) => output.append(d.toString()));
    proc.on('error', (err: Error) => {
      output.appendLine(`[seppia] ${err.message}`);
      resolve(1);
    });
    proc.on('exit', (code: number | null) => resolve(code ?? 1));
  });
}

async function runBenchImpl() {
  const suites = [
    { label: 'v3 (default)', value: 'v3' },
    { label: 'all', value: 'all' },
    { label: 'smoke', value: 'smoke' },
    { label: 'short', value: 'short' },
    { label: 'code', value: 'code' },
    { label: 'agent', value: 'agent' },
    { label: 'long', value: 'long' },
  ];
  const suite = await vscode.window.showQuickPick(suites, { placeHolder: 'Seppia bench suite' });
  if (!suite) { return; }

  const exe = cfg().get<string>('executablePath', 'seppia').trim() || 'seppia';
  const resolvedModel = resolveWarmupModel();
  if (!resolvedModel) { return; }

  const gated083 = await serverAtLeast('0.8.3');
  const engine = engineArgs(resolvedModel, gated083);
  const args = ['bench', ...engine, '--suite', suite.value];
  if (await probeServer()) {
    const go = await vscode.window.showWarningMessage(
      'Seppia bench loads the model itself — stop the running server first to avoid a VRAM conflict.',
      { modal: true },
      'Run anyway'
    );
    if (go !== 'Run anyway') { return; }
  }
  // Run in a visible terminal so bench progress is seen directly.
  const quote = (a: string) => (/\s/.test(a) ? `"${a}"` : a);
  const cmd = [exe, ...args].map(quote).join(' ');
  const term = vscode.window.createTerminal('Seppia Bench');
  term.show(true);
  term.sendText(cmd, true);
}

// Safety net: seppia refused to start because the KV cache does not fit. With
// the auto:CAP emission this should no longer happen (the server fits the
// context to free VRAM itself) — this catches fixed-ctx setups (SEPPIA_CTX,
// older servers). Parse the numbers from the error line, offer the largest
// context that fits, and restart on the user's say-so.
async function offerVramFallback(proc: cp.ChildProcess, m: RegExpMatchArray): Promise<void> {
  const wantTokens = parseInt(m[1], 10);
  const wantMiB = parseFloat(m[2]);
  const haveMiB = parseFloat(m[3]);
  output.appendLine(`[seppia] KV needs ${wantMiB} MiB for ${wantTokens} tokens; budget was ${haveMiB} MiB`);

  // Largest multiple of 4096 that fits, with a little headroom (the budget
  // was measured at failure time and can shrink slightly before retry).
  let fit = Math.floor((wantTokens * (haveMiB * 0.9)) / wantMiB / 4096) * 4096;
  if (fit < 4096) {
    output.appendLine('[seppia] not even a 4K context fits - free GPU memory or lower quant/vision settings');
    vscode.window.showErrorMessage(
      `Seppia: not enough free VRAM for even a 4K context (${haveMiB} MiB available). Close GPU-heavy apps and try again.`
    );
    return;
  }

  const retryLabel = `Restart with ${fmtCtx(fit)} context`;
  const choice = await vscode.window.showErrorMessage(
    `Seppia ran out of VRAM: a ${fmtCtx(wantTokens)} context needs ~${Math.round(wantMiB)} MiB of KV cache, only ${haveMiB.toFixed(0)} MiB was free.`,
    retryLabel,
    'Choose size…',
    'Dismiss'
  );
  if (choice !== retryLabel && choice !== 'Choose size…') { return; }

  let target = fit;
  if (choice === 'Choose size…') {
    const pick = await vscode.window.showQuickPick(
      CTX_PRESETS.map((n) => ({ label: fmtCtx(n), value: n })),
      { placeHolder: 'Pick a context size that fits your VRAM' }
    );
    if (!pick) { return; }
    target = pick.value;
  }

  // The dying process must not block the retry.
  if (proc === serverProcess) {
    serverProcess = undefined;
    state = 'stopped';
    updateStatusItem();
  }
  // This run only: remember the smaller context for this instance without
  // overwriting the saved preference (offerVramFallback → startServer →
  // buildArgs picks runtimeCtx up).
  runtimeCtx = target;
  output.appendLine(`[seppia] using ${fmtCtx(target)} context for this run (saved preference unchanged)`);
  await startServer();
}

// Matches the seppia server dying mid-generation with an illegal GPU memory
// access — typically VRAM overcommit when no --vram-budget cap is set. The
// process exits right after, so this fires on the way down.
const GPU_CRASH_RE = /cudaErrorIllegalAddress|illegal memory access/i;

// Feed every chunk of server output through the crash detector (stdout and
// stderr both; seppia writes the failure line to either depending on the run).
function noteServerOutput(proc: cp.ChildProcess, text: string): void {
  if (gpuCrashOffered) { return; }
  gpuCrashTail = (gpuCrashTail + text).slice(-4096);
  if (!GPU_CRASH_RE.test(gpuCrashTail)) { return; }
  gpuCrashOffered = true;
  void offerGpuCrashRecovery(proc);
}

// The server crashed with cudaErrorIllegalAddress. Offer a restart at half the
// context (smaller KV cache = headroom for the compute buffers) or a
// user-chosen size. Mirrors offerVramFallback: runtimeCtx is per-instance and
// the saved preference is never touched.
async function offerGpuCrashRecovery(proc: cp.ChildProcess): Promise<void> {
  output.appendLine('[seppia] GPU crash detected (cudaErrorIllegalAddress) — usually VRAM overcommit during generation');
  const current = runtimeCtx > 0 ? runtimeCtx : cfg().get<number>('contextSize', 0);
  const smaller = current > 4096 ? Math.max(4096, Math.floor(current / 2 / 4096) * 4096) : 0;
  const retryLabel = smaller > 0 ? `Restart with ${fmtCtx(smaller)} context` : 'Restart server';
  const message = 'Seppia crashed mid-generation (illegal GPU memory access). '
    + 'A smaller context leaves KV-cache headroom — restart?';
  const choice = smaller > 0
    ? await vscode.window.showErrorMessage(message, retryLabel, 'Choose size…', 'Dismiss')
    : await vscode.window.showErrorMessage(message, retryLabel, 'Dismiss');
  if (!choice || choice === 'Dismiss') { return; }
  let target = smaller;
  if (choice === 'Choose size…') {
    const pick = await vscode.window.showQuickPick(
      CTX_PRESETS.map((n) => ({ label: fmtCtx(n), value: n })),
      { placeHolder: 'Pick a context size with headroom' }
    );
    if (!pick) { return; }
    target = pick.value;
  }
  // The crashed process must not block the retry (its exit handler skips a
  // process that is no longer the current serverProcess).
  if (proc === serverProcess) {
    serverProcess = undefined;
    state = 'stopped';
    updateStatusItem();
  }
  if (target > 0) {
    runtimeCtx = target;
    output.appendLine(`[seppia] using ${fmtCtx(target)} context for this run (saved preference unchanged)`);
  }
  await startServer();
}

async function startServer() {
  // Never launch a second server: check the port first.
  if (await probeServer()) {
    state = 'running';
    updateStatusItem();
    startStatsPolling();
    vscode.window.showInformationMessage('Seppia server is already running.');
    return;
  }
  if (state === 'running' || state === 'starting') {
    vscode.window.showWarningMessage('Seppia server is already starting.');
    return;
  }

  const args = await buildArgs();
  if (!args) { return; }

  // PLE ram-pin needs ~11 GiB of host RAM pinned at load time; on smaller
  // machines (or while another seppia server holds the pin budget) seppia
  // hard-fails the launch. Warn before burning a spawn cycle.
  if (String(cfg().get('pleIo', '') || '').trim() === 'ram') {
    const freeGiB = os.freemem() / (1024 * 1024 * 1024);
    if (freeGiB < 13) {
      const choice = await vscode.window.showWarningMessage(
        `PLE IO is set to "ram", which pins ~11 GiB of host RAM at load time — only ${freeGiB.toFixed(1)} GiB is free. Seppia will likely refuse to start (another seppia instance holding the pin budget is the usual cause).`,
        'Set PLE IO to auto', 'Start anyway'
      );
      if (choice === 'Set PLE IO to auto') {
        await cfg().update('pleIo', 'auto', vscode.ConfigurationTarget.Global);
        return;
      }
      if (choice === undefined) { return; }
    }
  }

  const exe = cfg().get<string>('executablePath', 'seppia').trim() || 'seppia';
  state = 'starting';
  updateStatusItem();

  output.appendLine(`> ${exe} ${args.join(' ')}`);
  output.show(true);

  try {
    serverProcess = cp.spawn(exe, args, {
      cwd: path.dirname(path.resolve(cfg().get<string>('modelPath', ''))) || undefined,
      shell: globalThis.process.platform === 'win32',
      // Own process group on macOS/Linux so stopServer can SIGKILL the whole
      // group (including any wrapper shell) in one shot.
      detached: globalThis.process.platform !== 'win32',
      windowsHide: false,
    });
  } catch (err) {
    state = 'crashed';
    updateStatusItem();
    vscode.window.showErrorMessage(`Seppia: failed to start "${exe}": ${err}`);
    return;
  }

  const proc = serverProcess;
  gpuCrashTail = '';
  gpuCrashOffered = false;
  proc.stdout?.on('data', (d) => {
    const s = d.toString();
    output.append(s);
    noteServerOutput(proc, s);
  });
  // Watch stderr for the KV-cache VRAM refusal. The error line carries both
  // numbers ("requested context (N tokens, X MiB KV) exceeds ... (Y MiB)"),
  // so we can offer a restart at a context that fits instead of dead-ending.
  let stderrTail = '';
  let vramOffered = false;
  let conflictHinted = false;
  let specHinted = false;
  let pinOffered = false;
  let visionOffered = false;
  proc.stderr?.on('data', (d) => {
    const s = d.toString();
    output.append(s);
    noteServerOutput(proc, s);
    if (!conflictHinted && /mutually exclusive|conflicting (options|flags)|option conflict/i.test(s)) {
      conflictHinted = true;
      output.appendLine('[seppia] startup conflict reported by seppia — check the assembled flags (preset and single-model args cannot mix)');
    }
    if (!specHinted && /(?:spec|drafter|mtp)\b[^\n]{0,80}(?:disabled|unavailable|not supported)|disable[^\n]{0,40}(?:spec|drafter)/i.test(s)) {
      specHinted = true;
      output.appendLine('[seppia] seppia reports the drafter/speculative decoding was disabled — reason is in the banner above');
    }
    if (!pinOffered && /exceeding remaining safe host pin budget/i.test(s)) {
      pinOffered = true;
      const m = s.match(/needs ([\d.]+) MiB pinned host RAM, exceeding remaining safe host pin budget \(([\d.]+) MiB\)/);
      const need = m ? m[1] : '?';
      const have = m ? m[2] : '?';
      output.appendLine('[seppia] PLE ram-pin refused: not enough safely-pinnable host RAM — another seppia instance is usually holding the pin budget, or free RAM is too low');
      void vscode.window.showErrorMessage(
        `Seppia: PLE table pin needs ${need} MiB but only ${have} MiB is safely pinnable right now. Stop other seppia servers / free RAM, or run with PLE IO on auto.`,
        'Set PLE IO to auto', 'Dismiss'
      ).then((choice) => {
        if (choice === 'Set PLE IO to auto') {
          void cfg().update('pleIo', 'auto', vscode.ConfigurationTarget.Global);
        }
      });
    }
    if (!visionOffered && /VisionMode::\w+ needs [\d.]+ MiB peak VRAM/i.test(s)) {
      visionOffered = true;
      if (!visionAutoTried) {
        // Silent self-heal, once: background GPU apps can eat the ~1 GiB the
        // dynamic tower reserves. Retry with vision=auto (server picks what
        // fits); the saved seppia.vision preference is untouched.
        visionAutoTried = true;
        output.appendLine('[seppia] vision tower does not fit current VRAM headroom — retrying once with vision=auto (saved setting unchanged)');
        if (proc === serverProcess) {
          serverProcess = undefined;
          state = 'stopped';
          updateStatusItem();
        }
        runtimeVision = 'auto';
        void startServer();
      } else {
        void vscode.window.showErrorMessage(
          'Seppia: the vision tower still does not fit even with vision=auto — free VRAM (close GPU-heavy apps) or set vision to off.',
          'Dismiss'
        );
      }
    }
    if (vramOffered) { return; }
    stderrTail = (stderrTail + s).slice(-4096);
    const m = stderrTail.match(/requested context \((\d+) tokens?, ([\d.]+) MiB KV\) exceeds .*?\(([\d.]+) MiB\)/);
    if (m) {
      vramOffered = true;
      void offerVramFallback(proc, m);
    }
  });

  proc.on('error', (err) => {
    output.appendLine(`\n[seppia] spawn error: ${err.message}`);
    if (proc === serverProcess) {
      state = 'crashed';
      serverProcess = undefined;
      updateStatusItem();
      vscode.window.showErrorMessage(`Seppia: ${err.message}`);
    }
  });

  proc.on('exit', (code, signal) => {
    output.appendLine(`\n[seppia] exited (code=${code}, signal=${signal})`);
    if (proc === serverProcess) {
      state = 'stopped';
      serverProcess = undefined;
      stopStatsPolling();
      updateStatusItem();
    }
  });

  // Poll /health until the server actually answers, instead of a fixed delay.
  const started = Date.now();
  const poll = async () => {
    if (proc !== serverProcess) { return; } // stopped or replaced
    if (await probeServer()) {
      state = 'running';
      updateStatusItem();
      startStatsPolling();
      scheduleAutoWarmup('server start');
      return;
    }
    if (Date.now() - started > 120000) {
      state = 'crashed';
      updateStatusItem();
      vscode.window.showErrorMessage('Seppia: server did not become ready within 2 minutes.');
      return;
    }
    setTimeout(poll, 2000);
  };
  setTimeout(poll, 2000);
}

async function stopServer() {
  runtimeCtx = 0; // the instance is gone; the next start uses the saved preference
  runtimeVision = ''; // same for a vision auto-fallback: next start retries the saved mode
  visionAutoTried = false;
  stopStatsPolling();

  // If we own the process, kill it directly.
  if (serverProcess) {
    const proc = serverProcess;
    serverProcess = undefined;
    state = 'stopped';
    updateStatusItem();
    output.appendLine('\n[seppia] stopping…');
    await killOwnedProcess(proc);
    // Verify the port is actually free; a shell wrapper (cmd.exe on Windows)
    // can survive its child and leave the server listening.
    if (await waitPortClosed(3000)) {
      vscode.window.setStatusBarMessage('Seppia: server stopped', 3000);
      return;
    }
    output.appendLine('[seppia] port still in use after kill, terminating listener…');
    const killed = await killServerByPort();
    if (await waitPortClosed(5000)) {
      vscode.window.setStatusBarMessage(killed ? 'Seppia: server stopped' : 'Seppia: server stopped', 3000);
    } else {
      vscode.window.showWarningMessage('Seppia: could not fully stop the server on the configured port.');
    }
    return;
  }

  // Otherwise the server was started externally: find and kill it by port.
  const killed = await killServerByPort();
  await waitPortClosed(5000);
  state = killed ? 'stopped' : state;
  updateStatusItem();
  if (killed) {
    vscode.window.setStatusBarMessage('Seppia: external server stopped', 3000);
  } else {
    vscode.window.showWarningMessage('Seppia: no running server found to stop.');
  }
}

// Kills the process we spawned, taking its whole process tree with it. On
// Windows the spawn goes through cmd.exe (shell: true), so killing only the
// shell would orphan seppia.exe and leave the port occupied.
async function killOwnedProcess(proc: cp.ChildProcess): Promise<void> {
  const pid = proc.pid;
  if (pid !== undefined) {
    try {
      if (globalThis.process.platform === 'win32') {
        await new Promise<void>((resolve) => {
          cp.exec(`taskkill /PID ${pid} /T /F`, () => resolve());
        });
        return;
      }
      // Negative pid kills the entire process group (spawn uses detached).
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      // Fall through to the plain kill below.
    }
  }
  proc.kill();
  setTimeout(() => {
    if (proc.exitCode === null && proc.signalCode === null) {
      output.appendLine('[seppia] still running, force killing…');
      proc.kill('SIGKILL');
    }
  }, 5000);
}

// Resolves true once the server port stops answering, or false after timeoutMs.
function waitPortClosed(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const check = async (): Promise<boolean> => {
    if (!(await probeServer())) { return true; }
    if (Date.now() >= deadline) { return false; }
    await new Promise((r) => setTimeout(r, 500));
    return check();
  };
  return check();
}

// Finds the PID listening on the configured port and terminates it.
function killServerByPort(): Promise<boolean> {
  return new Promise((resolve) => {
    const port = cfg().get<number>('port', 8003);
    if (globalThis.process.platform !== 'win32') {
      // macOS/Linux: lsof finds the listener; fall back to fuser.
      cp.exec(`lsof -ti tcp:${port} -sTCP:LISTEN || fuser ${port}/tcp 2>/dev/null`, (err, stdout) => {
        const pids = stdout.split('\n').map((s) => s.trim()).filter((s) => /^\d+$/.test(s));
        if (pids.length === 0) { resolve(false); return; }
        let anyKilled = false;
        for (const pid of pids) {
          try {
            process.kill(Number(pid), 'SIGTERM');
            anyKilled = true;
            output.appendLine(`[seppia] killed external process ${pid}`);
          } catch {
            // Already gone; ignore.
          }
        }
        resolve(anyKilled);
      });
      return;
    }
    cp.exec(`netstat -ano | findstr :${port} | findstr LISTENING`, (err, stdout) => {
      if (err || !stdout.trim()) {
        resolve(false);
        return;
      }
      const pids = new Set<string>();
      for (const line of stdout.split('\n')) {
        const parts = line.trim().split(/\s+/);
        const pid = parts[parts.length - 1];
        if (/^\d+$/.test(pid) && pid !== '0') { pids.add(pid); }
      }
      if (pids.size === 0) {
        resolve(false);
        return;
      }
      let remaining = pids.size;
      let anyKilled = false;
      for (const pid of pids) {
        cp.exec(`taskkill /PID ${pid} /F`, (killErr) => {
          if (!killErr) {
            anyKilled = true;
            output.appendLine(`[seppia] killed external process ${pid}`);
          }
          if (--remaining === 0) { resolve(anyKilled); }
        });
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Stats polling
// ---------------------------------------------------------------------------

// /v1/stats is behind the server's API key (`/v1/*` routes require auth once
// --api-key-file is set), so the request must carry the same Bearer key the
// Copilot client sends; otherwise every poll gets a 401 and the tooltip goes
// blank.
function fetchStats(): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const port = cfg().get<number>('port', 8003);
    const headers: Record<string, string> = {};
    const send = (key?: string) => {
      if (key) { headers['Authorization'] = `Bearer ${key}`; }
      const req = http.get({ host: probeHost(), port, path: '/v1/stats', timeout: 3000, headers }, (res) => {
        let body = '';
        res.on('data', (d) => { body += d; });
        res.on('end', () => {
          if (res.statusCode === 200) {
            try { resolve(JSON.parse(body)); } catch (e) { reject(e as Error); }
          } else {
            reject(new Error(`HTTP ${res.statusCode}`));
          }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(new Error('timeout')); });
    };
    // Prefer the exact key the server was started with (key file), then the
    // stored key. Reading the file synchronously here is fine: it's tiny and
    // happens every few seconds.
    try {
      const keyFile = getApiKeyFilePath();
      if (keyFile && fs.existsSync(keyFile)) {
        const fileKey = fs.readFileSync(keyFile, 'utf8').trim().replace(/^["']|["']$/g, '');
        if (fileKey) { send(fileKey); return; }
      }
    } catch { /* fall through to secret storage */ }
    getApiKey().then(send, () => send(undefined));
  });
}

function startStatsPolling() {
  stopStatsPolling();
  statsTimer = setInterval(async () => {
    try {
      lastStats = await fetchStats() as Record<string, unknown>;
      updateStatusItem();
      if (!visionReported) {
        visionReported = true;
        const hv = (lastStats as { has_vision?: boolean }).has_vision;
        output.appendLine(`[seppia] vision tower: ${hv ? 'on (loads on demand)' : 'off this run — not enough VRAM headroom'}`);
      }
    } catch {
      // Server not up yet or stats unavailable; ignore.
    }
  }, 2000);
}

function stopStatsPolling() {
  visionReported = false;
  if (statsTimer) {
    clearInterval(statsTimer);
    statsTimer = undefined;
  }
}

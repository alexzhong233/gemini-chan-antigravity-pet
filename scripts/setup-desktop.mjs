import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brandWindowsElectron } from './brand-electron-win.mjs';
import { electronExecutable, rustDesktopExecutable } from './desktop-pet.mjs';
import { desktopRuntimeDir, writeJson } from './runtime-paths.mjs';

const defaultReleaseRepo = 'alexzhong233/gemini-chan-antigravity-pet';

export function rustAssetName(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin' && arch === 'arm64') return 'gemini-chan-desktop-rs-darwin-arm64.tar.gz';
  if (platform === 'darwin' && arch === 'x64') return 'gemini-chan-desktop-rs-darwin-x64.tar.gz';
  if (platform === 'win32' && arch === 'x64') return 'gemini-chan-desktop-rs-win32-x64.zip';
  return null;
}

export function parseSha256Sums(text) {
  const sums = new Map();
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})\s+\*?(.+?)\s*$/i.exec(rawLine.trim());
    if (match) sums.set(match[2], match[1].toLowerCase());
  }
  return sums;
}

export function parseSetupArgs(argv = process.argv.slice(2)) {
  let mode = 'auto', tag = 'latest';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--rust') mode = 'rust';
    else if (arg === '--electron') mode = 'electron';
    else if (arg === '--tag' && argv[i + 1]) tag = argv[++i];
    else if (arg.startsWith('--tag=')) tag = arg.slice('--tag='.length);
  }
  return { mode, tag };
}

export async function installRustRuntime({
  runtimeDir = desktopRuntimeDir,
  platform = process.platform,
  arch = process.arch,
  repo = defaultReleaseRepo,
  tag = 'latest',
  fetchImpl = globalThis.fetch,
  extract
} = {}) {
  const asset = rustAssetName(platform, arch);
  if (!asset || typeof fetchImpl !== 'function') return { ok: false, reason: 'unsupported' };
  const base = tag === 'latest'
    ? `https://github.com/${repo}/releases/latest/download`
    : `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`;
  const sumsRes = await fetchImpl(`${base}/SHA256SUMS.txt`);
  if (!sumsRes?.ok) return { ok: false, reason: `HTTP ${sumsRes?.status ?? 'error'} fetching SHA256SUMS.txt` };
  const expectedHash = parseSha256Sums(await sumsRes.text()).get(asset);
  if (!expectedHash) return { ok: false, reason: `Missing checksum for ${asset}` };

  const assetRes = await fetchImpl(`${base}/${asset}`);
  if (!assetRes?.ok) return { ok: false, reason: `HTTP ${assetRes?.status ?? 'error'} fetching ${asset}` };
  const bytes = Buffer.from(await assetRes.arrayBuffer());
  const actualHash = createHash('sha256').update(bytes).digest('hex');
  if (actualHash !== expectedHash) return { ok: false, reason: 'SHA256 checksum mismatch' };

  const binDir = join(runtimeDir, 'bin');
  const binName = platform === 'win32' ? 'gemini-chan-desktop-rs.exe' : 'gemini-chan-desktop-rs';
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-chan-rs-'));
  try {
    const archivePath = join(tempDir, asset);
    writeFileSync(archivePath, bytes);
    mkdirSync(binDir, { recursive: true });
    if (typeof extract === 'function') {
      await extract(archivePath, binDir);
    } else if (platform === 'win32') {
      const res = spawnSync('powershell.exe', [
        '-NoProfile', '-Command',
        `Expand-Archive -LiteralPath '${archivePath.replaceAll("'", "''")}' -DestinationPath '${binDir.replaceAll("'", "''")}' -Force`
      ], { stdio: 'ignore', windowsHide: true });
      if (res.error || res.status !== 0) return { ok: false, reason: 'Expand-Archive failed' };
    } else {
      const res = spawnSync('tar', ['-xzf', archivePath, '-C', binDir], { stdio: 'ignore' });
      if (res.error || res.status !== 0) return { ok: false, reason: 'tar extraction failed' };
      chmodSync(join(binDir, binName), 0o755);
    }
    const target = join(binDir, binName);
    return existsSync(target) ? { ok: true, executable: target } : { ok: false, reason: 'Binary missing after extract' };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function installElectronRuntime(runtimeDir = desktopRuntimeDir) {
  const desktop = JSON.parse(readFileSync(new URL('../desktop/package.json', import.meta.url), 'utf8'));
  writeJson(join(runtimeDir, 'package.json'), {
    name: 'gemini-chan-desktop-runtime', private: true, dependencies: desktop.devDependencies
  });
  console.log('Installing Electron in %s', runtimeDir);
  const options = { cwd: runtimeDir, stdio: 'inherit' };
  const result = process.platform === 'win32'
    ? spawnSync('npm.cmd install --no-audit --no-fund', { ...options, shell: true })
    : spawnSync('npm', ['install', '--no-audit', '--no-fund'], options);
  const installer = join(runtimeDir, 'node_modules', 'electron', 'install.js');
  if (result.error || result.status !== 0) {
    console.error('Install Electron with npm install in %s, then toggle Desktop Pet in Antigravity.', runtimeDir);
    if (result.error) console.error(result.error.message);
    return result.status ?? 1;
  }
  if (!electronExecutable(runtimeDir)) {
    // Electron 45+ ships a separate install-electron script instead of a postinstall hook.
    const download = existsSync(installer) ? spawnSync(process.execPath, [installer], options) : {};
    if (download.error || download.status !== 0 || !electronExecutable(runtimeDir)) {
      console.error('Download Electron by running node %s, then toggle Desktop Pet in Antigravity.', installer);
      if (download.error) console.error(download.error.message);
      return download.status || 1;
    }
  }
  brandWindowsElectron(runtimeDir, { installRcedit: true });
  console.log('Electron is ready. Toggle Desktop Pet in Antigravity.');
  return 0;
}

export async function setupDesktop(argv = process.argv.slice(2)) {
  const { mode, tag } = parseSetupArgs(argv);
  const tryRust = mode === 'rust' || (mode === 'auto' && process.platform === 'darwin');
  if (tryRust) {
    if (rustDesktopExecutable(desktopRuntimeDir)) {
      console.log('Rust desktop runtime is already installed in %s.', desktopRuntimeDir);
      return 0;
    }
    console.log('Downloading prebuilt Rust desktop runtime into %s...', desktopRuntimeDir);
    try {
      const res = await installRustRuntime({ runtimeDir: desktopRuntimeDir, tag });
      if (res.ok) {
        console.log('Rust desktop runtime is ready at %s. Toggle Desktop Pet in Antigravity.', res.executable);
        return 0;
      }
      console.warn('Could not download Rust desktop runtime (%s). Falling back to Electron.', res.reason);
    } catch (error) {
      console.warn('Could not download Rust desktop runtime (%s). Falling back to Electron.', error.message);
    }
  }
  return installElectronRuntime(desktopRuntimeDir);
}

try {
  if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
    process.exitCode = await setupDesktop();
  }
} catch {}

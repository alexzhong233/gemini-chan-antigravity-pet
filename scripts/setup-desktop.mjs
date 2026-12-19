import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brandElectronRuntime } from './brand-electron.mjs';
import { electronExecutable, rustDesktopExecutable } from './desktop-pet.mjs';
import { desktopRuntimeDir, runtimeDataDirectory, writeJson } from './runtime-paths.mjs';

const defaultReleaseRepo = 'alexzhong233/gemini-chan-antigravity-pet';

export function rustAssetName(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin' && arch === 'arm64') return 'gemini-chan-desktop-rs-darwin-arm64.tar.gz';
  if (platform === 'darwin' && arch === 'x64') return 'gemini-chan-desktop-rs-darwin-x64.tar.gz';
  if (platform === 'win32' && arch === 'x64') return 'gemini-chan-desktop-rs-win32-x64.zip';
  if (platform === 'linux' && arch === 'x64') return 'gemini-chan-desktop-rs-linux-x64.tar.gz';
  return null;
}

export function electronAssetName(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin' && arch === 'arm64') return 'gemini-chan-electron-darwin-arm64.tar.gz';
  if (platform === 'darwin' && arch === 'x64') return 'gemini-chan-electron-darwin-x64.tar.gz';
  if (platform === 'win32' && arch === 'x64') return 'gemini-chan-electron-win32-x64.zip';
  if (platform === 'linux' && arch === 'x64') return 'gemini-chan-electron-linux-x64.tar.gz';
  return null;
}

export function macosVideosAssetName(platform = process.platform) {
  return platform === 'darwin' ? 'gemini-chan-videos-macos.tar.gz' : null;
}

export function windowsFastHookAssetName(platform = process.platform, arch = process.arch) {
  return platform === 'win32' && arch === 'x64' ? 'gemini-chan-fast-hook-win32-x64.exe' : null;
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

function extractArchive(archivePath, destDir, platform = process.platform) {
  if (platform === 'win32' || archivePath.endsWith('.zip')) {
    const res = spawnSync('powershell.exe', [
      '-NoProfile', '-Command',
      `Expand-Archive -LiteralPath '${archivePath.replaceAll("'", "''")}' -DestinationPath '${destDir.replaceAll("'", "''")}' -Force`
    ], { stdio: 'ignore', windowsHide: true });
    return !res.error && res.status === 0 ? null : 'Expand-Archive failed';
  }
  const res = spawnSync('tar', ['-xzf', archivePath, '-C', destDir], { stdio: 'ignore' });
  return !res.error && res.status === 0 ? null : 'tar extraction failed';
}

function hasProxyEnv(env = process.env) {
  return Boolean(
    env?.HTTPS_PROXY || env?.https_proxy || env?.HTTP_PROXY || env?.http_proxy ||
    env?.ALL_PROXY || env?.all_proxy
  );
}

function curlFetch(url, { timeoutMs = 60_000, platform = process.platform, env = process.env } = {}) {
  const maxTime = String(Math.max(1, Math.ceil(timeoutMs / 1000)));
  const cmd = platform === 'win32' ? 'curl.exe' : 'curl';
  const res = spawnSync(cmd, [
    '-fsSL', '--connect-timeout', '15', '--max-time', maxTime, url
  ], { encoding: null, maxBuffer: 256 * 1024 * 1024, env, windowsHide: true });
  if (res.error || res.status !== 0 || !Buffer.isBuffer(res.stdout)) return null;
  const bytes = res.stdout;
  return {
    ok: true,
    status: 200,
    text: async () => bytes.toString('utf8'),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  };
}

async function fetchWithFallback(url, { fetchImpl = globalThis.fetch, timeoutMs = 8000, env = process.env, platform = process.platform } = {}) {
  const isDefaultFetch = fetchImpl === globalThis.fetch;
  if (isDefaultFetch && hasProxyEnv(env) && env?.NODE_USE_ENV_PROXY !== '1') {
    const proxied = curlFetch(url, { timeoutMs: Math.max(timeoutMs, 30_000), platform, env });
    if (proxied) return proxied;
  }
  const options = isDefaultFetch && typeof AbortSignal?.timeout === 'function'
    ? { signal: AbortSignal.timeout(timeoutMs) } : undefined;
  try {
    const res = await fetchImpl(url, options);
    if (res?.ok || !isDefaultFetch) return res;
    return res;
  } catch (error) {
    if (isDefaultFetch) {
      const fallback = curlFetch(url, { timeoutMs: Math.max(timeoutMs, 30_000), platform, env });
      if (fallback) return fallback;
    }
    throw error;
  }
}

async function fetchReleaseChecksums({
  repo = defaultReleaseRepo,
  tag = 'latest',
  fetchImpl = globalThis.fetch,
  env = process.env,
  timeoutMs = 8000
} = {}) {
  if (env?.GEMINI_CHAN_SKIP_RELEASE_DOWNLOAD === '1') {
    return { ok: false, reason: 'skipped by GEMINI_CHAN_SKIP_RELEASE_DOWNLOAD' };
  }
  if (typeof fetchImpl !== 'function') return { ok: false, reason: 'unsupported' };
  const base = tag === 'latest'
    ? `https://github.com/${repo}/releases/latest/download`
    : `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`;
  try {
    const sumsRes = await fetchWithFallback(`${base}/SHA256SUMS.txt`, { fetchImpl, timeoutMs, env });
    if (!sumsRes?.ok) return { ok: false, reason: `HTTP ${sumsRes?.status ?? 'error'} fetching SHA256SUMS.txt` };
    return { ok: true, base, sums: parseSha256Sums(await sumsRes.text()) };
  } catch (error) {
    return { ok: false, reason: error?.message || 'Error fetching SHA256SUMS.txt' };
  }
}

async function downloadAndExtractReleaseAsset({
  asset,
  destDir,
  repo = defaultReleaseRepo,
  tag = 'latest',
  platform = process.platform,
  fetchImpl = globalThis.fetch,
  checksums,
  extract,
  prefix = 'gemini-chan-dl-'
}) {
  if (!asset || typeof fetchImpl !== 'function') return { ok: false, reason: 'unsupported' };
  const index = checksums ?? await fetchReleaseChecksums({ repo, tag, fetchImpl });
  if (!index.ok) return index;
  const expectedHash = index.sums.get(asset);
  if (!expectedHash) return { ok: false, reason: `Missing checksum for ${asset}` };

  const assetRes = await fetchWithFallback(`${index.base}/${asset}`, { fetchImpl, timeoutMs: 120_000, platform });
  if (!assetRes?.ok) return { ok: false, reason: `HTTP ${assetRes?.status ?? 'error'} fetching ${asset}` };
  const bytes = Buffer.from(await assetRes.arrayBuffer());
  const actualHash = createHash('sha256').update(bytes).digest('hex');
  if (actualHash !== expectedHash) return { ok: false, reason: 'SHA256 checksum mismatch' };

  const tempDir = mkdtempSync(join(tmpdir(), prefix));
  try {
    const archivePath = join(tempDir, asset);
    writeFileSync(archivePath, bytes);
    mkdirSync(destDir, { recursive: true });
    if (typeof extract === 'function') {
      await extract(archivePath, destDir);
    } else {
      const err = extractArchive(archivePath, destDir, platform);
      if (err) return { ok: false, reason: err };
    }
    return { ok: true, destDir };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export async function installRustRuntime({
  runtimeDir = desktopRuntimeDir,
  platform = process.platform,
  arch = process.arch,
  repo = defaultReleaseRepo,
  tag = 'latest',
  fetchImpl = globalThis.fetch,
  checksums,
  extract
} = {}) {
  const asset = rustAssetName(platform, arch);
  const rustDir = join(runtimeDir, 'rust');
  const binName = platform === 'win32' ? 'gemini-chan-desktop-rs.exe' : 'gemini-chan-desktop-rs';
  const res = await downloadAndExtractReleaseAsset({
    asset, destDir: rustDir, repo, tag, platform, fetchImpl, checksums, extract, prefix: 'gemini-chan-rs-'
  });
  if (!res.ok) return res;
  const target = join(rustDir, binName);
  if (!existsSync(target)) return { ok: false, reason: 'Binary missing after extract' };
  if (platform !== 'win32') chmodSync(target, 0o755);
  return { ok: true, executable: target };
}

export async function installPrebuiltElectronRuntime({
  runtimeDir = desktopRuntimeDir,
  platform = process.platform,
  arch = process.arch,
  repo = defaultReleaseRepo,
  tag = 'latest',
  fetchImpl = globalThis.fetch,
  checksums,
  extract
} = {}) {
  const asset = electronAssetName(platform, arch);
  const electronDir = join(runtimeDir, 'electron');
  const res = await downloadAndExtractReleaseAsset({
    asset, destDir: electronDir, repo, tag, platform, fetchImpl, checksums, extract, prefix: 'gemini-chan-ele-'
  });
  if (!res.ok) return res;
  let executable = electronExecutable(runtimeDir, platform, { approvedRoots: [runtimeDir] });
  const nestedDist = join(electronDir, 'node_modules', 'electron', 'dist');
  if (!executable && existsSync(nestedDist)) {
    // Flatten legacy release archives that wrapped node_modules/electron/dist/ inside electron/.
    try {
      for (const entry of readdirSync(nestedDist)) {
        const dest = join(electronDir, entry);
        rmSync(dest, { recursive: true, force: true });
        renameSync(join(nestedDist, entry), dest);
      }
      rmSync(join(electronDir, 'node_modules'), { recursive: true, force: true });
      rmSync(join(electronDir, 'package.json'), { force: true });
      rmSync(join(electronDir, 'package-lock.json'), { force: true });
    } catch {}
    executable = electronExecutable(runtimeDir, platform, { approvedRoots: [runtimeDir] });
  }
  return executable ? { ok: true, executable } : { ok: false, reason: 'Electron executable missing after extract' };
}

function hasMovRecursive(dir) {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (hasMovRecursive(join(dir, entry.name))) return true;
      } else if (entry.name.endsWith('.mov')) {
        return true;
      }
    }
  } catch {}
  return false;
}

export async function installMacosVideos({
  videosDir = join(desktopRuntimeDir, 'rust', 'videos-macos'),
  platform = process.platform,
  repo = defaultReleaseRepo,
  tag = 'latest',
  fetchImpl = globalThis.fetch,
  checksums,
  extract
} = {}) {
  const asset = macosVideosAssetName(platform);
  const res = await downloadAndExtractReleaseAsset({
    asset, destDir: videosDir, repo, tag, platform, fetchImpl, checksums, extract, prefix: 'gemini-chan-vid-'
  });
  if (!res.ok) return res;
  return hasMovRecursive(videosDir) ? { ok: true, videosDir } : { ok: false, reason: 'No .mov clips found after extract' };
}

function hasMacosVideos(videosDir = join(desktopRuntimeDir, 'rust', 'videos-macos')) {
  for (const dir of [videosDir, join(runtimeDataDirectory, 'videos-macos')]) {
    if (hasMovRecursive(dir)) return true;
  }
  return false;
}

export async function installWindowsFastHook({
  destPath = join(desktopRuntimeDir, 'bin', 'fast-hook.exe'),
  platform = process.platform,
  arch = process.arch,
  repo = defaultReleaseRepo,
  tag = 'latest',
  fetchImpl = globalThis.fetch,
  checksums
} = {}) {
  const asset = windowsFastHookAssetName(platform, arch);
  if (!asset || typeof fetchImpl !== 'function') return { ok: false, reason: 'unsupported' };
  const index = checksums ?? await fetchReleaseChecksums({ repo, tag, fetchImpl });
  if (!index.ok) return index;
  const expectedHash = index.sums.get(asset);
  if (!expectedHash) return { ok: false, reason: `Missing checksum for ${asset}` };
  const assetRes = await fetchWithFallback(`${index.base}/${asset}`, { fetchImpl, timeoutMs: 120_000, platform });
  if (!assetRes?.ok) return { ok: false, reason: `HTTP ${assetRes?.status ?? 'error'} fetching ${asset}` };
  const bytes = Buffer.from(await assetRes.arrayBuffer());
  const actualHash = createHash('sha256').update(bytes).digest('hex');
  if (actualHash !== expectedHash) return { ok: false, reason: 'SHA256 checksum mismatch' };
  writeFileSync(destPath, bytes);
  return { ok: true, executable: destPath };
}

async function installElectronRuntime(runtimeDir = desktopRuntimeDir, {
  tag = 'latest',
  platform = process.platform,
  arch = process.arch,
  checksums
} = {}) {
  console.log('Downloading prebuilt Electron runtime into %s...', runtimeDir);
  try {
    const prebuilt = await installPrebuiltElectronRuntime({ runtimeDir, platform, arch, tag, checksums });
    if (prebuilt.ok) {
      console.log('Electron is ready at %s. Toggle Desktop Pet in Antigravity.', prebuilt.executable);
      return 0;
    }
    console.warn('Could not download prebuilt Electron runtime (%s). Falling back to npm install.', prebuilt.reason);
  } catch (error) {
    console.warn('Could not download prebuilt Electron runtime (%s). Falling back to npm install.', error.message);
  }

  const desktop = JSON.parse(readFileSync(new URL('../desktop/package.json', import.meta.url), 'utf8'));
  writeJson(join(runtimeDir, 'package.json'), {
    name: 'gemini-chan-desktop-runtime', private: true, dependencies: desktop.devDependencies
  });
  console.log('Installing Electron via npm in %s', runtimeDir);
  const options = { cwd: runtimeDir, stdio: 'inherit' };
  const result = platform === 'win32'
    ? spawnSync('npm.cmd install --no-audit --no-fund', { ...options, shell: true })
    : spawnSync('npm', ['install', '--no-audit', '--no-fund'], options);
  const installer = join(runtimeDir, 'node_modules', 'electron', 'install.js');
  if (result.error || result.status !== 0) {
    console.error('Install Electron with npm install in %s, then toggle Desktop Pet in Antigravity.', runtimeDir);
    if (result.error) console.error(result.error.message);
    return result.status ?? 1;
  }
  if (!electronExecutable(runtimeDir, platform)) {
    // Electron 45+ ships a separate install-electron script instead of a postinstall hook.
    const download = existsSync(installer) ? spawnSync(process.execPath, [installer], options) : {};
    if (download.error || download.status !== 0 || !electronExecutable(runtimeDir, platform)) {
      console.error('Download Electron by running node %s, then toggle Desktop Pet in Antigravity.', installer);
      if (download.error) console.error(download.error.message);
      return download.status || 1;
    }
  }
  brandElectronRuntime(runtimeDir, { platform, installRcedit: true });
  const npmDist = join(runtimeDir, 'node_modules', 'electron', 'dist');
  const flatDir = join(runtimeDir, 'electron');
  if (existsSync(npmDist)) {
    try {
      rmSync(flatDir, { recursive: true, force: true });
      renameSync(npmDist, flatDir);
      rmSync(join(runtimeDir, 'node_modules'), { recursive: true, force: true });
      rmSync(join(runtimeDir, 'package.json'), { force: true });
      rmSync(join(runtimeDir, 'package-lock.json'), { force: true });
    } catch {}
  }
  console.log('Electron is ready. Toggle Desktop Pet in Antigravity.');
  return 0;
}

export async function setupDesktop(argv = process.argv.slice(2)) {
  const { mode, tag } = parseSetupArgs(argv);
  const checksums = await fetchReleaseChecksums({ tag });
  if (process.platform === 'win32') {
    const fastHookPath = join(desktopRuntimeDir, 'bin', 'fast-hook.exe');
    if (!existsSync(fastHookPath)) {
      try {
        const hookRes = await installWindowsFastHook({ destPath: fastHookPath, tag, checksums });
        if (hookRes.ok) {
          console.log('Windows fast-hook ready at %s.', hookRes.executable);
        } else {
          console.warn('Could not download Windows fast-hook (%s). Hooks will fall back to Node.', hookRes.reason);
        }
      } catch (error) {
        console.warn('Could not download Windows fast-hook (%s). Hooks will fall back to Node.', error.message);
      }
    }
  }

  // Default `auto` setup installs BOTH Rust and Electron runtimes when available so users can
  // switch engines anytime without re-downloading. Which engine launches by default in `auto`
  // mode is controlled separately in `scripts/desktop-pet.mjs` (macOS -> Rust, Windows/Linux -> Electron).
  const wantRust = mode === 'rust' || (mode === 'auto' && Boolean(rustAssetName()));
  const wantElectron = mode === 'electron' || mode === 'auto';
  let rustOk = false;
  let electronOk = false;

  if (wantRust) {
    if (process.platform === 'darwin' && !hasMacosVideos()) {
      try {
        const vidRes = await installMacosVideos({ tag, checksums });
        if (vidRes.ok) {
          console.log('macOS HEVC videos ready in %s.', vidRes.videosDir);
        } else {
          console.warn('Could not download macOS HEVC videos (%s). You can run node scripts/convert-macos-videos.mjs locally.', vidRes.reason);
        }
      } catch (error) {
        console.warn('Could not download macOS HEVC videos (%s).', error.message);
      }
    }
    if (rustDesktopExecutable(desktopRuntimeDir)) {
      console.log('Rust desktop runtime is already installed in %s.', desktopRuntimeDir);
      rustOk = true;
    } else {
      console.log('Downloading prebuilt Rust desktop runtime into %s...', join(desktopRuntimeDir, 'rust'));
      try {
        const res = await installRustRuntime({ runtimeDir: desktopRuntimeDir, tag, checksums });
        if (res.ok) {
          console.log('Rust desktop runtime is ready at %s.', res.executable);
          rustOk = true;
        } else {
          console.warn('Could not download Rust desktop runtime (%s).', res.reason);
        }
      } catch (error) {
        console.warn('Could not download Rust desktop runtime (%s).', error.message);
      }
    }
  }

  if (wantElectron || !rustOk) {
    if (electronExecutable(desktopRuntimeDir)) {
      console.log('Electron desktop runtime is already installed in %s.', desktopRuntimeDir);
      electronOk = true;
    } else {
      electronOk = (await installElectronRuntime(desktopRuntimeDir, { tag, checksums })) === 0;
    }
  }

  if (rustOk || electronOk) {
    console.log('Desktop runtime is ready. Toggle Desktop Pet in Antigravity.');
    return 0;
  }
  return 1;
}

try {
  if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
    process.exitCode = await setupDesktop();
  }
} catch {}

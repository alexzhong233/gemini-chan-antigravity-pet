import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopLauncherPath, desktopRuntimeDir, readJson, readRegularText, withFileLock, writeAtomic, writeJson } from './runtime-paths.mjs';
import { electronExecutable, rustDesktopExecutable } from './desktop-pet.mjs';
import { rustAssetName } from './setup-desktop.mjs';

const defaultSource = fileURLToPath(new URL('..', import.meta.url));
const packageFiles = [
  'plugin.json', 'hooks.json', 'package.json', 'LICENSE',
  'README.md', 'README.zh-CN.md', 'README.zh-TW.md', 'README.ja.md', 'README.ko.md', 'README.vi.md',
  'scripts', 'sidecars', 'desktop', 'assets', 'tests', // assets also copies assets/videos-macos when present
  'docs/images/x-demo-54s.webp', 'docs/images/gemini-chan-preview.gif', 'docs/images/states-showcase.png'
];
const excluded = new Set(['.git', '.DS_Store', '.runtime', 'node_modules', 'fast-hook', 'fast-hook.exe', 'videos-macos']);
const usage = 'Usage: node scripts/install.mjs [--t3-code | --no-t3-code] [--no-desktop] [--register-config <config-dir> ...]';
const expandHome = (p, home = homedir()) => p === '~' ? home
  : typeof p === 'string' && (p.startsWith('~/') || p.startsWith('~\\')) ? join(home, p.slice(2)) : String(p ?? '');

export function windowsHookPipeName(runtime = homedir() + '/.antigravity-gemini-chan') {
  const normalized = normalize(runtime);
  return `\\\\.\\pipe\\gemini-chan-hook-${createHash('sha1').update(normalized).digest('hex').slice(0, 12)}`;
}

export function parseInstallArgs(argv = process.argv.slice(2)) {
  const registerConfigs = [];
  let t3Code = 'auto', desktop = true, help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') help = true;
    else if (arg === '--t3-code') t3Code = true;
    else if (arg === '--no-t3-code') t3Code = false;
    else if (arg === '--no-desktop') desktop = false;
    else if (arg === '--register-config' || arg.startsWith('--register-config=')) {
      const value = arg === '--register-config' ? argv[++i] : arg.slice('--register-config='.length);
      if (!value || (arg === '--register-config' && value.startsWith('-'))) {
        throw new Error(`Missing directory for --register-config\n${usage}`);
      }
      registerConfigs.push(value);
    } else throw new Error(`Unknown argument: ${arg}\n${usage}`);
  }
  return { registerConfigs, t3Code, desktop, help };
}

export function discoverT3CodeConfigDirs({ home = homedir(), env = process.env } = {}) {
  const userdata = typeof env?.T3_USERDATA_DIR === 'string' && isAbsolute(env.T3_USERDATA_DIR)
    ? env.T3_USERDATA_DIR : join(home, '.t3', 'userdata');
  const root = join(userdata, 'providers', 'antigravity');
  try {
    return readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).flatMap(e => {
      const providerDir = join(root, e.name), configDir = join(providerDir, 'config');
      return existsSync(configDir) || existsSync(join(providerDir, 'antigravity-acp')) ? [configDir] : [];
    }).sort();
  } catch { return []; }
}

export function registerPluginInConfig(configDir, pluginsRoot, { pluginName = 'gemini-chan', home = homedir() } = {}) {
  const resolvedConfig = resolve(expandHome(configDir, home));
  const resolvedRoot = resolve(expandHome(pluginsRoot, home));
  const manifestPath = join(resolvedConfig, 'plugins.json');
  const updated = withFileLock(manifestPath, () => {
    const stored = readJson(manifestPath);
    const config = stored && typeof stored === 'object' && !Array.isArray(stored) ? { ...stored } : {};
    const entries = Array.isArray(config.entries) ? config.entries.map(item =>
      item && typeof item === 'object' && !Array.isArray(item) ? { ...item } : item) : [];
    const existing = entries.find(e => e && typeof e.path === 'string' && resolve(expandHome(e.path, home)) === resolvedRoot);
    if (existing) {
      if (Array.isArray(existing.exclude)) {
        existing.exclude = existing.exclude.filter(item => item !== pluginName);
        if (!existing.exclude.length) delete existing.exclude;
      }
      if (Array.isArray(existing.include_only) && !existing.include_only.includes(pluginName)) {
        existing.include_only = [...existing.include_only, pluginName];
      }
    } else entries.push({ path: resolvedRoot, include_only: [pluginName] });
    config.entries = entries;
    writeJson(manifestPath, config);
    return true;
  });
  if (!updated) throw new Error(`Could not lock ${manifestPath}`);
  return manifestPath;
}

export function installPlugin({
  argv = process.argv.slice(2), source = defaultSource, home = homedir(), env = process.env,
  platform = process.platform, runtimeDir = desktopRuntimeDir, launcherPath = desktopLauncherPath,
  stdout = process.stdout, stderr = process.stderr, autoSetupDesktop = false
} = {}) {
  let parsed;
  try { parsed = parseInstallArgs(argv); }
  catch (error) { stderr.write(error.message + '\n'); return 2; }
  if (parsed.help) { stdout.write(usage + '\n'); return 0; }

  const pluginsRoot = join(home, '.gemini', 'config', 'plugins');
  const destination = join(pluginsRoot, 'gemini-chan');
  try {
    for (const entry of packageFiles) statSync(join(source, entry));
    const copy = !existsSync(destination) || realpathSync(source) !== realpathSync(destination);
    if (copy) {
      mkdirSync(destination, { recursive: true });
      for (const entry of packageFiles) {
        if (entry === 'hooks.json') continue;
        cpSync(join(source, entry), join(destination, entry), {
          recursive: true, filter: path => !excluded.has(basename(path))
        });
      }
      const rustWorkerSrc = join(source, 'desktop-rs', 'state-worker.mjs');
      if (existsSync(rustWorkerSrc)) {
        mkdirSync(join(destination, 'desktop-rs'), { recursive: true });
        cpSync(rustWorkerSrc, join(destination, 'desktop-rs', 'state-worker.mjs'));
      }
      const rustBinName = platform === 'win32' ? 'gemini-chan-desktop-rs.exe' : 'gemini-chan-desktop-rs';
      const rustBinSrc = join(source, 'desktop-rs', 'src-tauri', 'target', 'release', rustBinName);
      if (existsSync(rustBinSrc)) {
        const rustDestDir = join(runtimeDir, 'rust');
        mkdirSync(rustDestDir, { recursive: true });
        try { cpSync(rustBinSrc, join(rustDestDir, rustBinName)); } catch {}
      }
      if (platform === 'darwin') {
        const localMacVideos = join(source, 'assets', 'videos-macos');
        if (existsSync(localMacVideos)) {
          const destMacVideos = join(runtimeDir, 'rust', 'videos-macos');
          mkdirSync(destMacVideos, { recursive: true });
          try { cpSync(localMacVideos, destMacVideos, { recursive: true }); } catch {}
        }
      }
    }
    const runtimeRoot = dirname(runtimeDir);
    writeAtomic(join(runtimeRoot, 'node-path'), process.execPath + '\n');
    if (platform === 'win32') {
      writeAtomic(join(runtimeRoot, 'hook-pipe-name'), windowsHookPipeName(runtimeRoot) + '\n');
    }
    if (copy || platform === 'win32') {
      const path = join(destination, 'hooks.json');
      const original = readRegularText(copy ? join(source, 'hooks.json') : path);
      const hooks = platform === 'win32'
        ? original
            .replaceAll('./scripts/run-hook.sh', 'scripts\\\\run-hook.cmd')
            .replaceAll('./scripts/run-hook.cmd', 'scripts\\\\run-hook.cmd')
        : original;
      if (copy || hooks !== original) writeAtomic(path, hooks);
    }
    const desktopDir = join(source, 'desktop');
    const runtimeBinDir = join(runtimeDir, 'bin');
    if (platform !== 'win32') {
      const srcPath = join(destination, 'scripts', 'fast-hook.c');
      const binPath = join(runtimeBinDir, 'fast-hook');
      try {
        const srcInfo = statSync(srcPath, { throwIfNoEntry: false });
        const binInfo = statSync(binPath, { throwIfNoEntry: false });
        if (srcInfo?.isFile() && (!binInfo?.isFile() || binInfo.mtimeMs < srcInfo.mtimeMs)) {
          mkdirSync(runtimeBinDir, { recursive: true });
          spawnSync('cc', ['-O2', '-Wall', '-o', binPath, srcPath], { stdio: 'ignore', timeout: 10_000 });
        }
      } catch {}
    } else {
      const scriptsDir = join(destination, 'scripts');
      const srcPath = join(scriptsDir, 'fast-hook.c');
      const binPath = join(runtimeBinDir, 'fast-hook.exe');
      try {
        const srcInfo = statSync(srcPath, { throwIfNoEntry: false });
        const binInfo = statSync(binPath, { throwIfNoEntry: false });
        if (srcInfo?.isFile() && (!binInfo?.isFile() || binInfo.mtimeMs < srcInfo.mtimeMs)) {
          mkdirSync(runtimeBinDir, { recursive: true });
          const objPath = join(runtimeBinDir, 'fast-hook.obj');
          let built = false;
          for (const [cmd, args] of [
            ['cl', ['/nologo', '/O2', '/W3', `/Fe:${binPath}`, `/Fo:${objPath}`, srcPath]],
            ['clang', ['-O2', '-Wall', '-o', binPath, srcPath]],
            ['gcc', ['-O2', '-Wall', '-o', binPath, srcPath]]
          ]) {
            const result = spawnSync(cmd, args, { cwd: scriptsDir, stdio: 'ignore', timeout: 15_000, windowsHide: true });
            if (!result.error && result.status === 0) { built = true; break; }
          }
          if (!built) {
            const pf86 = env?.['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
            const vswhere = join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
            if (existsSync(vswhere)) {
              const probe = spawnSync(vswhere, [
                '-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
                '-property', 'installationPath'
              ], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
              const vsPath = probe.status === 0 ? probe.stdout.trim() : '';
              const vcvars = vsPath ? join(vsPath, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat') : '';
              const safeCmdPath = (p) => typeof p === 'string' && p.length > 0 && !/[\0\r\n"!]/.test(p);
              if (vcvars && existsSync(vcvars) && [vcvars, binPath, objPath, srcPath].every(safeCmdPath)) {
                spawnSync(
                  env?.ComSpec || 'cmd.exe',
                  ['/d', '/s', '/v:on', '/c', 'call "!__GC_VCVARS!" >nul && cl /nologo /O2 /W3 /Fe:"!__GC_BIN!" /Fo:"!__GC_OBJ!" "!__GC_SRC!"'],
                  {
                    cwd: scriptsDir,
                    env: { ...env, __GC_VCVARS: vcvars, __GC_BIN: binPath, __GC_OBJ: objPath, __GC_SRC: srcPath },
                    stdio: 'ignore',
                    timeout: 30_000,
                    windowsHide: true,
                  }
                );
              }
            }
          }
          try { rmSync(objPath, { force: true }); } catch {}
        }
      } catch {}
    }
    if (copy && existsSync(join(desktopDir, 'package.json'))) {
      writeJson(launcherPath, { desktopDir, updatedAt: Date.now() });
    }
    stdout.write(`Gemini-chan installed at ${destination}\n`);
    const hasRust = Boolean(
      rustDesktopExecutable(runtimeDir, platform) ||
      rustDesktopExecutable(destination, platform)
    );
    const hasElectron = Boolean(electronExecutable(runtimeDir, platform));
    const needsDesktopSetup = !hasElectron || (!hasRust && Boolean(rustAssetName(platform)));
    if (autoSetupDesktop && parsed.desktop && env?.GEMINI_CHAN_SKIP_DESKTOP_SETUP !== '1' && needsDesktopSetup) {
      const setupScript = join(destination, 'scripts', 'setup-desktop.mjs');
      if (existsSync(setupScript)) {
        spawnSync(process.execPath, [setupScript], {
          stdio: 'inherit',
          env: { ...env, NODE_USE_ENV_PROXY: env?.NODE_USE_ENV_PROXY ?? '1' }
        });
      }
    }

    const targets = [...parsed.registerConfigs];
    if (parsed.t3Code !== false) {
      const discovered = discoverT3CodeConfigDirs({ home, env });
      if (!discovered.length && parsed.t3Code === true) {
        stderr.write('No T3 Code Antigravity provider config directories found. Start T3 Code once or pass --register-config <config-dir>.\n');
      }
      targets.push(...discovered);
    }
    const registered = [...new Set(targets.map(dir => resolve(expandHome(dir, home))))]
      .map(target => registerPluginInConfig(target, pluginsRoot, { home }));
    for (const manifestPath of registered) stdout.write(`Registered Gemini-chan in ${manifestPath}\n`);
    stdout.write(registered.length
      ? 'Restart Antigravity, or start a new session in your headless/ACP host (run `node scripts/start-desktop.mjs` or enable Auto-Start).\n'
      : 'Restart Antigravity and open Gemini-chan in the side panel.\n');
    return 0;
  } catch (error) {
    stderr.write(`Gemini-chan installation failed: ${error.message}\n`);
    return 1;
  }
}

try {
  if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
    process.exitCode = installPlugin({ autoSetupDesktop: true });
  }
} catch {}

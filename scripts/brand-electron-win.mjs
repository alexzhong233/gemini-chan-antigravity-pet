import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultIconPath = fileURLToPath(new URL('../desktop/icon.ico', import.meta.url));

function findRceditBin(runtimeDir) {
  const base = join(runtimeDir, 'node_modules', 'rcedit', 'bin');
  const candidates = process.arch === 'x64' ? ['rcedit-x64.exe', 'rcedit.exe'] : ['rcedit.exe', 'rcedit-x64.exe'];
  return candidates.map(name => join(base, name)).find(path => existsSync(path));
}

export function brandWindowsElectron(runtimeDir, {
  iconPath = defaultIconPath,
  platform = process.platform,
  installRcedit = false
} = {}) {
  if (platform !== 'win32') return false;
  const distDir = join(runtimeDir, 'node_modules', 'electron', 'dist');
  const sourceExe = join(distDir, 'electron.exe');
  if (!existsSync(sourceExe) || !existsSync(iconPath)) return false;
  const brandedExe = join(distDir, 'Gemini-chan.exe');
  const srcMtime = statSync(sourceExe).mtimeMs;
  const iconMtime = statSync(iconPath).mtimeMs;
  if (existsSync(brandedExe)) {
    const destMtime = statSync(brandedExe).mtimeMs;
    if (destMtime >= srcMtime && destMtime >= iconMtime) return true;
  }
  let rceditBin = findRceditBin(runtimeDir);
  if (!rceditBin && installRcedit) {
    spawnSync('npm.cmd install --no-audit --no-fund --no-save rcedit', { cwd: runtimeDir, shell: true, stdio: 'inherit' });
    rceditBin = findRceditBin(runtimeDir);
  }
  if (!rceditBin) return false;
  copyFileSync(sourceExe, brandedExe);
  const res = spawnSync(rceditBin, [
    brandedExe,
    '--set-icon', iconPath,
    '--set-version-string', 'FileDescription', 'Gemini-chan',
    '--set-version-string', 'ProductName', 'Gemini-chan',
    '--set-version-string', 'InternalName', 'Gemini-chan',
    '--set-version-string', 'OriginalFilename', 'Gemini-chan.exe',
    '--set-version-string', 'CompanyName', 'Gemini-chan'
  ], { stdio: 'ignore', windowsHide: true });
  return !res.error && res.status === 0;
}

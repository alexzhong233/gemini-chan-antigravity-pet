import { spawnSync } from 'node:child_process';
import { existsSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
  const electronDir = join(runtimeDir, 'node_modules', 'electron');
  const distDir = join(electronDir, 'dist');
  const sourceExe = join(distDir, 'electron.exe');
  const brandedExe = join(distDir, 'Gemini-chan.exe');
  const pathFile = join(electronDir, 'path.txt');
  const hasSource = existsSync(sourceExe);
  const hasBranded = existsSync(brandedExe);
  if ((!hasSource && !hasBranded) || !existsSync(iconPath)) return false;

  const iconMtime = statSync(iconPath).mtimeMs;
  const srcMtime = hasSource ? statSync(sourceExe).mtimeMs : 0;
  const destMtime = hasBranded ? statSync(brandedExe).mtimeMs : 0;
  const upToDate = hasBranded && destMtime >= iconMtime && (!hasSource || destMtime >= srcMtime);

  if (upToDate) {
    if (hasSource) {
      try { rmSync(sourceExe, { force: true }); } catch {}
    }
    try { writeFileSync(pathFile, 'Gemini-chan.exe'); } catch {}
    return true;
  }

  let rceditBin = findRceditBin(runtimeDir);
  if (!rceditBin && installRcedit) {
    spawnSync('npm.cmd install --no-audit --no-fund --no-save rcedit', { cwd: runtimeDir, shell: true, stdio: 'inherit' });
    rceditBin = findRceditBin(runtimeDir);
  }
  if (!rceditBin) return false;

  if (hasSource) {
    if (hasBranded) rmSync(brandedExe, { force: true });
    renameSync(sourceExe, brandedExe);
  }
  const res = spawnSync(rceditBin, [
    brandedExe,
    '--set-icon', iconPath,
    '--set-version-string', 'FileDescription', 'Gemini-chan',
    '--set-version-string', 'ProductName', 'Gemini-chan',
    '--set-version-string', 'InternalName', 'Gemini-chan',
    '--set-version-string', 'OriginalFilename', 'Gemini-chan.exe',
    '--set-version-string', 'CompanyName', 'Gemini-chan'
  ], { stdio: 'ignore', windowsHide: true });
  if (res.error || res.status !== 0) return false;
  writeFileSync(pathFile, 'Gemini-chan.exe');
  return true;
}

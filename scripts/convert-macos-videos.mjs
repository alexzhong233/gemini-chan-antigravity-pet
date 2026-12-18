// @author zhongzhaorui
// Converts bundled transparent VP9 WebM action clips into HEVC-with-alpha .mov
// files for macOS WKWebView playback through VideoToolbox.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const fallbackPixelFormats = ['bgra', 'ayuv'];

function findWebmVideos(directory, outputRoot, files = []) {
  if (resolve(directory) === outputRoot) return files;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'videos-macos' || resolve(full) === outputRoot) continue;
      findWebmVideos(full, outputRoot, files);
    } else if (entry.isFile() && extname(entry.name).toLowerCase() === '.webm') {
      files.push(full);
    }
  }
  return files;
}

export function convertMacosVideos({
  sourceDir = join(repoRoot, 'assets'),
  outputDir = join(repoRoot, 'assets', 'videos-macos'),
  ffmpeg = process.env.FFMPEG || 'ffmpeg',
  spawn = spawnSync,
  stdout = process.stdout,
  stderr = process.stderr,
  force = false
} = {}) {
  if (!existsSync(sourceDir)) {
    stderr.write(`Source video directory not found: ${sourceDir}\n`);
    return { converted: 0, skipped: 0, failed: 1 };
  }
  mkdirSync(outputDir, { recursive: true });
  const outputRoot = resolve(outputDir);
  const sources = findWebmVideos(sourceDir, outputRoot)
    .map(input => ({ input, rel: relative(sourceDir, input).split(sep).join('/') }))
    .sort((left, right) => left.rel.localeCompare(right.rel));
  let converted = 0;
  let skipped = 0;
  let failed = 0;
  for (const { input, rel } of sources) {
    const outputRel = rel.slice(0, rel.length - extname(rel).length) + '.mov';
    const output = join(outputDir, ...outputRel.split('/'));
    if (!force && existsSync(output) && statSync(output).mtimeMs >= statSync(input).mtimeMs) {
      skipped++;
      continue;
    }
    mkdirSync(dirname(output), { recursive: true });
    let errorText = '';
    let ok = false;
    for (const pixelFormat of fallbackPixelFormats) {
      const result = spawn(ffmpeg, [
        '-y', '-c:v', 'libvpx-vp9', '-i', input,
        '-vf', "format=rgba,lut=a='if(lt(val,20),0,val)',premultiply=inplace=1",
        '-c:v', 'hevc_videotoolbox', '-q:v', '65', '-alpha_quality', '1.0',
        '-vtag', 'hvc1', '-pix_fmt', pixelFormat, output
      ], { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
      if (!result.error && result.status === 0) {
        ok = true;
        break;
      }
      errorText = result.error?.message ?? result.stderr?.trim() ?? `ffmpeg exited with ${result.status}`;
    }
    if (!ok) {
      failed++;
      rmSync(output, { force: true });
      stderr.write(`Failed to convert ${rel}: ${errorText}\n`);
      continue;
    }
    converted++;
    stdout.write(`Converted ${rel} -> ${outputRel}\n`);
  }
  stdout.write(`macOS videos: ${converted} converted, ${skipped} up to date, ${failed} failed\n`);
  return { converted, skipped, failed };
}

try {
  if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const result = convertMacosVideos({ force: process.argv.includes('--force') });
    process.exitCode = result.failed ? 1 : 0;
  }
} catch (error) {
  process.stderr.write(`macOS video conversion failed: ${error.message}\n`);
  process.exitCode = 1;
}

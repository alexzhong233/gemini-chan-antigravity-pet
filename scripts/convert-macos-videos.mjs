// @author zhongzhaorui
// Converts bundled transparent VP9 WebM action clips into HEVC-with-alpha .mov
// files for macOS WKWebView playback through VideoToolbox.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const fallbackPixelFormats = ['bgra', 'ayuv'];

export function convertMacosVideos({
  sourceDir = join(repoRoot, 'assets', 'videos'),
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
  const sources = readdirSync(sourceDir)
    .filter(name => extname(name).toLowerCase() === '.webm')
    .sort();
  let converted = 0;
  let skipped = 0;
  let failed = 0;
  for (const name of sources) {
    const input = join(sourceDir, name);
    const output = join(outputDir, basename(name, extname(name)) + '.mov');
    if (!force && existsSync(output) && statSync(output).mtimeMs >= statSync(input).mtimeMs) {
      skipped++;
      continue;
    }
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
      stderr.write(`Failed to convert ${name}: ${errorText}\n`);
      continue;
    }
    converted++;
    stdout.write(`Converted ${name} -> ${basename(output)}\n`);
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

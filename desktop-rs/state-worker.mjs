// Headless state worker for the Tauri v2 desktop pet runtime.
// Serves the existing frontend over loopback HTTP and speaks newline-delimited
// JSON with the Rust shell on stdin/stdout.
import { createReadStream, readFileSync, statSync, watchFile } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  claimRoutineGreeting, clearAutoStartDismissed, desktopHostPath, desktopMask, desktopPidPath,
  desktopPositionKeys, desktopQuitPath, desktopRuntimeDir, desktopScales, desktopToyPath, hookStatePath,
  markAutoStartDismissed, pendingApprovalsPath, readJson, readUnifiedConfig, resetDesktopPositions,
  runtimeDataDirectory, setUnifiedConfig, unifiedConfigPath, watchUnifiedConfig, writeJson
} from '../scripts/runtime-paths.mjs';
import { listLiveConversations, sendQuickReply, startQuickChat } from '../scripts/conversation-bridge.mjs';
import {
  clearDesktopRecord, currentDesktopHost, desktopHeartbeatIntervalMs, sameDesktopInstance, watchDesktopParent
} from '../scripts/desktop-pet.mjs';
import { createCompactionTracker } from '../scripts/context-engine.mjs';
import { discoverDuetVideos } from '../scripts/duet-assets.mjs';
import { roleDuetMedia } from '../scripts/role-duet.mjs';
import { characterForConversation, characterIds } from '../scripts/character-selection.mjs';
import { getCharacter } from '../scripts/character-registry.mjs';
import { readSkinMedia } from '../scripts/asset-resolver.mjs';
import { evaluateRoutine } from '../scripts/routine.mjs';
import { contextTokenCount } from '../scripts/context-display.mjs';
import { createActionPlayback, createTokenReward, dragAction, dragInteracts } from '../desktop/action-playback.mjs';
import { loadCharacter } from '../desktop/character-loader.mjs';
import { baseSize, sidebarWidth, visibleDesktopElements } from '../desktop/layout.mjs';
import { createLogger } from '../desktop/logger.mjs';
import { characterPack, createAntigravityAdapter } from '../desktop/adapters/antigravity.mjs';
import { formatQuotaAlert, formatQuotaReport } from '../desktop/quota.mjs';
import { createDesktopQuotaPoller } from '../desktop/quota-fallback.mjs';
import {
  createConversationBubbles, createPetPokes, createSleepTaps, createToyPlay, isPetting, isWorking
} from '../sidecars/gemini_chan/interactions.mjs';
import { bubbleDurationMs, minDisplayMs } from '../desktop/quote-throttle.mjs';
import { actionLabel, languages, quotaName, t } from '../sidecars/gemini_chan/i18n.mjs';
import { createClipPlayback, oneShotMs } from '../sidecars/gemini_chan/idle.mjs';
import { completionCue, soundForAction } from '../sidecars/gemini_chan/sfx.mjs';
import { quotaEntries } from '../sidecars/gemini_chan/quota.mjs';
import { readPendingApprovals, writeApprovalDecision } from '../scripts/fork/approvals.mjs';
import { resolveApprovalOutput } from '../scripts/fork/quick-approve.mjs';
import {
  buildSharedMenuTemplate, hideSettings, menuGroups, menuSizeLabels, menuSides
} from '../desktop/menu-template.mjs';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const log = createLogger(join(dirname(unifiedConfigPath), 'desktop.log'));
const mac = process.platform === 'darwin';

// ---------------------------------------------------------------------------
// Protocol (stdin commands -> stdout replies/events/window actions)
// ---------------------------------------------------------------------------

let protocolReady = false;
let stdoutBroken = false;

function writeLine(message) {
  if (stdoutBroken) return;
  try {
    process.stdout.write(JSON.stringify(message) + '\n');
  } catch {
    stdoutBroken = true;
  }
}

process.stdout.on('error', () => { stdoutBroken = true; });

function emit(target, event, payload) {
  if (!protocolReady) return;
  writeLine({ type: 'emit', target, event, payload });
}

function windowAction(action) {
  if (!protocolReady) return;
  writeLine({ type: 'window', action });
}

let lastControlKey = '';
const visibilityShortcut = 'CommandOrControl+Shift+G';
const overlayKinds = ['character', 'quota', 'context', 'cache'];
const ringKinds = ['quota', 'context', 'cache'];

function kindFromPayload(payload, fallback = 'character') {
  const kind = typeof payload === 'string' ? payload : payload?.kind;
  return kind === 'character' || kind === 'quota' || kind === 'context' || kind === 'cache' ? kind : fallback;
}

function emitControl(force = false) {
  const visible = visibleDesktopElements(presentation, ringsRevealed, true);
  const elements = visibleDesktopElements(presentation, ringsRevealed, false);
  const control = {
    type: 'control',
    alwaysOnTop: Boolean(presentation.alwaysOnTop),
    scale: Number(presentation.scale) || 1,
    side: layoutSide === 'right' ? 'right' : 'left',
    showDockIcon: Boolean(presentation.showDockIcon),
    overlayHidden,
    showQuota: Boolean(elements.quota),
    showContext: Boolean(elements.context),
    showCache: Boolean(elements.cache),
    showQuotaRing: Boolean(presentation.showQuotaRing),
    showContextRing: Boolean(presentation.showContextRing),
    showCacheRing: Boolean(presentation.showCacheRing),
    showPet: Boolean(presentation.showPet),
    quotaRingDisplay: presentation.quotaRingDisplay,
    contextRingDisplay: presentation.contextRingDisplay,
    cacheRingDisplay: presentation.cacheRingDisplay,
    edgeInset: Number.isInteger(presentation.edgeInset) ? presentation.edgeInset : 0,
    characterPosition: presentation.characterPosition ?? null,
    quotaPosition: presentation.quotaRingPosition ?? null,
    contextPosition: presentation.contextRingPosition ?? null,
    cachePosition: presentation.cacheRingPosition ?? null,
    featherActive: Boolean(!overlayHidden && elements.character && !drag?.character && (
      toy.kind === 'feather' ||
      (current?.characterId === 'gpt' &&
        (current?.action?.id === 'idle' || current?.action?.id === 'waiting') && !toy.kind)
    )),
    visibilityShortcut
  };
  if (!protocolReady) return;
  const key = JSON.stringify(control);
  if (!force && key === lastControlKey) return;
  lastControlKey = key;
  writeLine(control);
}

// ---------------------------------------------------------------------------
// Loopback static HTTP server with Range support
// ---------------------------------------------------------------------------

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf'
};

const staticRoots = new Set(['desktop', 'assets', 'scripts', 'sidecars']);
const allowedSkinKey = /^gemini-skin:\/\/[a-z0-9_-]+\/[\w-]+\.(?:webm|png)$/i;

let rawAssets;
let serverPort = 0;
let baseUrl = '';

function isFile(path) {
  try { return statSync(path).isFile(); } catch { return false; }
}

function resolveStaticPath(pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  if (decoded.includes('\0')) return null;
  const parts = decoded.split('/').filter(Boolean);
  if (!parts.length || !staticRoots.has(parts[0])) return null;
  if (parts.some(part => part === '.' || part === '..' || part.includes('\\'))) return null;
  const full = resolve(repoRoot, ...parts);
  if (full !== repoRoot && !full.startsWith(repoRoot + sep)) return null;
  return full;
}

function parseRange(header, total) {
  if (typeof header !== 'string') return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return { invalid: true };
  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return { invalid: true };
  let start;
  let end;
  if (rawStart === '') {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === '' ? total - 1 : Math.min(total - 1, Number(rawEnd));
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= total) {
    return { invalid: true };
  }
  return { start, end };
}

function sendBuffer(req, res, buffer, contentType, headers = {}) {
  const total = buffer.length;
  const range = parseRange(req.headers.range, total);
  const baseHeaders = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    ...headers
  };
  if (range?.invalid) {
    res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}`, 'Content-Length': 0 });
    res.end();
    return;
  }
  if (range) {
    const { start, end } = range;
    const chunk = buffer.subarray(start, end + 1);
    res.writeHead(206, {
      ...baseHeaders,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': chunk.length
    });
    if (req.method === 'HEAD') res.end();
    else res.end(chunk);
    return;
  }
  res.writeHead(200, { ...baseHeaders, 'Content-Length': total });
  if (req.method === 'HEAD') res.end();
  else res.end(buffer);
}

function serveStaticFile(req, res, filePath) {
  let stat;
  try { stat = statSync(filePath); } catch { return false; }
  if (!stat.isFile()) return false;
  if (extname(filePath).toLowerCase() === '.html') {
    let html;
    try { html = readFileSync(filePath, 'utf8'); } catch { return false; }
    if (!/connect-src\s/i.test(html)) {
      html = html.replace(
        /(<meta\s+http-equiv=(["'])Content-Security-Policy\2\s+content=(["']))([\s\S]*?)\3/i,
        (_m, open, _q1, q2, content) => {
          const base = content.trimEnd();
          const sepStr = base.endsWith(';') ? '' : ';';
          return `${open}${base}${sepStr} connect-src 'self' ipc: http://ipc.localhost https://ipc.localhost;${q2}`;
        }
      );
    }
    sendBuffer(req, res, Buffer.from(html, 'utf8'), mimeTypes['.html']);
    return true;
  }
  const total = stat.size;
  const range = parseRange(req.headers.range, total);
  const contentType = mimeTypes[extname(filePath).toLowerCase()] ?? 'application/octet-stream';
  const headers = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store'
  };
  if (range?.invalid) {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${total}`, 'Content-Length': 0 });
    res.end();
    return true;
  }
  if (range) {
    const { start, end } = range;
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': end - start + 1
    });
    if (req.method === 'HEAD') {
      res.end();
      return true;
    }
    const stream = createReadStream(filePath, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    return true;
  }
  res.writeHead(200, { ...headers, 'Content-Length': total });
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  const stream = createReadStream(filePath);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
  return true;
}

function serveSkin(req, res, pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return false; }
  const rest = decoded.slice('/skin/'.length);
  const key = 'gemini-skin://' + rest;
  if (!allowedSkinKey.test(key)) return false;
  const descriptor = rawAssets?.staticRoutes?.get(key);
  if (!descriptor) return false;
  let buffer;
  try { buffer = readSkinMedia(descriptor); } catch { return false; }
  sendBuffer(req, res, buffer, rest.endsWith('.webm') ? 'video/webm' : 'image/png');
  return true;
}

const server = createServer((req, res) => {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Length': 0 });
      res.end();
      return;
    }
    let pathname;
    try { pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname; } catch {
      res.writeHead(400, { 'Content-Length': 0 });
      res.end();
      return;
    }
    if (pathname.startsWith('/skin/')) {
      if (!serveSkin(req, res, pathname)) {
        res.writeHead(404, { 'Content-Length': 0 });
        res.end();
      }
      return;
    }
    if (pathname.startsWith('/videos-macos/')) {
      let rel;
      try { rel = decodeURIComponent(pathname.slice('/videos-macos/'.length)); } catch { rel = ''; }
      const parts = rel.split('/');
      if (rel && !rel.includes('\0') && !rel.includes('\\') &&
          parts.every(part => part && part !== '.' && part !== '..') &&
          /\.mov$/i.test(parts.at(-1))) {
        for (const root of [join(desktopRuntimeDir, 'rust', 'videos-macos'), join(runtimeDataDirectory, 'videos-macos')]) {
          const target = resolve(root, ...parts);
          if ((target === root || target.startsWith(root + sep)) && serveStaticFile(req, res, target)) {
            return;
          }
        }
      }
      res.writeHead(404, { 'Content-Length': 0 });
      res.end();
      return;
    }
    const filePath = resolveStaticPath(pathname);
    if (!filePath || !serveStaticFile(req, res, filePath)) {
      res.writeHead(404, { 'Content-Length': 0 });
      res.end();
    }
  } catch (error) {
    log('Static server request failed', error);
    try { res.writeHead(500, { 'Content-Length': 0 }); res.end(); } catch {}
  }
});

function startServer() {
  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Could not determine loopback port'));
        return;
      }
      serverPort = address.port;
      baseUrl = `http://127.0.0.1:${serverPort}`;
      resolvePromise(serverPort);
    });
  });
}

function macosVideoAssetRel(value) {
  if (value.startsWith('/assets/')) {
    let pathname;
    try { pathname = decodeURIComponent(value.split(/[?#]/)[0]); } catch { return null; }
    return pathname.startsWith('/assets/') ? pathname.slice('/assets/'.length) : null;
  }
  if (value.startsWith('gemini-skin://')) {
    let rest;
    try { rest = decodeURIComponent(value.slice('gemini-skin://'.length)); } catch { return null; }
    const [characterId, pack, file, ...extra] = rest.split('/');
    if (!characterId || !pack || !file || extra.length) return null;
    return `skins/${pack}/${file}`;
  }
  if (value.startsWith('file://')) {
    try {
      const filePath = fileURLToPath(value);
      const assetsRoot = join(repoRoot, 'assets');
      const rel = relative(assetsRoot, filePath);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
      return rel.split(sep).join('/');
    } catch { return null; }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      const pathname = decodeURIComponent(new URL(value).pathname);
      if (pathname.startsWith('/assets/')) return pathname.slice('/assets/'.length);
    } catch {}
  }
  return null;
}

function findMacosVideo(rel) {
  if (!rel || rel.includes('\0') || rel.includes('\\') || !/\.webm$/i.test(rel)) return null;
  const parts = rel.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return null;
  const movRel = rel.slice(0, -5) + '.mov';
  const roots = [
    [join(desktopRuntimeDir, 'rust', 'videos-macos'), '/videos-macos/'],
    [join(runtimeDataDirectory, 'videos-macos'), '/videos-macos/'],
    [join(repoRoot, 'assets', 'videos-macos'), '/assets/videos-macos/']
  ];
  for (const [root, prefix] of roots) {
    const target = resolve(root, ...movRel.split('/'));
    if (target !== root && target.startsWith(root + sep) && isFile(target)) {
      return `${baseUrl}${prefix}${movRel}`;
    }
  }
  // Legacy flat conversion output only ever mapped top-level assets/videos/<name>.webm.
  const top = /^videos\/([\w-]+)\.webm$/i.exec(rel);
  if (top) {
    const flat = top[1] + '.mov';
    for (const [root, prefix] of roots) {
      if (isFile(join(root, flat))) return `${baseUrl}${prefix}${flat}`;
    }
  }
  return null;
}

function resolveMacosVideoUrl(value) {
  if (process.platform !== 'darwin' || typeof value !== 'string' || !value.toLowerCase().includes('.webm')) {
    return value;
  }
  const rel = macosVideoAssetRel(value);
  if (!rel) return value;
  return findMacosVideo(rel) ?? value;
}

// Rewrite file:// and gemini-skin:// asset URLs into loopback HTTP URLs.
function rewriteUrl(value) {
  if (typeof value !== 'string') return value;
  const macVideo = resolveMacosVideoUrl(value);
  if (macVideo !== value) return macVideo;
  if (value.startsWith('gemini-skin://')) {
    return `${baseUrl}/skin/${value.slice('gemini-skin://'.length)}`;
  }
  if (value.startsWith('file://')) {
    try {
      const filePath = fileURLToPath(value);
      const rel = relative(repoRoot, filePath);
      if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
        return `${baseUrl}/${rel.split(sep).join('/')}`;
      }
    } catch {}
  }
  if (value.startsWith('/assets/') || value.startsWith('/desktop/') ||
      value.startsWith('/scripts/') || value.startsWith('/sidecars/')) {
    return baseUrl + value;
  }
  return value;
}

function rewriteAction(action) {
  const next = { ...action };
  if (next.video) next.video = rewriteUrl(next.video);
  if (Array.isArray(next.frames)) next.frames = next.frames.map(rewriteUrl);
  if (next.spriteSheet?.file) {
    next.spriteSheet = { ...next.spriteSheet, file: rewriteUrl(next.spriteSheet.file) };
  }
  return next;
}

function rewriteAssets(raw) {
  return {
    ...raw,
    actions: raw.actions.map(rewriteAction),
    variants: (raw.variants ?? []).map(rewriteAction),
    fallbackFrame: rewriteUrl(raw.fallbackFrame)
  };
}

// ---------------------------------------------------------------------------
// Runtime state (ported from desktop/main.mjs, headless single-character)
// ---------------------------------------------------------------------------

let presentation = readUnifiedConfig();
const loadedCharacters = new Map();
function loadPack(id) {
  if (!loadedCharacters.has(id)) loadedCharacters.set(id,
    loadCharacter({ ...characterPack, characterId: id, skin: presentation[getCharacter(id).skinKey] }, log));
  return loadedCharacters.get(id);
}
let character = loadPack(characterForConversation(presentation).id);
let duetMedia = {};
let combinedDuets = {};
rawAssets = character;
let displayAssets;
let actions = new Map([...character.actions, ...(character.variants ?? [])].map(action => [action.id, action]));
const actionIds = new Set(actions.keys());
const source = createAntigravityAdapter(character);
const quotaPoller = createDesktopQuotaPoller();
const settings = {
  lockAction: !presentation.autoMode,
  pinned: presentation.autoMode ? null : presentation.pinned ?? source.idleAction,
  alwaysOnTop: presentation.alwaysOnTop,
  quietBubbles: presentation.quietBubbles,
  showBubble: presentation.showBubble
};
let quotaSelection = presentation.quotaSelection;
let configMonitor;
let lastToyRequest;
let lastCompletion;
const playback = createActionPlayback(settings, Date.now, { actions: character.actions });
const conversationBubbles = createConversationBubbles((greetingDateKey, scene) =>
  claimRoutineGreeting('desktop', greetingDateKey, scene));
let visibleConversation;
const petPokes = createPetPokes();
const clips = createClipPlayback();
let actionSelectionRevision = 0;
const toy = createToyPlay();
const sleepTaps = createSleepTaps();
const trackCompaction = createCompactionTracker();
const tokenReward = createTokenReward();
let compactionUntil = 0;
let finishedReset;
let finishedError;
let pendingFeeding = false;
let compaction;
let layoutSide = presentation.side;
let windowScale = presentation.scale;
let overlayHidden = false;
let lastHiddenUpdate = 0;
let ringsRevealed = false;
let nearEdge = false;
let drag;
let patCount = 0;
let sleepyTapCount = 0;
let current;
let currentQuote;
let quoteId = 0;
let quoteReadyAt = 0;
let quotaRowsKey;
let quotaRows;
let lastPeriodicUpdate = 0;
let windowsReady = false;
let systemPaused = false;
let hubUpdating = false;
let hubUpdateQueued = false;
let lastHubStateKey = '';
let lastStackStateKey = '';
let hubFocusSeq = 0;
let hubFocusState = {};
let hubVisible = false;
let stackVisible = false;
let stackRevealed = false;
let hubOpenedAt = 0;
const seenApprovalIds = new Set();
const transcriptCache = new Map();
let exiting = false;
let shutdownDone = false;
let lastReportKind = null;
const ringLayouts = new Map();
const ringGeometries = new Map();
const lastVisibleState = { character: false, quota: false, context: false, cache: false };

function ringLayoutFor(kind) {
  const current = ringLayouts.get(kind);
  if (current && Number.isFinite(current.x) && Number.isFinite(current.y)) return current;
  const geometry = ringGeometries.get(kind);
  if (geometry?.ring && Number.isFinite(geometry.ring.x) && Number.isFinite(geometry.ring.y)) {
    ringLayouts.set(kind, geometry.ring);
    return geometry.ring;
  }
  const fallback = { x: 170, y: 212 };
  ringLayouts.set(kind, fallback);
  return fallback;
}

function emitRingLayout(kind) {
  if (!ringKinds.includes(kind)) return;
  emit(kind, 'pet:ring-layout', ringLayoutFor(kind));
}

function updateRingGeometry(payload) {
  const kind = payload?.kind;
  if (!ringKinds.includes(kind)) return;
  ringGeometries.set(kind, payload);
  if (payload?.ring && Number.isFinite(payload.ring.x) && Number.isFinite(payload.ring.y)) {
    ringLayouts.set(kind, { x: payload.ring.x, y: payload.ring.y });
    emit(kind, 'pet:ring-layout', ringLayouts.get(kind));
  }
}

function syncVisibilityState() {
  if (!windowsReady) return;
  const visible = visibleDesktopElements(presentation, ringsRevealed, overlayHidden);
  for (const kind of overlayKinds) {
    const show = Boolean(visible[kind]);
    const was = lastVisibleState[kind];
    if (show && !was) {
      emit(kind, 'pet:update', { ...stateFor(kind), overlayRestored: true });
      if (kind !== 'character') emitRingLayout(kind);
      emit(kind, 'pet:measure', null);
    } else if (!show && was) {
      emit(kind, 'pet:dismiss-report', null);
      if (lastReportKind === kind) lastReportKind = null;
    }
    lastVisibleState[kind] = show;
  }
}

function broadcastStateUpdate() {
  if (!windowsReady) return;
  for (const kind of overlayKinds) {
    emit(kind, 'pet:update', stateFor(kind));
    if (kind !== 'character') emitRingLayout(kind);
  }
}

let heartbeatTimer;
let quitTimer;
let updateTimer;
let hubPollTimer;
let stopWatchdog;
let toyWatcher;
let approvalWatcher;
let hookWatcher;
let extraQuitPath = join(dirname(desktopPidPath), 'desktop-pet.quit');

const instance = {
  pid: Number(process.env.GEMINI_CHAN_RS_PID) || process.pid,
  startedAt: Date.now()
};

const petWindowVisible = () => windowsReady && !overlayHidden && presentation.showPet;

function publishDesktopStatus() {
  try { clearAutoStartDismissed(); } catch {}
  const heartbeat = () => {
    try {
      writeJson(desktopPidPath, { ...instance, heartbeatAt: Date.now() });
    } catch (error) {
      log('Could not publish desktop pet status', error);
    }
  };
  heartbeat();
  heartbeatTimer = setInterval(heartbeat, desktopHeartbeatIntervalMs);
  quitTimer = setInterval(() => {
    if (sameDesktopInstance(readJson(desktopQuitPath), instance) ||
        sameDesktopInstance(readJson(extraQuitPath), instance)) {
      quitNow();
    }
  }, 200);
  process.once('exit', () => {
    clearDesktopRecord(desktopPidPath, instance);
    clearDesktopRecord(desktopQuitPath, instance);
    clearDesktopRecord(extraQuitPath, instance);
  });
}

function quitNow() {
  if (exiting) return;
  exiting = true;
  windowAction('quit');
  setTimeout(() => shutdown(0), 50);
}

function quitByUser() {
  try {
    const hostPid = currentDesktopHost(process.env.GEMINI_CHAN_HOST_PID);
    if (hostPid) markAutoStartDismissed(hostPid);
  } catch {}
  quitNow();
}

function setSystemPaused(paused) {
  if (systemPaused === paused || exiting) return;
  systemPaused = paused;
  if (!windowsReady) return;
  if (!paused) update();
  broadcastStateUpdate();
  emitControl(true);
}

function hasClickRings(config) {
  return config.showPet && (config.showQuotaRing && config.quotaRingDisplay === 'click' ||
    config.showContextRing && config.contextRingDisplay === 'click' ||
    config.showCacheRing && config.cacheRingDisplay === 'click');
}

function stateFor(kind) {
  const visible = visibleDesktopElements(presentation, ringsRevealed, overlayHidden);
  return {
    ...current,
    showPet: kind === 'character' && presentation.showPet,
    showQuotaRing: kind === 'quota' && presentation.showQuotaRing,
    showContext: kind === 'context' && presentation.showContextRing,
    showCache: kind === 'cache' && presentation.showCacheRing,
    showCompactionOnPet: kind === 'character' && !visible.context,
    hasClickRings: hasClickRings(presentation),
    systemPaused
  };
}

function sendQuote(quote) {
  if (!presentation.showPet || !quote?.text) return;
  const now = Date.now();
  if (!quote.interactive && (!presentation.showBubble || now < quoteReadyAt)) return;
  quoteReadyAt = now + minDisplayMs;
  currentQuote = { ...quote, id: ++quoteId, expiresAt: now + bubbleDurationMs };
  emit('character', 'pet:quote', currentQuote);
}

function playSound(scene) {
  if (!presentation.sfxEnabled) return;
  if (!petWindowVisible()) return;
  emit('character', 'pet:chime', scene);
}

function syncConfig(force) {
  const previous = presentation;
  presentation = configMonitor?.read(force) ?? readUnifiedConfig();
  if (previous === presentation) return;
  lastControlKey = '';
  if (!desktopMask(presentation)) {
    quitNow();
    return;
  }
  if (previous.language !== presentation.language || !presentation.showPet ||
      (!presentation.showBubble && !currentQuote?.interactive)) currentQuote = undefined;
  if (previous.showPet && !presentation.showPet) toy.select(null);
  if (previous.showPet !== presentation.showPet || hasClickRings(previous) !== hasClickRings(presentation)) {
    ringsRevealed = false;
  }
  layoutSide = presentation.side;
  windowScale = presentation.scale;
  if (previous.autoMode !== presentation.autoMode || previous.pinned !== presentation.pinned) {
    actionSelectionRevision++;
    clips.cancel(Date.now());
    playback.setLocked(!presentation.autoMode);
    playback.select(presentation.autoMode ? null : presentation.pinned ?? source.idleAction);
  }
  if (settings.alwaysOnTop !== presentation.alwaysOnTop) settings.alwaysOnTop = presentation.alwaysOnTop;
  if (previous.hubPillDisplay !== presentation.hubPillDisplay) {
    stackRevealed = false;
    void refreshHub({ allowAutoPopup: false });
  }
  if (previous.showDockIcon !== presentation.showDockIcon) {
    // Dock/taskbar visibility is managed by the Rust shell on startup.
  }
  settings.showBubble = presentation.showBubble;
  settings.quietBubbles = presentation.quietBubbles;
  quotaSelection = presentation.quotaSelection;
}

function closeHub() {
  if (!hubVisible) return;
  hubVisible = false;
  lastHubStateKey = '';
  windowAction('close-hub');
  if (!exiting) update();
}

function closeStack() {
  if (!stackVisible) return;
  stackVisible = false;
  lastStackStateKey = '';
  windowAction('close-stack');
  if (!exiting) update();
}

function shouldShowStack(payload) {
  if (overlayHidden || !petWindowVisible() || !payload) return false;
  if (presentation.hubPillDisplay === 'hidden') return false;
  if (payload.waitingCount > 0) return true;
  if (presentation.hubPillDisplay === 'always') return payload.runningCount > 0 || stackRevealed;
  return stackRevealed;
}

function showStack(payload) {
  if (exiting) return;
  if (!stackVisible) {
    stackVisible = true;
    lastStackStateKey = '';
    windowAction('open-stack');
  }
  const stateKey = JSON.stringify(payload);
  if (stateKey !== lastStackStateKey) {
    lastStackStateKey = stateKey;
    emit('stack', 'stack:update', payload);
  }
}

async function buildHubPayload() {
  const live = await listLiveConversations({ transcriptCache });
  return {
    ...live,
    language: presentation.language,
    quickApproveEnabled: presentation.quickApproveEnabled
  };
}

async function refreshHub({ allowAutoPopup = true } = {}) {
  if (exiting) return null;
  const needsLive = hubVisible || stackVisible || stackRevealed ||
    (!overlayHidden && petWindowVisible() && presentation.hubPillDisplay === 'always');
  if (!needsLive) {
    if (!presentation.quickApproveEnabled || overlayHidden) return null;
    if (readPendingApprovals(pendingApprovalsPath).length === 0) return null;
  }
  if (hubUpdating) {
    hubUpdateQueued = true;
    return null;
  }
  hubUpdating = true;
  try {
    const payload = await buildHubPayload();
    const newApprovals = payload.pendingApprovals.filter(item => !seenApprovalIds.has(item.id));
    for (const item of newApprovals) seenApprovalIds.add(item.id);
    for (const id of [...seenApprovalIds]) {
      if (!payload.pendingApprovals.some(item => item.id === id)) seenApprovalIds.delete(id);
    }
    if (allowAutoPopup && newApprovals.length > 0 && presentation.quickApproveEnabled && !overlayHidden) {
      if (presentation.hubPillDisplay !== 'hidden') showStack(payload);
      else await openHub({ focus: false });
      playSound('bell');
    }
    if (shouldShowStack(payload)) {
      showStack(payload);
    } else if (stackVisible) {
      closeStack();
    }
    if (hubVisible) {
      const fullPayload = { ...payload, ...hubFocusState };
      const stateKey = JSON.stringify(fullPayload);
      if (stateKey !== lastHubStateKey) {
        lastHubStateKey = stateKey;
        emit('hub', 'hub:update', fullPayload);
      }
    }
    return payload;
  } finally {
    hubUpdating = false;
    if (hubUpdateQueued) {
      hubUpdateQueued = false;
      void refreshHub({ allowAutoPopup });
    }
  }
}

async function openHub({ focus = true, conversationId, tab } = {}) {
  if (exiting) return;
  stackRevealed = false;
  if (stackVisible) closeStack();
  if (!hubVisible) {
    hubVisible = true;
    lastHubStateKey = '';
    windowAction('open-hub');
  }
  const payload = await buildHubPayload();
  if (exiting) return;
  hubFocusState = {
    focusRequestId: ++hubFocusSeq,
    ...(conversationId ? { focusConversationId: conversationId } : {}),
    ...(tab ? { focusTab: tab } : {})
  };
  const fullPayload = { ...payload, ...hubFocusState };
  lastHubStateKey = JSON.stringify(fullPayload);
  emit('hub', 'hub:update', fullPayload);
  hubOpenedAt = Date.now();
  update();
  void focus;
}

async function toggleHub() {
  if (hubVisible) closeHub();
  else await openHub({ focus: true });
}

function syncToy() {
  const request = readJson(desktopToyPath);
  if (!request?.id || request.id === lastToyRequest) return;
  lastToyRequest = request.id;
  if (Date.now() - request.requestedAt >= 10_000 ||
      ![null, 'feather', 'yarn'].includes(request.kind) ||
      (request.kind && !presentation.showPet)) return;
  toy.select(request.kind);
  if (request.kind && clips.active?.routineAmbient) clips.cancel(Date.now());
  playback.interrupt();
  source.interact();
}

function update({ interactive = false, forceConfig = false } = {}) {
  if (exiting) return;
  const at = Date.now();
  if (overlayHidden && !interactive && !forceConfig && at - lastHiddenUpdate < 2000) return;
  lastHiddenUpdate = at;
  syncConfig(forceConfig);
  if (exiting) return;
  if (!desktopMask(presentation)) {
    quitNow();
    return;
  }
  syncToy();
  const { showPet, showQuotaRing, showContextRing: showContext, showCacheRing: showCache, language, sfxEnabled, contextRingMode, ignoreReducedMotion } = presentation;
  const now = Date.now();
  const routine = evaluateRoutine(new Date(now));
  clips.expire(now);
  let characterEvidence;
  const snapshot = source.snapshot(false, quotaSelection, true, Boolean(clips.active),
    (context, hook, conversationId) => {
      if (drag?.character || (clips.active && presentation.characterMode === 'auto' &&
          conversationId === visibleConversation)) return character;
      const selected = characterForConversation(presentation, context, hook, conversationId);
      characterEvidence = selected.reason;
      const pack = loadPack(selected.id);
      if (pack !== character) {
        clips.cancel(now);
        playback.interrupt();
        sleepTaps.reset();
        currentQuote = undefined;
        actionSelectionRevision++;
        character = pack;
      }
      return pack;
    });
  const nextRawAssets = clips.active ? rawAssets :
    character.assetsFor(presentation[getCharacter(character.characterId).skinKey], routine);
  if (nextRawAssets !== rawAssets || !displayAssets) {
    const changed = nextRawAssets !== rawAssets || !displayAssets;
    rawAssets = nextRawAssets;
    displayAssets = rewriteAssets(rawAssets);
    if (changed) {
      actions = new Map([...displayAssets.actions, ...displayAssets.variants].map(action => [action.id, action]));
      actionIds.clear();
      for (const id of actions.keys()) actionIds.add(id);
      source.setActions(displayAssets.actions, displayAssets.variants);
      playback.setActions(displayAssets.actions);
    }
  }
  const compressed = trackCompaction(snapshot.context);
  if (snapshot.conversationId !== visibleConversation) {
    pendingFeeding = false;
    visibleConversation = snapshot.conversationId;
    sleepTaps.reset();
    petPokes.reset();
    lastCompletion = undefined;
  }
  if (compaction && compaction.id !== snapshot.context?.conversationId) {
    compaction = undefined;
    compactionUntil = 0;
  }
  if (compressed && petWindowVisible()) {
    compaction = compressed;
    compactionUntil = now + oneShotMs;
    playSound('compaction');
    if (showPet && settings.showBubble) {
      sendQuote({
        text: '-' + contextTokenCount(compressed.savedTokens) + ' ' + t(language, 'CTX') + ' ✦',
        style: 'thought'
      });
    }
  }
  const error = snapshot.state === 'error';
  const canPlay = showPet && petWindowVisible() && !(drag?.character && drag.moving);
  const canFeed = canPlay && !settings.lockAction && !playback.selected;
  if (tokenReward(snapshot) && canFeed) pendingFeeding = true;
  if (error) {
    pendingFeeding = false;
    petPokes.reset();
  }
  if (pendingFeeding && canFeed && !clips.active && !snapshot.hookOneShotToken) {
    playback.select('eat_tokens', { oneShot: true });
    pendingFeeding = false;
  }
  const consumed = snapshot.state === 'reset_hype' && snapshot.resetUntil === finishedReset ||
    error && snapshot.errorUntil === finishedError;
  const normalState = consumed ? { ...snapshot, state: 'idle', pose: 'idle' } : snapshot;
  let normal = playback.resolve(normalState, {
    canIdle: canPlay && !toy.kind, nearEdge, routine,
    allowSleepEdge: !clips.active && !petPokes.resolve(snapshot.work, now)
  });
  if (normal === 'sleeping' && snapshot.work) normal = snapshot.pose;
  const work = snapshot.work || (playback.selected && isWorking(normal) ? normal : null);
  const poke = petPokes.resolve(work, now);
  const toyEligible = !work && !poke && !playback.selected && normal === 'idle' && normalState.state === 'idle';
  const playingToy = toy.playbackToken !== undefined && clips.active?.key === toy.playbackToken;
  const toyAction = playingToy ? clips.active.id : toy.resolve(toyEligible ? 'idle' : 'busy', now);
  let candidate;
  if (canPlay && error && !consumed && (!settings.lockAction || clips.active)) {
    const until = snapshot.errorUntil;
    candidate = { id: 'error', key: 'error:' + until, complete: () => { finishedError = until; } };
  } else if (canPlay && !error) {
    if (poke) {
      candidate = { id: poke.id, key: poke.token, interactive: true, complete: () => petPokes.finish(poke.token) };
    } else if (toyAction) {
      const token = toy.playbackToken;
      candidate = { id: toyAction, key: token, interactive: true, complete: at => toy.finish(token, at) };
    } else if (playback.oneShotToken !== undefined) {
      const token = playback.oneShotToken;
      const sleepEdge = token === playback.sleepEdgeToken;
      candidate = { id: normal, key: token, sleepEdge, routineAmbient: token === playback.ambientToken,
        ambientVideo: token === playback.ambientVideoToken, complete: () => {
          if (!sleepEdge && !playback.finishOneShot(token)) source.finishOneShot(token);
        } };
    } else if (normal === 'reset_hype' && snapshot.resetUntil > now && !playback.selected) {
      const reset = snapshot.resetUntil;
      candidate = { id: normal, key: 'reset:' + reset, complete: () => { finishedReset = reset; } };
    } else if (now < compactionUntil && !playback.selected && normal !== 'sleeping') {
      const celebration = compaction;
      candidate = { id: 'magic', key: celebration, complete: () => {
        if (compaction === celebration) compactionUntil = 0;
      } };
    }
  }
  const previousClip = clips.active;
  const clip = clips.resolve(candidate, now, {
    interrupt: candidate?.id === 'error' && previousClip?.key !== candidate.key ||
      drag?.character && drag.moving ||
      candidate?.interactive && previousClip?.key !== candidate.key ||
      previousClip?.routineAmbient && (settings.lockAction || normal === 'reset_hype') ||
      previousClip?.sleepEdge && (snapshot.hasActiveWork || snapshot.recovering || playback.selected || settings.lockAction ||
        snapshot.hookOneShotToken || normal === 'reset_hype')
  });
  if (clip && clip !== previousClip) source.coverPose();
  const toyState = toyEligible && !clip ? 'idle' : 'busy';
  const id = dragAction(drag, clip?.id ?? (candidate?.id === normal ? 'idle' : normal));
  const normalAction = actions.get(id) ?? actions.get(source.idleAction) ?? displayAssets.actions[0];
  const action = clip?.ambientVideo && normalAction.playbackRate !== undefined
    ? (clip.playbackAction ??= { ...normalAction, playbackRate: 1 }) : normalAction;
  const rows = formatQuotaReport(snapshot.quota);
  const rowsKey = JSON.stringify(rows);
  if (rowsKey !== quotaRowsKey) {
    quotaRowsKey = rowsKey;
    quotaRows = rows;
  }
  const next = {
    action, characterId: displayAssets.characterId, activeSkinId: displayAssets.activeSkinId,
    availableSkins: displayAssets.availableSkins,
    characterMode: presentation.characterMode, characterEvidence,
    claudeSkin: presentation.claudeSkin, gptSkin: presentation.gptSkin,
    showAllModelQuotas: presentation.showAllModelQuotas,
    roleDuetMedia: duetMedia, combinedDuets,
    duetChildConversation: snapshot.duetChildConversation, parallelDuet: snapshot.parallelDuet,
    exhaustedDuetFamilies: snapshot.exhaustedDuetFamilies,
    duetInferredConversation: snapshot.duetInferredConversation, duetInferredWork: snapshot.duetInferredWork,
    fallbackFrame: displayAssets.fallbackFrame, side: layoutSide, conversationId: visibleConversation,
    showBubble: settings.showBubble, showPet, showQuotaRing, language, sfxEnabled, ignoreReducedMotion, patCount,
    sleepyTapCount, compaction, quotaRingDisplay: presentation.quotaRingDisplay,
    contextRingDisplay: presentation.contextRingDisplay, cacheRingDisplay: presentation.cacheRingDisplay, playbackToken: clip?.token,
    immediateAction: clip?.interactive === true, actionSelectionRevision,
    quotaFraction: snapshot.primaryPool?.fraction, quotaResetTime: snapshot.primaryPool?.resetTime,
    quotaSelection,
    quotaLabel: snapshot.primaryPool?.name ?? quotaEntries.find(entry => entry.id === quotaSelection)?.name,
    quotaRows,
    weeklyQuotaSegmentMode: presentation.weeklyQuotaSegmentMode,
    weeklyQuotaDays: presentation.weeklyQuotaDays,
    weeklyQuotaSegments: presentation.weeklyQuotaSegments,
    showContext, showCache, contextRingMode, context: (showContext || showCache) ? snapshot.context : null,
    toy: showPet && !drag?.character && (toyEligible || playingToy && !error) ? toy.kind : null,
    toyBurst: toy.burst
  };
  if (!current || Object.keys(next).some(key => current[key] !== next[key])) {
    if (!current || current.activeSkinId !== next.activeSkinId ||
        current.action?.video !== next.action?.video) {
      log('desktop action for renderer', {
        skin: next.activeSkinId, action: next.action?.id, video: next.action?.video ?? null
      });
    }
    current = next;
    broadcastStateUpdate();
  }
  const completion = completionCue(snapshot.state, snapshot.state === 'reset_hype'
    ? snapshot.resetUntil : snapshot.eventId, !!snapshot.hookOneShotToken);
  if (lastCompletion !== undefined && completion && completion !== lastCompletion) playSound('done');
  lastCompletion = completion;
  if (petWindowVisible()) {
    const feeding = id === 'eat_tokens' && next.playbackToken !== undefined;
    const announcement = conversationBubbles(visibleConversation).nextEvent({
      ...snapshot, routine, work: work || snapshot.hasActiveWork, autoMode: !settings.lockAction,
      quotaLabel: next.quotaLabel && quotaName(language, next.quotaLabel),
      availableActionIds: actionIds,
      quotaAlert: formatQuotaAlert(language, snapshot.quotaAlert),
      idleEligible: !drag?.character && !toy.kind && !playback.selected && !clip && !isPetting(normal)
    }, now, settings.quietBubbles, {
      enabled: next.showPet && next.showBubble,
      ready: !feeding && !poke?.token && !interactive && now >= quoteReadyAt
    });
    if (announcement) {
      const eventAction = actions.get(announcement.id);
      const text = announcement.text ?? source.pickQuote(announcement.id, announcement.ambient, language);
      if (text) {
        sendQuote({
          text: announcement.prefix ? announcement.prefix + ' · ' + text : text,
          style: eventAction?.bubbleStyle
        });
      }
    }
  }
  syncVisibilityState();
  emitControl();
  return { ...snapshot, work, toyState };
}

function selectToy(kind) {
  if (kind && !presentation.showPet) return;
  toy.select(kind);
  if (kind && clips.active?.routineAmbient) clips.cancel(Date.now());
  playback.interrupt();
  source.interact();
  lastControlKey = '';
  update();
}

function selectAction(id) {
  if (actions.get(id)?.oneShot !== true && (id === null || settings.lockAction)) {
    if (!setUnifiedConfig({ autoMode: id === null, pinned: id })) return;
  }
  clips.cancel(Date.now());
  actionSelectionRevision++;
  petPokes.reset();
  playback.select(id, { oneShot: actions.get(id)?.oneShot });
  source.interact();
  lastControlKey = '';
  update({ forceConfig: true });
  const sound = soundForAction(id);
  if (sound) playSound(sound);
}

function changePresentation(key, value) {
  try {
    if (!setUnifiedConfig({ [key]: value })) return;
    const config = readUnifiedConfig();
    if (!desktopMask(config)) writeJson(extraQuitPath, instance);
    update({ forceConfig: true });
    if (key === 'sfxEnabled' && value) playSound('pet');
  } catch (error) {
    log('Could not save shared preferences', error);
  }
}

function toggleVisibility() {
  overlayHidden = !overlayHidden;
  lastHiddenUpdate = 0;
  if (overlayHidden) {
    if (stackVisible) closeStack();
    if (hubVisible) closeHub();
  }
  update();
}

function resetPositions() {
  if (drag || !resetDesktopPositions()) return;
  ringLayouts.clear();
  ringGeometries.clear();
  lastControlKey = '';
  update({ forceConfig: true });
}

function hideElement(kind) {
  const setting = hideSettings[kind]?.[1];
  if (setting) changePresentation(setting, false);
}

function buildMenuTemplate(kind) {
  const selected = actions.get(playback.selected)?.mediaId ?? playback.selected;
  return buildSharedMenuTemplate({
    kind,
    prefs: presentation,
    language: presentation.language,
    mac,
    selected,
    lockAction: settings.lockAction,
    actions: displayAssets?.actions ?? rawAssets?.actions ?? character.actions,
    availableSkins: displayAssets?.availableSkins ?? rawAssets?.availableSkins ?? character.availableSkins ?? [],
    followLabel: source.followLabel,
    toyKind: toy.kind,
    overlayHidden,
    visibilityShortcut,
    characterId: displayAssets?.characterId ?? rawAssets?.characterId ?? character.characterId ?? 'gemini',
    characterName: character.name,
    skinKey: getCharacter(displayAssets?.characterId ?? rawAssets?.characterId ?? character.characterId ?? 'gemini').skinKey
  });
}

function describeMenuState() {
  const currentAssets = displayAssets ?? rawAssets ?? character;
  const currentId = currentAssets.characterId ?? character.characterId ?? 'gemini';
  return {
    language: presentation.language,
    autoMode: presentation.autoMode,
    pinned: presentation.pinned,
    characterId: currentId,
    characterName: character.name,
    characterMode: presentation.characterMode,
    defaultCharacter: presentation.defaultCharacter,
    claudeSkin: presentation.claudeSkin,
    gptSkin: presentation.gptSkin,
    showAllModelQuotas: presentation.showAllModelQuotas,
    showPet: presentation.showPet,
    alwaysOnTop: presentation.alwaysOnTop,
    showDockIcon: presentation.showDockIcon,
    showQuotaRing: presentation.showQuotaRing,
    showContextRing: presentation.showContextRing,
    hubPillDisplay: presentation.hubPillDisplay,
    quickApproveEnabled: presentation.quickApproveEnabled,
    quotaSelection,
    side: layoutSide,
    scale: windowScale,
    overlayHidden,
    selectedAction: playback.selected,
    toy: toy.kind,
    actions: (currentAssets.actions ?? []).map(({ id, label, group, icon, oneShot, mediaId }) => ({
      id, label, group, icon, oneShot: oneShot === true, mediaId
    })),
    actionGroups: menuGroups,
    sizes: menuSizeLabels,
    scales: desktopScales,
    languages,
    quotaEntries: quotaEntries.map(({ id, name }) => ({ id, name: quotaName(presentation.language, name) })),
    availableSkins: currentAssets.availableSkins ?? character.availableSkins,
    sidebarWidth,
    baseSize,
    actionLabel: action => actionLabel(presentation.language, action)
  };
}

// ---------------------------------------------------------------------------
// Channel handlers
// ---------------------------------------------------------------------------

function handleHeadpat() {
  const snapshot = update({ interactive: true });
  if (!snapshot || !presentation.showPet) return;
  if (hasClickRings(presentation)) {
    ringsRevealed = !ringsRevealed;
    syncVisibilityState();
  }
  if (current?.action.id === 'sleeping' && !sleepTaps.tap(Date.now())) {
    sleepyTapCount++;
    update({ interactive: true });
    sendQuote({ text: source.pickQuote('sleeping', false, presentation.language), style: 'thought', interactive: true, dream: true });
    return;
  }
  source.interact();
  const language = presentation.language;
  const reaction = petPokes.react(snapshot.work, Date.now(), language, actionIds);
  if (!reaction) return;
  if (!isPetting(reaction.id)) {
    const text = reaction.reason ? (character.quoteBooks[language] ?? character.quoteBooks.en).pout?.[reaction.reason]
      : character.characterId !== 'gemini' ? source.pickQuote(snapshot.work, false, language) : reaction.text;
    update({ interactive: true });
    if (text) sendQuote({ text, style: 'burst', interactive: true });
    playSound('poke');
    return;
  }
  playback.headpat();
  patCount++;
  update({ interactive: true });
  sendQuote({
    text: source.pickQuote(reaction.id, false, language),
    style: 'love',
    interactive: true
  });
  playSound('pet');
}

function handleToyNear(manual) {
  const snapshot = update({ interactive: true });
  if (!snapshot || !petWindowVisible() || drag?.character || !presentation.showPet) return;
  const reaction = toy.approach(snapshot.toyState, Date.now(), manual === true, presentation.language);
  if (!reaction) return;
  update({ interactive: true });
  if (toy.kind === 'feather') playSound('bell');
  if (reaction.text) {
    sendQuote({ text: reaction.text, style: 'love', interactive: manual === true });
    if (toy.kind === 'yarn') playSound('pet');
  }
}

function handleMenuAction(payload) {
  const raw = typeof payload === 'string' ? payload : payload?.action;
  if (typeof raw !== 'string' || !raw) return;
  const [action, ...rest] = raw.split('|');
  const arg = rest.join('|');
  switch (action) {
    case 'toggle-pet':
    case 'show-hide-pet': {
      if (typeof payload?.visible === 'boolean') overlayHidden = !payload.visible;
      else overlayHidden = !overlayHidden;
      lastHiddenUpdate = 0;
      if (overlayHidden) {
        if (stackVisible) closeStack();
        if (hubVisible) closeHub();
      }
      update({ interactive: true });
      break;
    }
    case 'hide-element':
      if (arg || payload?.kind) hideElement(arg || payload.kind);
      break;
    case 'hide-pet':
      hideElement('character');
      break;
    case 'open-hub':
      void openHub({ focus: true });
      break;
    case 'toggle-always-on-top':
    case 'always-on-top': {
      const value = typeof payload?.value === 'boolean' ? payload.value : !presentation.alwaysOnTop;
      changePresentation('alwaysOnTop', value);
      break;
    }
    case 'toggle-hub': {
      const value = typeof payload?.value === 'boolean' ? payload.value : null;
      if (value === null) void toggleHub();
      else if (value) void openHub({ focus: true });
      else closeHub();
      break;
    }
    case 'toggle-visibility':
      toggleVisibility();
      break;
    case 'reset-positions':
      resetPositions();
      break;
    case 'quit':
      quitByUser();
      break;
    case 'select-action': {
      let id = arg || (payload && typeof payload === 'object' && Object.hasOwn(payload, 'id') ? payload.id
        : payload && typeof payload === 'object' && Object.hasOwn(payload, 'value') ? payload.value : undefined);
      if (id === 'auto' || id === 'null' || id === '') id = null;
      if (id !== undefined) selectAction(id);
      break;
    }
    case 'action':
      if (payload?.id) selectAction(payload.id);
      break;
    case 'lock-action': {
      const checked = typeof payload?.checked === 'boolean' ? payload.checked : !settings.lockAction;
      const selected = playback.selected;
      const selectedAction = actions.get(selected);
      const pinned = checked
        ? (selectedAction && selectedAction.oneShot !== true ? selected : source.idleAction)
        : null;
      if (setUnifiedConfig({ autoMode: !checked, pinned })) update({ forceConfig: true });
      break;
    }
    case 'feed-tokens': {
      if (update({ interactive: true })?.state === 'error') break;
      selectAction('eat_tokens');
      if (current?.action.id === 'eat_tokens' && settings.showBubble) {
        sendQuote({
          text: source.pickQuote('eat_tokens', false, presentation.language),
          style: 'love',
          interactive: true
        });
      }
      break;
    }
    case 'set-presentation': {
      const key = rest.length ? rest[0] : payload?.key;
      if (!key) break;
      let value = rest.length > 1 ? rest.slice(1).join('|')
        : payload && typeof payload === 'object' && Object.hasOwn(payload, 'value') ? payload.value
        : undefined;
      if (value === undefined) value = typeof presentation[key] === 'boolean' ? !presentation[key] : undefined;
      else if (key === 'scale' && typeof value === 'string') value = Number(value);
      else if (typeof value === 'string' && (value === 'true' || value === 'false')) value = value === 'true';
      if (value !== undefined) changePresentation(key, value);
      break;
    }
    case 'select-toy':
    case 'toy': {
      let kind = arg || (payload && typeof payload === 'object' && Object.hasOwn(payload, 'kind') ? payload.kind
        : payload && typeof payload === 'object' && Object.hasOwn(payload, 'id') ? payload.id : undefined);
      if (kind === 'null' || kind === 'none' || kind === '') kind = null;
      selectToy(kind === undefined ? null : kind);
      break;
    }
    case 'skin':
      if (payload?.id) changePresentation('skin', payload.id);
      break;
    case 'quota-selection':
      if (payload?.id) changePresentation('quotaSelection', payload.id);
      break;
    case 'language':
      if (payload?.id) changePresentation('language', payload.id);
      break;
    case 'side':
      if (payload?.id) changePresentation('side', payload.id);
      break;
    case 'scale':
      if (Number.isFinite(payload?.value)) changePresentation('scale', payload.value);
      break;
    case 'preference':
      if (payload?.key) changePresentation(payload.key, payload.value);
      break;
    default:
      break;
  }
  if (!exiting) emitControl(true);
}

async function handleInvoke(channel, payload) {
  switch (channel) {
    case 'pet:init': {
      const kind = kindFromPayload(payload);
      update();
      const ring = payload?.ring && Number.isFinite(payload.ring.x) && Number.isFinite(payload.ring.y)
        ? { x: payload.ring.x, y: payload.ring.y }
        : (kind === 'character' ? undefined : ringLayoutFor(kind));
      const state = stateFor(kind);
      if (ring) state.ring = ring;
      return {
        ...state,
        kind,
        ring,
        hostDragCursor: false,
        name: character.name,
        sidebarWidth,
        actions: kind === 'character' ? (displayAssets?.actions ?? [...actions.values()]) : [],
        quote: kind === 'character' && currentQuote?.expiresAt > Date.now() ? currentQuote : undefined
      };
    }
    case 'pet:drag-end':
      return false;
    case 'hub:init':
      return { ...(await buildHubPayload()), ...hubFocusState };
    case 'hub:refresh':
      return refreshHub({ allowAutoPopup: false });
    case 'hub:reply': {
      const result = await sendQuickReply({
        conversationId: payload?.conversationId,
        prompt: payload?.prompt,
        cwd: payload?.cwd
      });
      void refreshHub({ allowAutoPopup: false });
      return result;
    }
    case 'hub:new-chat': {
      const result = await startQuickChat({
        prompt: payload?.prompt,
        cwd: payload?.cwd,
        projectId: payload?.projectId
      });
      void refreshHub({ allowAutoPopup: false });
      return result;
    }
    case 'hub:decide-approval':
    case 'stack:decide-approval': {
      if (!resolveApprovalOutput(payload?.decision)) return { ok: false };
      const ok = writeApprovalDecision(payload?.id, payload?.decision, payload?.reason);
      await refreshHub({ allowAutoPopup: false });
      update();
      return { ok };
    }
    case 'stack:init':
      return await buildHubPayload();
    case 'menu:template':
      return buildMenuTemplate(typeof payload === 'string' ? payload : payload?.kind);
    case 'menu:state':
      return describeMenuState();
    default:
      throw new Error('Unknown invoke channel: ' + channel);
  }
}

function handleSend(channel, payload) {
  switch (channel) {
    case 'pet:ready': {
      const kind = kindFromPayload(payload);
      if (windowsReady) {
        lastVisibleState[kind] = Boolean(visibleDesktopElements(presentation, ringsRevealed, overlayHidden)[kind]);
        emit(kind, 'pet:update', stateFor(kind));
        if (kind !== 'character') emitRingLayout(kind);
        emit(kind, 'pet:measure', null);
      }
      break;
    }
    case 'pet:headpat':
      handleHeadpat();
      break;
    case 'pet:one-shot-ended':
      if (clips.finish(payload, Date.now())) update();
      break;
    case 'pet:toy-near':
      handleToyNear(payload);
      break;
    case 'pet:toy-away':
      selectToy(null);
      break;
    case 'pet:report-open': {
      const kind = kindFromPayload(payload);
      if (kind === 'character') break;
      if (!visibleDesktopElements(presentation, ringsRevealed, overlayHidden)[kind]) break;
      if (lastReportKind && lastReportKind !== kind) {
        emit(lastReportKind, 'pet:dismiss-report', null);
      }
      lastReportKind = kind;
      emit(kind, 'pet:update', stateFor(kind));
      break;
    }
    case 'pet:report-quota':
      if (!presentation.showQuotaRing) return;
      try { source.refreshQuotas(); } catch (error) { log('Could not request quota refresh', error); }
      void quotaPoller.refresh({ force: true });
      break;
    case 'pet:toggle-click-overlays':
      if (hubVisible) {
        closeHub();
        break;
      }
      if (presentation.hubPillDisplay === 'hidden') break;
      stackRevealed = !stackRevealed;
      void refreshHub({ allowAutoPopup: false });
      break;
    case 'pet:hub-toggle':
      void toggleHub();
      break;
    case 'pet:hub-open':
      void openHub({ focus: true });
      break;
    case 'stack:open-conversation':
      void openHub({ focus: true, conversationId: payload?.conversationId, tab: payload?.tab });
      break;
    case 'stack:collapse':
      stackRevealed = false;
      closeStack();
      break;
    case 'hub:close':
      closeHub();
      break;
    case 'hub:focus':
      break;
    case 'stack:resize':
      break;
    case 'menu:action':
      handleMenuAction(payload);
      break;
    case 'system:paused': {
      const paused = typeof payload === 'boolean' ? payload : Boolean(payload?.paused);
      setSystemPaused(paused);
      break;
    }
    case 'window:closed': {
      const target = payload?.target;
      if (target === 'hub') {
        hubVisible = false;
        lastHubStateKey = '';
      } else if (target === 'stack') {
        stackVisible = false;
        lastStackStateKey = '';
      } else if (ringKinds.includes(target)) {
        lastVisibleState[target] = false;
        if (lastReportKind === target) lastReportKind = null;
      }
      break;
    }
    case 'window:geometry':
      updateRingGeometry(payload);
      break;
    case 'pet:drag-start': {
      const kind = kindFromPayload(payload);
      drag = { kind, character: kind === 'character', moving: false };
      lastControlKey = '';
      emitControl();
      break;
    }
    case 'pet:drag-move': {
      if (drag && !drag.moving) {
        drag.moving = true;
        lastControlKey = '';
        emitControl();
      }
      break;
    }
    case 'pet:drag-cancel':
    case 'pet:drag-end': {
      const wasDragging = Boolean(drag);
      drag = undefined;
      if (wasDragging) {
        lastControlKey = '';
        if (!exiting) update({ interactive: payload?.moved === true });
        else emitControl();
      }
      break;
    }
    case 'pet:setHitRegions':
    case 'pet:hit-regions':
      // Hit regions are handled directly by the Rust shell per window.
      break;
    case 'pet:save-position': {
      const kind = kindFromPayload(payload);
      const x = Number(payload?.x);
      const y = Number(payload?.y);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        const key = desktopPositionKeys[kind] ?? desktopPositionKeys.character;
        if (setUnifiedConfig({ [key]: { x: Math.round(x), y: Math.round(y) } })) {
          lastControlKey = '';
          if (kind !== 'character') ringLayouts.delete(kind);
          update({ forceConfig: true });
        }
      }
      break;
    }
    case 'pet:menu':
      // The native menu lives in the Rust shell.
      break;
    default:
      log('Ignoring unknown send channel', channel);
      break;
  }
}

// ---------------------------------------------------------------------------
// Shutdown and stdin protocol loop
// ---------------------------------------------------------------------------

function shutdown(code) {
  if (shutdownDone) return;
  shutdownDone = true;
  exiting = true;
  try { clearInterval(updateTimer); } catch {}
  try { clearInterval(hubPollTimer); } catch {}
  try { clearInterval(heartbeatTimer); } catch {}
  try { clearInterval(quitTimer); } catch {}
  try { configMonitor?.close?.(); } catch {}
  try { toyWatcher?.stop?.(); } catch {}
  try { approvalWatcher?.stop?.(); } catch {}
  try { hookWatcher?.stop?.(); } catch {}
  try { quotaPoller?.stop?.(); } catch {}
  try { stopWatchdog?.(); } catch {}
  try { clearDesktopRecord(desktopPidPath, instance); } catch {}
  try { clearDesktopRecord(desktopQuitPath, instance); } catch {}
  try { clearDesktopRecord(extraQuitPath, instance); } catch {}
  try { server.close(); } catch {}
  try { rl?.close(); } catch {}
  process.exit(code);
}

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
process.on('uncaughtException', error => log('Uncaught exception', error));
process.on('unhandledRejection', error => log('Unhandled rejection', error));

let rl;
rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch (error) {
    log('Ignoring malformed worker request', error);
    return;
  }
  if (message.type === 'invoke') {
    const id = message.id;
    Promise.resolve()
      .then(() => handleInvoke(message.channel, message.payload))
      .then(result => {
        writeLine({ type: 'reply', id, result: result === undefined ? null : result, error: null });
      })
      .catch(error => {
        log('Worker invoke failed', { channel: message.channel, error: error?.message ?? String(error) });
        writeLine({ type: 'reply', id, result: null, error: error?.message ?? String(error) });
      });
  } else if (message.type === 'send') {
    try {
      handleSend(message.channel, message.payload);
    } catch (error) {
      log('Worker send failed', { channel: message.channel, error: error?.message ?? String(error) });
    }
  }
});
rl.on('close', () => {
  if (!shutdownDone) {
    exiting = true;
    shutdown(0);
  }
});

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

async function startup() {
  await startServer();
  // Initialize state once the HTTP base URL is known.
  duetMedia = Object.fromEntries(characterIds.map(id => {
    const media = roleDuetMedia(loadPack(id).assetsFor('default'));
    return [id, Object.fromEntries(Object.entries(media).map(([scene, url]) => [scene, rewriteUrl(url)]))];
  }));
  combinedDuets = Object.fromEntries(Object.entries(discoverDuetVideos({ target: 'desktop' }).urls)
    .map(([scene, url]) => [scene, rewriteUrl(url)]));
  displayAssets = rewriteAssets(rawAssets);
  actions = new Map([...displayAssets.actions, ...displayAssets.variants].map(action => [action.id, action]));
  actionIds.clear();
  for (const id of actions.keys()) actionIds.add(id);
  source.setActions(displayAssets.actions, displayAssets.variants);
  playback.setActions(displayAssets.actions);
  update();

  const ready = {
    type: 'ready',
    port: serverPort,
    scale: Number(presentation.scale) || 1,
    alwaysOnTop: Boolean(presentation.alwaysOnTop),
    showDockIcon: Boolean(presentation.showDockIcon),
    side: layoutSide === 'right' ? 'right' : 'left',
    visibilityShortcut,
    quotaPosition: presentation.quotaRingPosition ?? null,
    contextPosition: presentation.contextRingPosition ?? null,
    cachePosition: presentation.cacheRingPosition ?? null,
    characterPosition: presentation.characterPosition ?? null
  };
  writeLine(ready);
  protocolReady = true;
  windowsReady = true;
  publishDesktopStatus();

  stopWatchdog = watchDesktopParent(
    process.env.GEMINI_CHAN_HOST_PID ?? process.env.GEMINI_CHAN_SIDECAR_PID,
    () => { if (!exiting) quitNow(); },
    { hostPath: desktopHostPath }
  );
  configMonitor = watchUnifiedConfig(() => update({ forceConfig: true }));
  update();

  updateTimer = setInterval(() => {
    if (systemPaused) return;
    if (overlayHidden && Date.now() - lastPeriodicUpdate < 2000) return;
    update();
    lastPeriodicUpdate = Date.now();
  }, 300);
  updateTimer.unref?.();

  toyWatcher = watchFile(desktopToyPath, { interval: 100, persistent: false }, () => update());
  approvalWatcher = watchFile(pendingApprovalsPath, { interval: 250, persistent: false }, () => {
    void refreshHub({ allowAutoPopup: true });
  });
  hookWatcher = watchFile(hookStatePath, { interval: 500, persistent: false }, () => {
    void refreshHub({ allowAutoPopup: false });
  });
  void refreshHub({ allowAutoPopup: true });
  hubPollTimer = setInterval(() => {
    if (systemPaused || overlayHidden) return;
    void refreshHub({ allowAutoPopup: true });
  }, 5000);
  hubPollTimer.unref?.();
  quotaPoller.start();
  log('Tauri state worker started', { port: serverPort, scale: ready.scale, side: ready.side });
}

startup().catch(error => {
  log('State worker failed to start', error);
  shutdown(1);
});

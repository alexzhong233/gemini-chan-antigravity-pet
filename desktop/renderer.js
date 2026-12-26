import { bindRoleDuet } from '../scripts/role-duet.mjs';
import { createLruCache } from '../scripts/lru-cache.mjs';
import { contextReadouts, contextTokenCount, renderContextBreakdown, sessionCacheCooldown } from '../scripts/context-display.mjs';
import { bindRingPopover, contextRingReadout } from './ring-popover.mjs';
import { actionPlaybackRate, createVideoSlots } from './action-playback.mjs';
import { createToyRenderer } from './toy-renderer.mjs';
import { measureVisibleHitRegions } from './hit-test.mjs';
import { characterHitRegions, ringRadius, ringReportPlacement } from './layout.mjs';
import { hasBubbleRoom, bubbleRemaining, createQuoteThrottle } from './quote-throttle.mjs';
import { contextTooltip, quotaName, t } from '../sidecars/gemini_chan/i18n.mjs';
import { lowQuotaThreshold } from '../sidecars/gemini_chan/quota.mjs';
import { createSoundPlayer } from '../sidecars/gemini_chan/sfx.mjs';
import { formatCountdown, formatPercent, quotaMeterCopy, renderQuotaMeter, weeklyQuotaMeter } from '../sidecars/gemini_chan/quota-format.mjs';

const api = window.pet;
const character = document.getElementById('character');
const frames = document.getElementById('frames');
const frameFallback = document.getElementById('frame-fallback');
const video = createVideoSlots([...frames.querySelectorAll('video')], {
  showFallback(action, token) {
    loadFrames(action, token);
    frameFallback.hidden = false;
    ensureTick();
    queueMicrotask(measureHitRegions);
    ensureTick();
  },
  hideFallback() {
    drawFrame = undefined;
    frameFallback.hidden = true;
    measureHitRegions();
  },
  onEnded: api.oneShotEnded
});
const hearts = document.getElementById('hearts');
const bubble = document.getElementById('quote');
const line = bubble.querySelector('.quote-line');
const report = document.getElementById('ring-report');
const reportTitle = document.getElementById('ring-report-title');
const closeReport = document.getElementById('ring-report-close');
const quotaReportRows = document.getElementById('quota-report-rows');
const contextHud = document.getElementById('context-hud');
const contextReportValue = document.getElementById('context-report-value');
const contextReportBar = document.getElementById('context-report-bar');
const contextReportBuckets = document.getElementById('context-report-buckets');
const contextReportEfficiency = document.getElementById('context-report-efficiency');
const contextReportCacheTimer = document.getElementById('context-report-cache-timer');
const cacheHud = document.getElementById('cache-hud');
const cacheReportList = document.getElementById('cache-report-list');
const quotaRing = document.getElementById('quota-ring');
const quotaProgress = quotaRing.querySelector('.quota-progress');
const quotaRingArcs = quotaRing.querySelector('.quota-ring-arcs');
const quotaRingCuts = quotaRing.querySelector('.quota-ring-cuts');
const quotaRingGuide = quotaRing.querySelector('.quota-ring-guide');
const quotaValue = quotaRing.querySelector('.quota-value');
const quotaLabel = quotaRing.querySelector('.quota-label');
const contextRing = document.getElementById('context-ring');
const contextProgress = contextRing.querySelector('.quota-progress');
const contextValue = contextRing.querySelector('.context-value');
const contextSecondary = contextRing.querySelector('small');
const contextOrigin = contextRing.querySelector('.context-origin');
const contextTip = contextRing.querySelector('.context-tip');
const contextTipSummary = contextTip.querySelector('.context-tip-summary');
const contextTipBar = contextTip.querySelector('.context-bar');
const contextTipBuckets = contextTip.querySelector('.context-buckets');
const contextTipCache = contextTip.querySelector('.context-tip-cache');
let contextTipKey;
const cacheRing = document.getElementById('cache-ring');
const cacheProgress = cacheRing.querySelector('.quota-progress');
const cacheValue = cacheRing.querySelector('.cache-value');
const cacheSecondary = cacheRing.querySelector('small');
const toy = document.getElementById('toy');
const reducedMotionQuery = matchMedia('(prefers-reduced-motion: reduce)');
const motion = {
  get matches() { return !state?.ignoreReducedMotion && reducedMotionQuery.matches; },
  addEventListener: (...args) => reducedMotionQuery.addEventListener(...args),
  removeEventListener: (...args) => reducedMotionQuery.removeEventListener(...args)
};
const roleDuet = bindRoleDuet(character, () => state?.showPet && !document.hidden && !motion.matches);
motion.addEventListener('change', () => { if (motion.matches) roleDuet.stop(); });
const playToy = createToyRenderer(toy, character, motion, api.toyNear);
const images = createLruCache(12, image => {
  image.onload = image.onerror = null;
  image.removeAttribute('src');
});
let refreshSkin = false;
const quotes = createQuoteThrottle(showQuote);
let quoteSeen = 0;
let state;
let role;
let hostDragCursor = false;
let ringCenter;
let reportContent;
let quotaReportMeters = [];
let quotaRingSegments;
let activeQuote;
const rings = { quota: quotaRing, context: contextRing, cache: cacheRing };
const hitShapes = new Map([
  [quotaRing, { circle: true }], [contextRing, { circle: true }], [cacheRing, { circle: true }],
  [report, { cornerRadius: Number.parseFloat(getComputedStyle(report).borderTopLeftRadius) }],
  [bubble, { cornerRadius: Number.parseFloat(getComputedStyle(bubble).borderTopLeftRadius) }]
]);
const popover = bindRingPopover(rings, renderReport, () => true);
const sound = createSoundPlayer(window.AudioContext, () => Boolean(state?.sfxEnabled));
const label = (key, values) => t(state?.language, key, values);
let press;
let dragFrame;
let hasPendingDragMove = false;
let fadeTimer;
let lastToyMeasure = 0;
let hideTimer;
let quoteAnimation;
let animation;
let idleTimer;
let lastTransform = '';
let drawFrame;
let frameCount;
let frameMs;
let frameStart;
let frameElapsed = 0;
let frameOneShot;
let frameToken;
let currentFrame;
let lastTick;
let breathPhase = 0;
const gravity = 1650;
let lift = 0;
let fallVelocity = 0;
let landing = false;
let stretch = 0;
let stretchVelocity = 0;
let tilt = 0;
let tiltVelocity = 0;
let lastRegions;

const clamp = (value, limit) => Math.max(-limit, Math.min(limit, value));

function measureHitRegions() {
  const regions = measureVisibleHitRegions([quotaRing, contextRing, cacheRing, report,
    ...(!bubble.classList.contains('is-popping') ? [bubble] : []),
    ...(state?.toy === 'yarn' ? [toy] : [])], hitShapes);
  if (!character.hidden && (video.hasVideo || state?.action?.frames?.length ||
      state?.action?.spriteSheet || state?.fallbackFrame)) {
    const { x, y, width, height } = character.getBoundingClientRect();
    regions.push(...characterHitRegions({ x, y, width, height }, video.hasVideo));
  }
  const key = JSON.stringify(regions);
  if (key !== lastRegions) {
    lastRegions = key;
    api.setHitRegions(regions);
  }
}

function renderQuotaRing(visible, fraction, name) {
  quotaRing.hidden = !visible;
  if (!visible) return;
  const available = Number.isFinite(fraction);
  const percent = available ? formatPercent(fraction) : '—';
  quotaValue.textContent = percent;
  quotaRing.querySelector('small').textContent = label('Quota');
  quotaLabel.textContent = available && name ? quotaName(state.language, name) : label('Quota');
  quotaProgress.toggleAttribute('hidden', !available || fraction === 0);
  quotaProgress.setAttribute('stroke-dasharray', `${(fraction ?? 0) * 100} 100`);
  quotaRing.toggleAttribute('data-low', available && fraction < lowQuotaThreshold);
  const meter = weeklyQuotaMeter({ id: state.quotaSelection, resetTime: state.quotaResetTime, fraction }, state);
  const { segments, expected } = meter;
  if (quotaRingSegments !== segments) {
    quotaRingSegments = segments;
    if (segments >= 2) {
      const cuts = Array.from({ length: segments }, (_, index) => {
        const angle = index * 2 * Math.PI / segments;
        const point = radius => `${20 + radius * Math.sin(angle)} ${20 - radius * Math.cos(angle)}`;
        return `M${point(14)} L${point(19)}`;
      });
      quotaRingCuts.setAttribute('d', cuts.join(' '));
      quotaRingCuts.setAttribute('stroke-width', segments <= 10 ? '1.35' : '.75');
      quotaRingArcs.setAttribute('mask', 'url(#quota-ring-mask)');
    } else {
      quotaRingArcs.removeAttribute('mask');
    }
  }
  const showGuide = segments >= 2 && expected > 0 && expected < 1;
  quotaRingGuide.toggleAttribute('hidden', !showGuide);
  if (showGuide) quotaRingGuide.setAttribute('transform', `rotate(${expected * 360} 20 20)`);
  const description = `${quotaLabel.textContent} · ${available
    ? label('{percent} remaining', { percent }) : label('Quota unavailable')}`;
  const { guide } = quotaMeterCopy(meter, state.language);
  quotaRing.title = [description, guide].filter(Boolean).join(' · ');
  quotaRing.setAttribute('aria-label', quotaRing.title + ' · ' + label('Show model quotas'));
}

function renderContextRing(visible, context, mode) {
  contextRing.hidden = !visible;
  if (!visible) return;
  const { primary, secondary, showOrigin, arc } = contextRingReadout(context, mode, state.language);
  contextValue.textContent = primary;
  contextSecondary.textContent = secondary;
  contextOrigin.toggleAttribute('hidden', !showOrigin);
  contextRing.toggleAttribute('data-has-usage', arc > 0);
  contextProgress.style.strokeDasharray = `${arc} ${100 - arc}`;
  contextRing.dataset.tone = context?.tone ?? 'cool';
  const key = JSON.stringify([state.language, context?.etag ?? context]);
  if (key !== contextTipKey) {
    contextTipKey = key;
    const { usedPct, tokens, percent } = contextReadouts(context);
    const known = usedPct !== null;
    contextTipSummary.textContent = known ? `${tokens} (${percent})` : label('Context: unavailable');
    contextTipCache.textContent = known ? label('Cache {percent}%', { percent: Math.round(context.cacheHitRate ?? 0) }) : '';
    contextTipBar.hidden = contextTipBuckets.hidden = contextTipCache.hidden = !known;
    if (known) renderContextBreakdown(document, contextTipBar, contextTipBuckets, context, label);
    contextRing.setAttribute('aria-label', contextTooltip(state.language, context) + ' · ' + label('Toggle context details'));
  }
}

const cacheTierLabels = {
  green: 'Cache warm',
  yellow: 'Cache cooling',
  orange: 'Cache fading',
  red: 'Cache low',
  cold: 'Cache cold'
};

function renderCacheRing(visible, context) {
  cacheRing.hidden = !visible;
  if (!visible) return;
  const cooldown = sessionCacheCooldown(context);
  cacheSecondary.textContent = label('Cache');
  if (!cooldown) {
    cacheValue.textContent = '—';
    cacheRing.removeAttribute('data-has-usage');
    cacheProgress.style.strokeDasharray = '0 100';
    cacheRing.dataset.tier = 'idle';
    cacheRing.title = label('Cache unavailable');
    cacheRing.setAttribute('aria-label', cacheRing.title + ' · ' + label('Toggle cache details'));
    return;
  }
  cacheValue.textContent = cooldown.age;
  const arc = cooldown.warmPct > 0 ? Math.min(100, Math.max(4, cooldown.warmPct)) : 0;
  cacheRing.toggleAttribute('data-has-usage', arc > 0);
  cacheProgress.style.strokeDasharray = `${arc} ${100 - arc}`;
  cacheRing.dataset.tier = cooldown.tier;
  cacheRing.title = cooldown.text;
  cacheRing.setAttribute('aria-label', cooldown.text + ' · ' + label('Toggle cache details'));
}

function frameImage(url, fallback) {
  const cached = images.get(url);
  if (cached) return cached;

  const image = new Image();
  image.alt = '';
  image.draggable = false;
  image.classList.add('current');
  image.onload = () => { if (image.isConnected) measureHitRegions(); };
  image.onerror = () => {
    if (fallback && image.src !== fallback) image.src = fallback;
    else image.removeAttribute('src');
  };
  if (url) image.src = url;
  return images.set(url, image);
}

function loadFrames(action, token) {
  const { frames: urls, frameMs: duration, spriteSheet } = action;
  frameStart = undefined;
  frameElapsed = 0;
  currentFrame = 0;
  frameOneShot = action.oneShot === true;
  frameToken = token;
  if (spriteSheet) {
    const { file, frameWidth, frameHeight, frames: count, columns, fps } = spriteSheet;
    const rows = Math.ceil(count / columns);
    const atlas = document.createElement('span');
    atlas.className = 'atlas';
    atlas.style.width = 'calc(var(--sprite-size) * ' + Math.min(1, frameWidth / frameHeight) + ')';
    atlas.style.height = 'calc(var(--sprite-size) * ' + Math.min(1, frameHeight / frameWidth) + ')';
    atlas.style.backgroundImage = `url("${file}")`;
    atlas.style.backgroundSize = `${columns * 100}% ${rows * 100}%`;
    drawFrame = index => {
      const x = columns > 1 ? (index % columns) / (columns - 1) * 100 : 0;
      const y = rows > 1 ? Math.floor(index / columns) / (rows - 1) * 100 : 0;
      atlas.style.backgroundPosition = `${x}% ${y}%`;
    };
    frameCount = count;
    frameMs = 1000 / fps;
    frameFallback.replaceChildren(atlas);
  } else {
    const fallback = state.fallbackFrame;
    const sequence = urls.length ? urls : [fallback];
    drawFrame = index => frameFallback.replaceChildren(frameImage(sequence[index], fallback));
    frameCount = sequence.length;
    frameMs = duration || 450;
  }
  frameMs /= actionPlaybackRate(action);
  drawFrame(0);
}

function kick(impulse) {
  if (!motion.matches && !document.hidden) stretchVelocity = clamp(stretchVelocity + impulse, 3);
  ensureTick();
}

function hasActivePhysics() {
  return Boolean(state?.toy || press || landing || Math.abs(lift) > 0.01 || Math.abs(fallVelocity) > 0.01 ||
    Math.abs(stretch) > 0.0005 || Math.abs(stretchVelocity) > 0.0005 ||
    Math.abs(tilt) > 0.0005 || Math.abs(tiltVelocity) > 0.0005);
}

function needsAnimation() {
  return Boolean(state?.showPet && !document.hidden && !state?.systemPaused && !motion.matches &&
    (drawFrame || hasActivePhysics()));
}

function ensureTick() {
  if (!needsAnimation()) return;
  if (hasActivePhysics()) {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (animation === undefined) animation = requestAnimationFrame(tick);
    return;
  }
  if (animation !== undefined || idleTimer !== undefined) return;
  const idleDelay = drawFrame ? Math.max(16, Math.min(66, Math.round(frameMs))) : 66;
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    if (animation === undefined && needsAnimation()) animation = requestAnimationFrame(tick);
  }, idleDelay);
}

function tick(now) {
  // Keep the request ID until this callback finishes. Landing can call
  // kick() here, and its ensureTick() must see the active request.
  if (drawFrame) {
    frameElapsed += now - (frameStart ?? now);
    frameStart = now;
    const elapsedFrames = Math.floor(frameElapsed / frameMs);
    const nextFrame = frameOneShot ? Math.min(frameCount - 1, elapsedFrames) : elapsedFrames % frameCount;
    if (nextFrame !== currentFrame) {
      drawFrame(nextFrame);
      currentFrame = nextFrame;
    }
    if (frameToken !== undefined && elapsedFrames >= frameCount) {
      api.oneShotEnded(frameToken);
      frameToken = undefined;
    }
  }

  let dt = Math.min((now - (lastTick ?? now)) / 1000, 0.1);
  lastTick = now;
  if (!video.hasVideo) {
    breathPhase = (breathPhase + dt * 2 * Math.PI / (state.action.id === 'sleeping' ? 4.6 : 3)) % (2 * Math.PI);
  }
  const toyTilt = state.toy ? playToy.draw(now, dt) : 0;
  if (state.toy === 'yarn' && now - lastToyMeasure >= 50) {
    lastToyMeasure = now;
    measureHitRegions();
  }
  const targetTilt = press ? press.tilt * Math.exp(-Math.max(0, now - press.lastMove - 45) / 80)
    : toyTilt;

  // Integrate in small steps so the springs stay stable even when a frame is late.
  while (dt > 0) {
    const step = Math.min(dt, 1 / 120);
    if (press?.moving && press.element === character) {
      landing = false;
      fallVelocity = 0;
      lift += (31 - lift) * (1 - Math.exp(-step * 22));
    } else if (landing) {
      fallVelocity += gravity * step;
      lift -= fallVelocity * step;
      if (lift <= 0) {
        lift = 0;
        landing = false;
        kick(-Math.min(3, fallVelocity / 130));
        fallVelocity = 0;
      }
    }
    stretchVelocity += (-640 * stretch - 44 * stretchVelocity) * step;
    stretch += stretchVelocity * step;
    tiltVelocity += (420 * (targetTilt - tilt) - 36 * tiltVelocity) * step;
    tilt += tiltVelocity * step;
    dt -= step;
  }
  const scaleY = 1 + (video.hasVideo ? 0 : 0.013 * Math.sin(breathPhase)) + stretch;
  const degrees = clamp(tilt, 10);
  const transform = `translateY(${-lift}px) rotate(${degrees}deg) scale(${1 / scaleY}, ${scaleY})`;
  if (transform !== lastTransform) {
    frames.style.transform = transform;
    lastTransform = transform;
  }
  animation = undefined;
  ensureTick();
  if (animation === undefined) lastTick = undefined;
}

function syncAnimation() {
  if (animation !== undefined) cancelAnimationFrame(animation);
  if (idleTimer !== undefined) clearTimeout(idleTimer);
  animation = undefined;
  idleTimer = undefined;
  lastTick = frameStart = undefined;
  const active = Boolean(state?.showPet && !document.hidden && !state?.systemPaused);
  video.sync(active, !motion.matches);
  if (active && !motion.matches) {
    ensureTick();
  } else {
    stretch = stretchVelocity = tilt = tiltVelocity = breathPhase = lift = fallVelocity = 0;
    landing = false;
    if (lastTransform) {
      frames.style.removeProperty('transform');
      lastTransform = '';
    }
    if (motion.matches && drawFrame && !frameOneShot) {
      frameElapsed = 0;
      drawFrame(0);
      currentFrame = 0;
    }
  }
}

function positionReport() {
  if (!ringCenter || report.hidden) return;
  const { x, y, maxHeight } = ringReportPlacement(ringCenter, ringRadius,
    { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight },
    { width: report.offsetWidth, height: report.scrollHeight + (report.offsetHeight - report.clientHeight) });
  report.style.left = x + 'px';
  report.style.top = y + 'px';
  report.style.maxHeight = maxHeight + 'px';
  measureHitRegions();
}

function positionRing(center) {
  if (!center) return;
  ringCenter = center;
  document.body.style.setProperty('--ring-x', center.x + 'px');
  document.body.style.setProperty('--ring-y', center.y + 'px');
  document.body.toggleAttribute('data-tip-below', center.y < 150);
  positionReport();
  measureHitRegions();
}

function updateQuotaReportMeters() {
  const now = Date.now();
  for (const [pool, node] of quotaReportMeters) {
    const meter = weeklyQuotaMeter(pool, state, now);
    renderQuotaMeter(node, pool.fraction, meter, quotaMeterCopy(meter, state.language),
      formatCountdown(pool.resetTime, now, state.language));
  }
}

function updateContextCacheTimer() {
  if (!contextReportCacheTimer) return;
  const cooldown = sessionCacheCooldown(state?.context);
  contextReportCacheTimer.hidden = !cooldown;
  if (!cooldown) return;
  contextReportCacheTimer.dataset.tier = cooldown.tier;
  contextReportCacheTimer.textContent = cooldown.text;
}

function updateCacheReport() {
  if (!cacheHud || !cacheReportList) return;
  const context = state?.context;
  reportTitle.textContent = label('Cache Ring');
  const entries = Array.isArray(context?.recentCaches) && context.recentCaches.length
    ? context.recentCaches
    : context?.lastTurnAt
      ? [{
        id: context.conversationId,
        active: true,
        title: context.title || (context.conversationId ? context.conversationId.slice(0, 8) : label('Cache')),
        modelLabel: context.modelLabel,
        lastTurnAt: context.lastTurnAt,
        coldStartTokens: context.coldStartTokens,
        coldStartCostUsd: context.coldStartCostUsd,
        cacheHitRate: context.cacheHitRate,
        usedTokens: context.usedTokens
      }]
      : [];
  if (!entries.length) {
    const empty = document.createElement('div');
    empty.className = 'cache-report-empty';
    empty.textContent = label('Cache unavailable');
    cacheReportList.replaceChildren(empty);
    return;
  }
  const now = Date.now();
  const rows = entries.slice(0, 3).map(entry => {
    const cooldown = sessionCacheCooldown(entry, now);
    const row = document.createElement('div');
    row.className = 'cache-report-row';
    if (entry.active) row.dataset.active = 'true';
    const head = document.createElement('div');
    head.className = 'cache-report-head';
    const title = document.createElement('span');
    title.className = 'cache-report-title';
    title.textContent = (entry.active ? '● ' : '') + (entry.title || entry.id?.slice(0, 8) || '—');
    title.title = entry.title || entry.id || '';
    const age = document.createElement('span');
    age.className = 'cache-report-age';
    if (cooldown) {
      age.dataset.tier = cooldown.tier;
      age.textContent = cooldown.age;
    } else {
      age.textContent = '—';
    }
    head.append(title, age);
    const meta = document.createElement('div');
    meta.className = 'cache-report-meta';
    const parts = [];
    if (cooldown) parts.push(label(cacheTierLabels[cooldown.tier] ?? 'Cache cold'));
    if (cooldown?.tokens) parts.push(`~${cooldown.tokens}${cooldown.cost ? ` (${cooldown.cost})` : ''}`);
    if (entry.modelLabel) parts.push(label(entry.modelLabel));
    meta.textContent = parts.join(' · ');
    row.append(head, meta);
    return row;
  });
  cacheReportList.replaceChildren(...rows);
}

function renderReport(kind) {
  const reportWasHidden = report.hidden;
  if (kind && reportWasHidden) api.openReport();
  const wasQuota = report.hasAttribute('data-quota-report');
  report.hidden = !kind;
  report.toggleAttribute('data-quota-report', kind === 'quota');
  report.toggleAttribute('data-context-report', kind === 'context');
  report.toggleAttribute('data-cache-report', kind === 'cache');
  contextHud.hidden = kind !== 'context';
  cacheHud.hidden = kind !== 'cache';
  quotaReportRows.hidden = kind !== 'quota';
  if (kind === 'cache') {
    updateCacheReport();
  } else if (kind === 'context') {
    const { context, language } = state;
    const key = JSON.stringify([kind, language, context?.etag ?? context]);
    if (key !== reportContent) {
      reportContent = key;
      reportTitle.textContent = [label('Context'), context?.modelLabel && label(context.modelLabel)].filter(Boolean).join(' · ');
      const { tokens, percent, usedPct } = contextReadouts(context);
      contextReportValue.textContent = usedPct === null ? label('Usage unavailable') : `${tokens} (${percent})`;
      renderContextBreakdown(document, contextReportBar, contextReportBuckets, context, label);
      contextReportEfficiency.textContent = usedPct === null ? '—' : [
        label('Cache {percent}%', { percent: Math.round(context.cacheHitRate ?? 0) }),
        label('{tokens} free', { tokens: contextTokenCount(context.freeTokens) })
      ].join(' · ');
    }
    updateContextCacheTimer();
  } else if (kind === 'quota') {
    const rows = state.quotaRows ?? [];
    const key = JSON.stringify([kind, state.language, rows]);
    if (key !== reportContent) {
      reportContent = key;
      reportTitle.textContent = label('Model Quotas');
      quotaReportMeters = [];
      const cards = rows.map(pool => {
        const meter = document.getElementById('quota-report-meter').content.firstElementChild.cloneNode(true);
        meter.querySelector('.quota-report-name').textContent = quotaName(state.language, pool.name);
        meter.querySelector('.quota-report-value').textContent = pool.percentage;
        quotaReportMeters.push([pool, meter]);
        return meter;
      });
      if (!cards.length) {
        const unavailable = document.createElement('span');
        unavailable.textContent = label('Quota unavailable');
        cards.push(unavailable);
      }
      quotaReportRows.replaceChildren(...cards);
    }
    updateQuotaReportMeters();
    if (reportWasHidden || !wasQuota) api.reportQuota();
  }
  positionReport();
  measureHitRegions();
}

function offerQuote(quote) {
  if (!quote || quote.id <= quoteSeen || !state?.showPet || (!state.showBubble && !quote.interactive)) return;
  quoteSeen = quote.id;
  quotes.offer(quote);
}

function hideQuote() {
  activeQuote = undefined;
  clearTimeout(hideTimer);
  clearTimeout(fadeTimer);
  cancelAnimationFrame(quoteAnimation);
  bubble.hidden = true;
  measureHitRegions();
}

function showQuote(quote) {
  const { text, style, interactive, expiresAt } = quote;
  const remaining = bubbleRemaining(expiresAt);
  if (!remaining || !state?.showPet || (!state.showBubble && !interactive) ||
      (quote.dream && state.action.id !== 'sleeping')) return false;
  activeQuote = quote;
  line.textContent = text;
  bubble.dataset.bubbleStyle = style || 'speech';
  bubble.hidden = false;
  // Keep longer custom quotes beside the character instead of covering the face.
  delete bubble.dataset.long;
  if (bubble.offsetHeight > 56) bubble.dataset.long = 'true';
  bubble.classList.remove('popping', 'fading', 'is-popping');
  measureHitRegions();
  cancelAnimationFrame(quoteAnimation);
  quoteAnimation = requestAnimationFrame(() => {
    // Restart the entrance animation even when a second click lands mid-animation.
    void bubble.offsetWidth;
    bubble.classList.add('popping');
  });
  clearTimeout(hideTimer);
  clearTimeout(fadeTimer);
  fadeTimer = setTimeout(() => bubble.classList.add('fading'), Math.max(0, remaining - 220));
  hideTimer = setTimeout(hideQuote, remaining);
}

function popQuote() {
  if (bubble.hidden || bubble.classList.contains('is-popping')) return;
  activeQuote = undefined;
  clearTimeout(hideTimer);
  clearTimeout(fadeTimer);
  cancelAnimationFrame(quoteAnimation);
  bubble.classList.remove('popping', 'fading');
  bubble.classList.add('is-popping');
  measureHitRegions();
  void sound.play('pop');
  if (motion.matches) hideQuote();
  else hideTimer = setTimeout(hideQuote, 190);
}

function showCompaction({ savedTokens }) {
  const origin = (contextRing.hidden ? character : contextRing).getBoundingClientRect();
  const destination = (character.hidden ? contextRing : character).getBoundingClientRect();
  const x = origin.left + origin.width / 2;
  const y = origin.top + origin.height / 2;
  const layer = document.getElementById('compaction-effects');
  layer.replaceChildren();
  layer.style.left = x + 'px';
  layer.style.top = y + 'px';
  if (!motion.matches) {
    for (let index = 0; index < 7; index++) {
      const spark = document.createElement('span');
      spark.className = 'compaction-spark';
      spark.textContent = index % 3 === 0 ? '✦' : '·';
      spark.style.setProperty('--dx', destination.left + destination.width / 2 - x + 'px');
      spark.style.setProperty('--dy', destination.top + destination.height * .32 - y + 'px');
      spark.style.setProperty('--arc', -22 - index * 7 + 'px');
      spark.style.animationDelay = index * 65 + 'ms';
      layer.append(spark);
      setTimeout(() => spark.remove(), 1100);
    }
  }
  if (character.hidden || !state.showBubble || !report.hidden) {
    const amount = document.createElement('span');
    amount.className = 'compaction-amount';
    amount.textContent = '-' + contextTokenCount(savedTokens) + ' ' + label('CTX') + ' ✦';
    layer.append(amount);
    setTimeout(() => amount.remove(), 1800);
  }
}

function makeHearts(spark = false) {
  for (const [index, drift] of [-42, -3, 31].entries()) {
    const heart = document.createElement('span');
    heart.className = spark ? 'heart spark' : 'heart';
    heart.textContent = spark ? '✦' : '♥';
    heart.style.setProperty('--drift', drift + 'px');
    heart.style.animationDelay = index * 55 + 'ms';
    hearts.append(heart);
    setTimeout(() => heart.remove(), 1000);
  }
}

function render(next) {
  const previous = state;
  state = next;
  const visibilityChanged = previous?.showPet !== next.showPet;
  const pausedChanged = Boolean(previous?.systemPaused) !== Boolean(next.systemPaused);
  const motionChanged = Boolean(previous?.ignoreReducedMotion) !== Boolean(next.ignoreReducedMotion);
  document.documentElement.toggleAttribute('data-ignore-reduced-motion', Boolean(next.ignoreReducedMotion));
  const languageChanged = previous?.language !== next.language;
  if (previous?.side !== next.side) document.body.dataset.side = next.side;
  if (languageChanged) {
    document.documentElement.lang = next.language;
    document.title = label(role === 'quota' ? 'Quota Ring' : role === 'context' ? 'Context Ring' : role === 'cache' ? 'Cache Ring' : 'Desktop Pet');
    closeReport.title = label('Close');
    closeReport.setAttribute('aria-label', closeReport.title);
  }
  if (role !== 'character') {
    renderQuotaRing(next.showQuotaRing, next.quotaFraction, next.quotaLabel);
    renderContextRing(next.showContext, next.context, next.contextRingMode);
    renderCacheRing(next.showCache, next.context);
    popover.refresh();
    if (previous && next.compaction && (next.compaction.id !== previous.compaction?.id ||
        next.compaction.count !== previous.compaction?.count) && role === 'context') showCompaction(next.compaction);
    measureHitRegions();
    return;
  }
  const conversationChanged = previous?.conversationId !== next.conversationId;
  if (visibilityChanged) {
    character.hidden = !next.showPet;
  }
  if (languageChanged || previous?.characterId !== next.characterId || previous?.hasClickRings !== next.hasClickRings) {
    const name = next.characterId === 'claude' ? 'Claude-chan' : next.characterId === 'gpt' ? 'GPT-chan' : 'Gemini-chan';
    character.setAttribute('aria-label', label('Pet {name}', { name }));
    character.title = label(next.hasClickRings
      ? 'Click to pet & toggle rings · Drag to move · Right-click for actions'
      : 'Click to pet · Drag to move · Right-click for actions');
    toy.setAttribute('aria-label', label('Play with toy'));
    bubble.title = label('Pop speech bubble');
  }
  const characterChanged = previous?.characterId !== next.characterId;
  if (previous && (characterChanged || previous.activeSkinId !== next.activeSkinId)) {
    images.clear();
    refreshSkin = true;
  }
  const actionChanged = previous?.action.id !== next.action.id || previous.playbackToken !== next.playbackToken;
  const selectionChanged = previous?.actionSelectionRevision !== next.actionSelectionRevision;
  const toyStarted = Boolean(next.toy) && !previous?.toy;
  const immediate = characterChanged || selectionChanged || toyStarted || next.immediateAction || document.hidden || motion.matches;
  const patted = previous && previous.patCount !== next.patCount;
  if (next.showPet && (actionChanged || visibilityChanged || refreshSkin || selectionChanged)) {
    bubble.toggleAttribute('data-room', hasBubbleRoom(next.action, next.characterId));
    video.load(next.action, next.playbackToken, refreshSkin, immediate);
    refreshSkin = false;
  } else if (next.showPet && immediate) {
    video.flush?.();
  }
  if (visibilityChanged || pausedChanged || motionChanged || next.overlayRestored) syncAnimation();
  if (patted && next.showPet) {
    makeHearts();
    kick(-2.7);
  } else if (previous && previous.sleepyTapCount !== next.sleepyTapCount && next.showPet) kick(-1.25);
  else if (previous && actionChanged && !next.action.video) kick(-1.5);
  if (next.action.id !== 'sleeping') {
    if (activeQuote?.dream) hideQuote();
  }
  if (conversationChanged) {
    quotes.discardPending();
  }
  if (characterChanged || languageChanged || visibilityChanged) {
    quotes.reset();
    hideQuote();
  } else if (previous?.showBubble && !state.showBubble) {
    quotes.discardPending();
    if (!activeQuote?.interactive) hideQuote();
  }
  roleDuet.update(next);
  playToy.render(next.toy);
  if (previous?.toy && !next.toy) {
    hearts.querySelectorAll('.spark').forEach(particle => particle.remove());
  }
  if (previous && previous.toyBurst !== next.toyBurst && next.toy) makeHearts(true);
  if (next.showPet && actionChanged && next.action.id === 'eat_tokens') makeHearts(true);
  if (previous && next.showCompactionOnPet && next.compaction && (next.compaction.id !== previous.compaction?.id ||
      next.compaction.count !== previous.compaction?.count)) showCompaction(next.compaction);
  measureHitRegions();
  ensureTick();
}

// Chromium pointer screen coordinates are already global DIPs, irrespective
// of the BrowserWindow's page zoom or the display's device scale.
const screenPoint = ({ screenX, screenY }) => ({ x: screenX, y: screenY });

function bindDrag(element, kind) {
  element.addEventListener('pointerdown', event => {
    if (event.button !== 0 || press) return;
    if (element === character) roleDuet.stop();
    element.setPointerCapture(event.pointerId);
    press = { element, kind, id: event.pointerId, at: performance.now(), x: event.screenX,
      startX: event.screenX, startY: event.screenY,
      lastMove: event.timeStamp, tilt: 0 };
    api.startDrag(screenPoint(event));
    ensureTick();
  });
}

function cancelQueuedDragMove() {
  if (dragFrame !== undefined) {
    cancelAnimationFrame(dragFrame);
    dragFrame = undefined;
  }
  hasPendingDragMove = false;
}

function queueDragMove() {
  hasPendingDragMove = true;
  if (dragFrame !== undefined) return;
  dragFrame = requestAnimationFrame(() => {
    dragFrame = undefined;
    if (!press || !hasPendingDragMove) return;
    hasPendingDragMove = false;
    api.moveDrag();
  });
}

document.addEventListener('pointermove', event => {
  if (press?.id !== event.pointerId) return;
  if (!hostDragCursor || !press.moving) {
    const dx = event.screenX - press.x;
    const elapsed = Math.max(8, event.timeStamp - press.lastMove);
    press.tilt = clamp(dx / elapsed * 8, 10);
  }
  if (!press.moving) {
    const crossedThreshold = sample => Math.hypot(sample.screenX - press.startX, sample.screenY - press.startY) >= 5;
    press.moving = crossedThreshold(event);
    if (!press.moving) {
      const crossed = event.getCoalescedEvents?.().find(crossedThreshold);
      if (crossed) {
        press.moving = true;
        if (!hostDragCursor) api.moveDrag(screenPoint(crossed));
      }
    }
    if (press.moving) ensureTick();
  }
  press.x = event.screenX;
  press.lastMove = event.timeStamp;
  if (hostDragCursor) {
    if (press.moving) queueDragMove();
  } else {
    api.moveDrag(screenPoint(event));
  }
}, true);

document.addEventListener('pointerup', async event => {
  if (press?.id !== event.pointerId) return;
  cancelQueuedDragMove();
  const { kind, at, moving } = press;
  const short = performance.now() - at < 500;
  const alreadyLifted = lift > 0;
  landing = alreadyLifted;
  press = null;
  const moved = await api.finishDrag(hostDragCursor && moving ? undefined : screenPoint(event));
  if (kind) {
    if (!moved && short) popover.toggle(kind);
  } else if (moved && !alreadyLifted && !motion.matches) {
    lift = 31;
    landing = true;
  } else if (!moved && short) {
    api.toggleClickOverlays();
    api.headpat();
  }
  ensureTick();
}, true);

for (const event of ['pointercancel', 'lostpointercapture']) {
  document.addEventListener(event, ({ pointerId }) => {
    if (press?.id !== pointerId) return;
    cancelQueuedDragMove();
    landing = lift > 0;
    press = null;
    api.cancelDrag();
    ensureTick();
  }, true);
}

bindDrag(character);
for (const [kind, ring] of Object.entries(rings)) bindDrag(ring, kind);
bubble.addEventListener('click', popQuote);
bubble.addEventListener('keydown', event => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  popQuote();
});

character.addEventListener('click', event => {
  if (event.detail !== 0) return;
  api.toggleClickOverlays();
  api.headpat();
});
document.addEventListener('contextmenu', event => {
  event.preventDefault();
  api.menu();
});
character.addEventListener('dblclick', () => { if (state?.toy) api.putToyAway(); });
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  popover.close();
  if (state?.toy) api.putToyAway();
});
closeReport.addEventListener('click', () => popover.close());
window.addEventListener('resize', () => { positionReport(); measureHitRegions(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) roleDuet.stop(); syncAnimation(); measureHitRegions(); });
motion.addEventListener('change', syncAnimation);
const resizeObserver = new ResizeObserver(measureHitRegions);
resizeObserver.observe(character);
resizeObserver.observe(bubble);
resizeObserver.observe(report);
resizeObserver.observe(quotaRing);
resizeObserver.observe(contextRing);
resizeObserver.observe(cacheRing);

let gazeLayer = null;
if (typeof document.createElement === 'function' && typeof frames?.append === 'function') {
  gazeLayer = document.createElement('img');
  gazeLayer.className = 'gpt-gaze';
  gazeLayer.alt = '';
  gazeLayer.draggable = false;
  gazeLayer.hidden = true;
  frames.append(gazeLayer);
}
let gazeTimer;
let gazeDir = -1;
const gazeCache = new Map();

function gazeUrl(dir) {
  return `../assets/characters/gpt/look/look_${String(dir).padStart(2, '0')}.png`;
}

function showGazeDirection(dir) {
  if (!gazeLayer) return;
  const url = gazeUrl(dir);
  let pre = gazeCache.get(dir);
  if (!pre && typeof Image === 'function') {
    pre = new Image();
    pre.src = url;
    gazeCache.set(dir, pre);
  }
  const apply = () => {
    if (gazeDir !== dir || !isGazeEligible(state)) return;
    if (gazeLayer.getAttribute('src') !== url) gazeLayer.src = url;
    gazeLayer.hidden = false;
    frames.classList?.add('is-gazing');
  };
  if (!pre || (pre.complete && pre.naturalWidth > 0)) {
    apply();
  } else {
    pre.onload = apply;
  }
}

function clearGaze() {
  clearTimeout(gazeTimer);
  gazeTimer = undefined;
  if (!gazeLayer || (gazeDir === -1 && gazeLayer.hidden)) return;
  gazeDir = -1;
  gazeLayer.hidden = true;
  frames.classList?.remove('is-gazing');
}

function isGazeEligible(s) {
  return Boolean(s?.showPet && !s?.systemPaused && s?.characterId === 'gpt' &&
    (s?.action?.id === 'idle' || s?.action?.id === 'waiting') && !s?.toy);
}

function handleGazePointer(point) {
  playToy.movePointer(point);
  if (!gazeLayer || role !== 'character' || !point || !isGazeEligible(state)) {
    clearGaze();
    return;
  }
  const box = character.getBoundingClientRect();
  if (!box.width || !box.height) return;
  const dx = point.x - (box.left + box.width / 2);
  const dy = point.y - (box.top + box.height * 0.38);
  const dist = Math.hypot(dx, dy);
  if (dist < 12 || dist > 520) {
    clearGaze();
    return;
  }
  const dir = (Math.round(Math.atan2(dx, -dy) / (Math.PI / 8)) + 16) % 16;
  if (dir !== gazeDir || gazeLayer.hidden) {
    gazeDir = dir;
    showGazeDirection(dir);
  }
  clearTimeout(gazeTimer);
  gazeTimer = setTimeout(clearGaze, 2500);
}

async function init() {
  const initial = await api.init();
  role = initial.kind;
  hostDragCursor = initial.hostDragCursor === true;
  document.body.dataset.role = role;
  positionRing(initial.ring);
  api.onRingLayout(positionRing);
  api.onDismissReport(() => popover.close());
  document.body.style.setProperty('--sidebar-width', initial.sidebarWidth + 'px');
  api.onUpdate(next => {
    if (!isGazeEligible(next)) clearGaze();
    render(next);
  });
  api.onQuote(offerQuote);
  api.onChime(sound.play);
  api.onCursor(handleGazePointer);
  api.onMeasure(measureHitRegions);
  render(initial);
  if (role === 'quota') setInterval(() => {
    if (quotaRing.hidden || document.hidden) return;
    renderQuotaRing(state.showQuotaRing, state.quotaFraction, state.quotaLabel);
    if (!report.hidden) {
      updateQuotaReportMeters();
      positionReport();
    }
  }, 15_000);
  else if (role === 'context') setInterval(() => {
    if (report.hidden || !report.hasAttribute('data-context-report') || document.hidden) return;
    updateContextCacheTimer();
  }, 15_000);
  else if (role === 'cache') setInterval(() => {
    if (cacheRing.hidden || document.hidden) return;
    renderCacheRing(state.showCache, state.context);
    if (!report.hidden && report.hasAttribute('data-cache-report')) {
      updateCacheReport();
      positionReport();
    }
  }, 1_000);
  offerQuote(initial.quote);
  api.ready();
}

void init();

// Fork-only: dismissal and cooldown state for auto-starting the desktop pet.
import { readJson, withFileLock, writeJson } from '../runtime-paths.mjs';
import { desktopAutoStartPath } from './paths.mjs';

const autoStartDismissWindowMs = 12 * 3600_000;

export function isAutoStartDismissed(path = desktopAutoStartPath, now = Date.now(), signal = process.kill) {
  const state = readJson(path);
  if (!state?.dismissedAt) return false;
  if (Number.isSafeInteger(state.hostPid) && state.hostPid > 1) {
    try { signal(state.hostPid, 0); }
    catch (err) { if (err.code === 'ESRCH') return false; }
  }
  if (now - state.dismissedAt > autoStartDismissWindowMs) return false;
  return true;
}

export function markAutoStartDismissed(hostPid, path = desktopAutoStartPath, now = Date.now()) {
  return withFileLock(path, () => {
    const state = readJson(path) ?? {};
    writeJson(path, {
      ...state, dismissedAt: now,
      hostPid: Number.isSafeInteger(hostPid) && hostPid > 1 ? hostPid : null
    });
  });
}

export function clearAutoStartDismissed(path = desktopAutoStartPath) {
  return withFileLock(path, () => {
    const state = readJson(path);
    if (!state?.dismissedAt) return true;
    writeJson(path, { ...state, dismissedAt: null, hostPid: null });
    return true;
  });
}

export function claimAutoStartAttempt(path = desktopAutoStartPath, now = Date.now(), cooldownMs = 10_000) {
  return withFileLock(path, () => {
    const state = readJson(path) ?? {};
    if (Number.isFinite(state.lastAttemptAt) && now >= state.lastAttemptAt &&
        now - state.lastAttemptAt < cooldownMs) return false;
    writeJson(path, { ...state, dismissedAt: null, hostPid: null, lastAttemptAt: now });
    return true;
  });
}

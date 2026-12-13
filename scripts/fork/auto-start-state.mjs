// Fork-only: dismissal and cooldown state for auto-starting the desktop pet.
import { readJson, withFileLock, writeJson } from '../runtime-paths.mjs';
import { desktopAutoStartPath, desktopHostPath } from './paths.mjs';

const autoStartDismissWindowMs = 12 * 3600_000;

// On Windows, hooks run under a short-lived cmd.exe whose process.ppid exits immediately.
// The long-lived sidecar records its Antigravity host PID + sidecar PID here for hooks & desktop watchdog.
export function recordDesktopHost(path = desktopHostPath, { hostPid = process.ppid, sidecarPid = process.pid } = {}) {
  writeJson(path, { hostPid, sidecarPid });
}

function dismissedInState(state, now = Date.now(), signal = process.kill, currentHostPid) {
  if (!state?.dismissedAt) return false;
  if (Number.isSafeInteger(currentHostPid) && currentHostPid > 1 &&
      Number.isSafeInteger(state.hostPid) && state.hostPid > 1 && state.hostPid !== currentHostPid) {
    return false;
  }
  if (Number.isSafeInteger(state.hostPid) && state.hostPid > 1) {
    try { signal(state.hostPid, 0); }
    catch (err) { if (err.code === 'ESRCH') return false; }
  }
  if (now - state.dismissedAt > autoStartDismissWindowMs) return false;
  return true;
}

export function isAutoStartDismissed(path = desktopAutoStartPath, now = Date.now(), signal = process.kill, currentHostPid) {
  return dismissedInState(readJson(path), now, signal, currentHostPid);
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

export function claimAutoStartAttempt(path = desktopAutoStartPath, now = Date.now(), cooldownMs = 10_000, {
  signal = process.kill, currentHostPid, respectDismissal = false, dismissGuardMs = 0
} = {}) {
  return withFileLock(path, () => {
    const state = readJson(path) ?? {};
    if (respectDismissal && dismissedInState(state, now, signal, currentHostPid) &&
        (!dismissGuardMs || now - state.dismissedAt <= dismissGuardMs)) {
      return false;
    }
    if (Number.isFinite(state.lastAttemptAt) && now >= state.lastAttemptAt &&
        now - state.lastAttemptAt < cooldownMs) return false;
    writeJson(path, { ...state, dismissedAt: null, hostPid: null, lastAttemptAt: now });
    return true;
  });
}

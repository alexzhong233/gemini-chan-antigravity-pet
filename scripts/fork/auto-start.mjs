// Fork-only: launch the desktop pet alongside Antigravity when opted in.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../../desktop/logger.mjs';
import {
  claimAutoStartAttempt, desktopAutoStartPath, desktopMask, desktopPidPath, desktopRuntimeDir,
  readUnifiedConfig
} from '../runtime-paths.mjs';
import { launchDesktopDetached, liveDesktopInstance, recordedDesktopHost } from '../desktop-pet.mjs';

export function maybeAutoStartDesktop(event, now = Date.now(), {
  env = process.env, configPath, autoStartPath = desktopAutoStartPath, pidPath = desktopPidPath,
  sibling = fileURLToPath(new URL('../../desktop/', import.meta.url)),
  launcher = launchDesktopDetached, signal = process.kill, onError, hostPid, hostPath,
  platform = process.platform
} = {}) {
  if (event !== 'SessionStart' && event !== 'PreInvocation') return false;
  if (env.GEMINI_CHAN_DISABLE_AUTOSTART === '1') return false;
  const config = readUnifiedConfig(configPath);
  if (!config.autoStartDesktop || desktopMask(config) === 0) return false;
  if (liveDesktopInstance(pidPath, signal)) return false;
  // On Windows, hooks run under a short-lived cmd.exe, so bind to the host recorded
  // by the long-lived sidecar; if unrecorded, let the sidecar start the pet instead.
  const host = hostPid ?? (platform === 'win32' ? recordedDesktopHost(hostPath, signal) : process.ppid);
  if (!host) return false;
  if (!claimAutoStartAttempt(autoStartPath, now, undefined, {
    signal, currentHostPid: host, respectDismissal: true,
    dismissGuardMs: event === 'SessionStart' ? 5000 : 0
  })) return false;
  // Bind the pet to the Antigravity host so its watchdog exits the Electron
  // window if the host dies. The hook process is short-lived, so its own PID
  // would be a poor parent.
  return launcher(sibling, {
    pidPath, signal, hostPid: host,
    onError: onError ?? createLogger(join(dirname(desktopRuntimeDir), 'desktop.log'))
  });
}

// Fork-only: launch the desktop pet alongside Antigravity when opted in.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../../desktop/logger.mjs';
import {
  claimAutoStartAttempt, desktopAutoStartPath, desktopMask, desktopPidPath, desktopRuntimeDir,
  isAutoStartDismissed, readJson, readUnifiedConfig
} from '../runtime-paths.mjs';
import { launchDesktopDetached, liveDesktopInstance } from '../desktop-pet.mjs';

export function maybeAutoStartDesktop(event, now = Date.now(), {
  env = process.env, configPath, autoStartPath = desktopAutoStartPath, pidPath = desktopPidPath,
  sibling = fileURLToPath(new URL('../../desktop/', import.meta.url)),
  launcher = launchDesktopDetached, signal = process.kill, onError, hostPid = process.ppid
} = {}) {
  if (event !== 'SessionStart' && event !== 'PreInvocation') return false;
  if (env.GEMINI_CHAN_DISABLE_AUTOSTART === '1') return false;
  const config = readUnifiedConfig(configPath);
  if (!config.autoStartDesktop || desktopMask(config) === 0) return false;
  if (liveDesktopInstance(pidPath, signal)) return false;
  if (event === 'PreInvocation' && isAutoStartDismissed(autoStartPath, now, signal)) return false;
  if (event === 'SessionStart' && isAutoStartDismissed(autoStartPath, now, signal) &&
      now - (readJson(autoStartPath)?.dismissedAt ?? 0) <= 5000) return false;
  if (!claimAutoStartAttempt(autoStartPath, now)) return false;
  // Bind the pet to the Antigravity host so its watchdog exits the Electron
  // window if the host dies. The hook process is short-lived, so its own PID
  // would be a poor parent; process.ppid is the invoking Antigravity process.
  return launcher(sibling, {
    pidPath, signal, hostPid,
    onError: onError ?? createLogger(join(dirname(desktopRuntimeDir), 'desktop.log'))
  });
}

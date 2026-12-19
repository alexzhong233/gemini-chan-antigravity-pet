// Fork-only: runtime paths used by the fork features.
//
// The runtime directory is resolved with the exported pure helper instead of
// importing the computed constant, so runtime-paths.mjs can re-export these
// paths without a circular top-level dependency.
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveRuntimeDirectory } from '../runtime-paths.mjs';

const runtime = resolveRuntimeDirectory(process.env.GEMINI_CHAN_DATA_DIR, homedir());

export const desktopAutoStartPath = join(runtime, 'desktop-autostart.json');
export const desktopHostPath = join(runtime, 'desktop-host.json');
export const hookSockPath = process.platform === 'win32'
  ? `\\\\.\\pipe\\gemini-chan-hook-${createHash('sha1').update(runtime).digest('hex').slice(0, 12)}`
  : join(runtime, 'hook.sock');
export const pendingApprovalsPath = join(runtime, 'pending-approvals.json');
export const approvalDecisionsDir = join(runtime, 'approval-decisions');
export const agentApiPathFile = join(runtime, 'agentapi-path');
export const sidecarPosePath = join(runtime, 'sidecar-pose.json');

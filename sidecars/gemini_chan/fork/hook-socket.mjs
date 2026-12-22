// Fork-only: hook socket server.
//
// Antigravity hooks talk to the running sidecar over this socket instead of
// spawning a new Node process per event. The server lives here so the upstream
// sidecar entry point only keeps a small call.
import net from 'node:net';
import { chmodSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { handleHookPayloadAsync } from '../../../scripts/hook-bridge.mjs';
import { desktopRuntimeDir, hookSockPath } from '../../../scripts/runtime-paths.mjs';

const maxPayloadBytes = 2 * 1024 * 1024;

// Removes a stale socket left behind by a previous sidecar run.
export function clearStaleHookSocket() {
  try {
    mkdirSync(dirname(desktopRuntimeDir), { recursive: true, mode: 0o700 });
    unlinkSync(hookSockPath);
  } catch {}
}

// `readHookState` is injected so the caller keeps ownership of its own state
// file handling; `onHookPayload` runs after every handled payload and
// `onStopEvent` after a Stop hook.
export function startHookSocket({ readHookState, onHookPayload, onStopEvent }) {
  const hookServer = net.createServer(socket => {
    const chunks = [];
    let total = 0;
    let overflow = false;
    let handled = false;

    const finishWith = async (rawText) => {
      try {
        if (!overflow) {
          const raw = rawText.trim();
          if (raw) {
            const payload = JSON.parse(raw);
            const output = await handleHookPayloadAsync(payload);
            const stored = readHookState();
            onHookPayload?.(stored);
            if (payload?.hookEventName === 'Stop') onStopEvent?.(stored);
            if (output) socket.write(`${JSON.stringify(output)}\n`);
          }
        }
      } catch {}
      socket.end();
    };

    const tryCompleteJson = () => {
      if (overflow || total === 0) return null;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return null;
      const first = raw[0];
      const last = raw[raw.length - 1];
      if ((first === '{' && last === '}') || (first === '[' && last === ']')) {
        try {
          JSON.parse(raw);
          return raw;
        } catch {}
      }
      return null;
    };

    socket.on('data', chunk => {
      if (handled) return;
      const nulIdx = chunk.indexOf(0);
      const slice = nulIdx === -1 ? chunk : chunk.subarray(0, nulIdx);
      total += slice.length;
      if (total > maxPayloadBytes) {
        overflow = true;
      } else if (slice.length > 0) {
        chunks.push(slice);
      }
      if (nulIdx !== -1) {
        handled = true;
        void finishWith(overflow ? '' : Buffer.concat(chunks).toString('utf8'));
        return;
      }
      // Windows named pipes cannot half-close; also handle legacy clients that
      // send a complete JSON payload without a trailing NUL delimiter.
      if (process.platform === 'win32') {
        const complete = tryCompleteJson();
        if (complete !== null) {
          handled = true;
          void finishWith(complete);
        }
      }
    });
    socket.on('end', () => {
      if (handled) return;
      handled = true;
      void finishWith(overflow ? '' : Buffer.concat(chunks).toString('utf8'));
    });
    socket.on('error', () => {});
  });
  hookServer.on('error', () => {});
  hookServer.listen(hookSockPath, () => {
    try {
      chmodSync(hookSockPath, 0o600);
    } catch {}
  });
  hookServer.unref?.();

  return {
    server: hookServer,
    close() {
      try { hookServer.close(); } catch {}
      try { unlinkSync(hookSockPath); } catch {}
    }
  };
}

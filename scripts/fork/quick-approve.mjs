// Fork-only: opt-in Quick Approve gate for mutating tool calls.
//
// Everything in this directory is maintained by the fork and is not part of the
// upstream plugin. Upstream files import these modules through a few fixed
// lines, so upstream changes to the same files rarely conflict here.
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { unlinkSync } from 'node:fs';
import {
  approvalDecisionsDir, desktopPidPath, isApprovalId, isConversationId, pendingApprovalsPath,
  readJson, readUnifiedConfig, removePendingApproval, updateHookState, upsertPendingApproval
} from '../runtime-paths.mjs';
import { liveDesktopInstance } from '../desktop-pet.mjs';

const approvalWait = new Int32Array(new SharedArrayBuffer(4));

export function resolveApprovalOutput(decision, reason) {
  if (decision === 'approve') {
    return { decision: 'auto_approve', reason: reason || 'Approved from Gemini-chan desktop pet' };
  }
  if (decision === 'ask') {
    return { decision: 'ask', reason: reason || 'Deferred to Antigravity UI' };
  }
  if (decision === 'deny') {
    return { decision: 'deny', reason: reason || 'Denied from Gemini-chan desktop pet' };
  }
  return null;
}

function setSessionWaitingApproval(conversationId, waitingApproval) {
  const now = Date.now();
  updateHookState(conversationId, previous => {
    if (!previous) return null;
    return { ...previous, waitingApproval, updatedAt: now };
  }, now);
}

function prepareQuickApproval(payload, now, { isApprovalTool, summarizeToolCall }) {
  if (payload.hookEventName !== 'PreToolUse') return null;
  if (process.env.GEMINI_CHAN_DISABLE_APPROVAL_WAIT === '1') return null;
  const rawTool = payload.toolCall?.name;
  const tool = typeof rawTool === 'string' && /^[\w.:/-]{1,160}$/.test(rawTool)
    ? rawTool.toLowerCase().replace(/^(?:client:|mcp:[^:]+:|default_api:|cortex_step_type_)+/, '') : null;
  if (!isApprovalTool(tool, rawTool, payload.toolCall?.args)) return null;
  if (!readUnifiedConfig().quickApproveEnabled) return null;
  if (!liveDesktopInstance(desktopPidPath)) return null;

  const conversationId = payload.conversationId ?? payload.conversation_id;
  const id = isApprovalId(payload.toolCall?.id) ? payload.toolCall.id : randomUUID();
  const requestedTimeout = Number(process.env.GEMINI_CHAN_APPROVAL_TIMEOUT_MS);
  const waitMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
    ? Math.min(55_000, requestedTimeout) : 55_000;
  const expiresAt = now + waitMs;
  const rawCwd = typeof payload.cwd === 'string' && payload.cwd.trim()
    ? payload.cwd.trim()
    : (Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === 'string' && payload.workspacePaths[0].trim()
      ? payload.workspacePaths[0].trim() : null);
  const summary = summarizeToolCall(tool, payload.toolCall?.args);
  const entry = {
    id,
    conversationId: isConversationId(conversationId) ? conversationId : null,
    tool: tool || rawTool || 'tool',
    summary: summary || tool || 'Tool call',
    cwd: rawCwd,
    workspace: rawCwd ? basename(rawCwd) : null,
    hookPid: process.pid,
    createdAt: now,
    expiresAt
  };
  const decisionPath = join(approvalDecisionsDir, id + '.json');
  upsertPendingApproval(entry, pendingApprovalsPath, now);
  setSessionWaitingApproval(conversationId, { id, tool: entry.tool, summary: entry.summary, expiresAt });
  return { id, conversationId, expiresAt, decisionPath };
}

function cleanupQuickApproval(ctx) {
  removePendingApproval(ctx.id, pendingApprovalsPath, Date.now());
  try { unlinkSync(ctx.decisionPath); } catch {}
  setSessionWaitingApproval(ctx.conversationId, null);
}

// Blocking variant used by the CLI hook entry point.
export function maybeWaitForQuickApproval(payload, now, helpers) {
  const ctx = prepareQuickApproval(payload, now, helpers);
  if (!ctx) return null;
  try {
    for (;;) {
      const decision = readJson(ctx.decisionPath);
      if (decision && decision.id === ctx.id) {
        return resolveApprovalOutput(decision.decision, decision.reason);
      }
      if (Date.now() >= ctx.expiresAt || !liveDesktopInstance(desktopPidPath)) return null;
      Atomics.wait(approvalWait, 0, 0, 100);
    }
  } finally {
    cleanupQuickApproval(ctx);
  }
}

// Async variant used by the sidecar hook socket handler.
export async function maybeWaitForQuickApprovalAsync(payload, now, helpers) {
  const ctx = prepareQuickApproval(payload, now, helpers);
  if (!ctx) return null;
  try {
    for (;;) {
      const decision = readJson(ctx.decisionPath);
      if (decision && decision.id === ctx.id) {
        return resolveApprovalOutput(decision.decision, decision.reason);
      }
      if (Date.now() >= ctx.expiresAt || !liveDesktopInstance(desktopPidPath)) return null;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  } finally {
    cleanupQuickApproval(ctx);
  }
}

// Fork-only: pending tool approvals exchanged between the hook and the pet.
import { join } from 'node:path';
import { readJson, withFileLock, writeJson } from '../runtime-paths.mjs';
import { approvalDecisionsDir, pendingApprovalsPath } from './paths.mjs';

export function isApprovalId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(id);
}

function isLiveHookPid(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

function filterPendingApprovals(entries, now) {
  return (Array.isArray(entries) ? entries : [])
    .filter(item => item && isApprovalId(item.id) && Number.isFinite(item.expiresAt) && item.expiresAt > now && isLiveHookPid(item.hookPid))
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

export function readPendingApprovals(path = pendingApprovalsPath, now = Date.now()) {
  const stored = readJson(path);
  return filterPendingApprovals(stored?.items ?? stored, now);
}

export function upsertPendingApproval(entry, path = pendingApprovalsPath, now = Date.now()) {
  if (!entry || !isApprovalId(entry.id) || !Number.isFinite(entry.expiresAt) || entry.expiresAt <= now) return false;
  return withFileLock(path, () => {
    const existing = readPendingApprovals(path, now).filter(item => item.id !== entry.id);
    existing.push({ ...entry, createdAt: entry.createdAt ?? now });
    writeJson(path, { items: filterPendingApprovals(existing, now), updatedAt: now });
    return true;
  });
}

export function removePendingApproval(id, path = pendingApprovalsPath, now = Date.now()) {
  if (!isApprovalId(id)) return false;
  return withFileLock(path, () => {
    const existing = readPendingApprovals(path, now).filter(item => item.id !== id);
    writeJson(path, { items: existing, updatedAt: now });
    return true;
  });
}

export function writeApprovalDecision(id, decision, reason, dir = approvalDecisionsDir, pendingPath = pendingApprovalsPath) {
  if (!isApprovalId(id) || !['approve', 'ask', 'deny'].includes(decision)) return false;
  writeJson(join(dir, id + '.json'), {
    id,
    decision,
    ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim().slice(0, 240) } : {}),
    decidedAt: Date.now()
  });
  removePendingApproval(id, pendingPath);
  return true;
}

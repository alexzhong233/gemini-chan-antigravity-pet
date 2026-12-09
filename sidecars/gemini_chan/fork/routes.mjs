// Fork-only: conversation hub and quick-approve API routes.
//
// Registering these through one function keeps the upstream sidecar entry
// point free of fork route code.
import { writeApprovalDecision } from '../../../scripts/fork/approvals.mjs';
import {
  listLiveConversations, sendQuickReply, startQuickChat
} from '../../../scripts/conversation-bridge.mjs';

export function registerForkRoutes(app, { jsonResponse }) {
  const transcriptCache = new Map();

  app.api('/api/conversations', async () => jsonResponse(await listLiveConversations({ transcriptCache })), 'GET');

  app.api('/api/conversations/reply', async data => {
    const result = await sendQuickReply({
      conversationId: data?.conversationId,
      prompt: data?.prompt,
      cwd: data?.cwd
    });
    return jsonResponse(result, result.ok ? 200 : 400);
  }, 'POST');

  app.api('/api/conversations/new', async data => {
    const result = await startQuickChat({
      prompt: data?.prompt,
      cwd: data?.cwd,
      projectId: data?.projectId
    });
    return jsonResponse(result, result.ok ? 200 : 400);
  }, 'POST');

  app.api('/api/approvals/decide', data => {
    const ok = writeApprovalDecision(data?.id, data?.decision, data?.reason);
    return jsonResponse({ ok }, ok ? 200 : 400);
  }, 'POST');
}

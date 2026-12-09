const MAX_FINISHED_RUNS = 12;

/** Activity outside Run-Sets for sessions the active workspace already owns. */
export function listRunActivity({
  sessions, conversationId, activeTurns, lastTurnResults, pendingPermissions,
}) {
  const permissions = new Map(pendingPermissions.map((entry) => [entry.sessionId, entry]));
  const ongoing = [];
  const finished = [];
  for (const session of sessions) {
    if (session.batchId || (conversationId && session.conversationId && session.conversationId !== conversationId)) continue;
    const { sessionId, agentId, title, updatedAt } = session;
    const run = { sessionId, agentId, title, updatedAt };
    const turn = activeTurns.get(sessionId);
    if (turn) {
      const permission = permissions.get(sessionId);
      ongoing.push({
        ...run,
        status: permission ? 'needs_permission' : 'running',
        ...(permission ? { permissionTitle: permission.title } : {}),
      });
      continue;
    }
    const result = lastTurnResults.get(sessionId);
    if (result) {
      finished.push({ ...run, status: result.status === 'needs_permission' ? 'blocked' : result.status });
    } else if (session.lastSource === 'headless') {
      finished.push({ ...run, status: 'finished' });
    }
  }
  return [...ongoing, ...finished.slice(0, MAX_FINISHED_RUNS)];
}

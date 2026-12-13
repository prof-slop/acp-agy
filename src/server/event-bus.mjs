// High-frequency streaming events that may be coalesced into one poll response.
// Everything else (permissions, agent status, turn lifecycle, session changes) wakes pollers immediately.
const COALESCED_EVENT_TYPES = new Set(['session/delta', 'session/item']);

export function createEventBus({ maxEvents = 1000, wakeDelayMs = 40, pollerTtlMs = 5 * 60_000, onPermissionRecord } = {}) {
  let seq = 0;
  let nextPermId = 1;
  let nextElicitId = 1;
  const events = [];
  const waiters = new Set();
  const pendingPermissions = new Map();
  const pendingElicitations = new Map();
  const pollerLastSeen = new Map();
  // #77: optional hook (wired by the hub) that persists a compact transcript record
  // for each resolved permission and emits it as `session/item`.
  let permissionRecorder = typeof onPermissionRecord === 'function' ? onPermissionRecord : null;

  function setPermissionRecorder(fn) {
    permissionRecorder = typeof fn === 'function' ? fn : null;
  }

  let wakeTimer = null;

  function clearWakeTimer() {
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
  }

  function scheduleWake() {
    if (wakeTimer || waiters.size === 0) return;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      wakeWaiters();
    }, wakeDelayMs);
    wakeTimer.unref?.();
  }

  function wakeWaiters() {
    clearWakeTimer();
    if (waiters.size === 0) return;
    const current = Array.from(waiters);
    waiters.clear();
    for (const wake of current) wake();
  }

  function getSeq() {
    return seq;
  }

  function pruneStalePollers(now = Date.now()) {
    const ttl = Math.max(50, Number(pollerTtlMs) || 5 * 60_000);
    const cutoff = now - ttl;
    for (const [key, ts] of pollerLastSeen.entries()) {
      if (ts < cutoff) pollerLastSeen.delete(key);
    }
  }

  function markPollerSeen(viewId = 'default') {
    const now = Date.now();
    pruneStalePollers(now);
    const key = String(viewId || 'default');
    pollerLastSeen.set(key, now);
  }

  function hasActiveUiPoller(windowMs = 15_000) {
    const now = Date.now();
    pruneStalePollers(now);
    const cutoff = now - Math.max(100, Number(windowMs) || 15_000);
    for (const ts of pollerLastSeen.values()) {
      if (ts >= cutoff) return true;
    }
    return false;
  }

  function getPollerCount() {
    return pollerLastSeen.size;
  }

  function push(type, payload = {}) {
    seq += 1;
    const event = {
      seq,
      ts: Date.now(),
      type,
      payload,
    };
    events.push(event);
    if (events.length > maxEvents) {
      events.splice(0, events.length - maxEvents);
    }
    if (wakeDelayMs > 0 && COALESCED_EVENT_TYPES.has(type)) scheduleWake();
    else wakeWaiters();
    return event;
  }

  function listPendingPermissions() {
    return Array.from(pendingPermissions.values()).map(({ permissionId, sessionId, agentId, title, kind, detail, options, createdAt }) => ({
      permissionId,
      sessionId,
      agentId,
      title,
      kind,
      detail,
      options,
      createdAt,
    }));
  }

  function enqueuePermission({ sessionId, agentId, title, kind = 'other', detail = '', options = [] }) {
    const permissionId = `perm_${nextPermId++}`;
    let resolvePromise;
    const promise = new Promise((resolve) => {
      resolvePromise = resolve;
    });
    const entry = {
      permissionId,
      sessionId: String(sessionId || ''),
      agentId: String(agentId || ''),
      title: String(title || 'Permission requested'),
      kind: String(kind || 'other'),
      detail: String(detail || ''),
      options: Array.isArray(options) ? options : [],
      createdAt: Date.now(),
      resolve: resolvePromise,
    };
    pendingPermissions.set(permissionId, entry);
    push('permission/requested', {
      permissionId: entry.permissionId,
      sessionId: entry.sessionId,
      agentId: entry.agentId,
      title: entry.title,
      kind: entry.kind,
      detail: entry.detail,
      options: entry.options,
      createdAt: entry.createdAt,
    });
    return { permissionId, promise };
  }

  // #77: classify a selected option into 'allowed' | 'denied' from the option kind
  // (falling back to the option's id/name when the kind is missing).
  function decisionFromOption(option, optionId) {
    const kind = String(option?.kind || '').toLowerCase();
    if (kind.startsWith('allow')) return 'allowed';
    if (kind.startsWith('reject') || kind.startsWith('deny')) return 'denied';
    const label = String(option?.name || optionId || '').toLowerCase();
    return /reject|deny|don'?t/.test(label) ? 'denied' : 'allowed';
  }

  function permissionMetaFor(entry, normalized) {
    if (normalized.outcome !== 'selected') {
      return { decision: 'cancelled', optionId: null, optionName: null, optionKind: null };
    }
    const option = entry.options.find((o) => o && o.optionId === normalized.optionId) || null;
    return {
      decision: decisionFromOption(option, normalized.optionId),
      optionId: normalized.optionId,
      optionName: option?.name ? String(option.name) : normalized.optionId,
      optionKind: option?.kind ? String(option.kind) : null,
    };
  }

  function emitPermissionRecord(entry, meta) {
    if (!permissionRecorder || !entry.sessionId) return;
    const item = {
      id: `permrec_${entry.createdAt}_${entry.permissionId}`,
      kind: 'permission',
      title: entry.title,
      decision: meta.decision,
      optionName: meta.optionName,
      optionKind: meta.optionKind,
      ts: Date.now(),
    };
    try {
      permissionRecorder(entry.sessionId, item);
    } catch {
      // Recording is best-effort; never break permission resolution.
    }
  }

  function respondPermission(permissionId, outcome) {
    const key = String(permissionId || '').trim();
    const entry = pendingPermissions.get(key);
    if (!entry) {
      return { ok: false, error: `Permission request "${key}" not found or already resolved.` };
    }
    pendingPermissions.delete(key);
    const normalized =
      outcome && outcome.outcome === 'selected' && typeof outcome.optionId === 'string' && outcome.optionId.trim()
        ? { outcome: 'selected', optionId: outcome.optionId.trim() }
        : { outcome: 'cancelled', reason: outcome?.reason || 'cancelled' };
    entry.resolve(normalized);
    const meta = permissionMetaFor(entry, normalized);
    // #77: additive metadata on top of the original shape (permissionId/sessionId/outcome stay intact).
    push('permission/resolved', {
      permissionId: key,
      sessionId: entry.sessionId,
      outcome: normalized,
      title: entry.title,
      kind: entry.kind,
      decision: meta.decision,
      optionId: meta.optionId,
      optionName: meta.optionName,
      optionKind: meta.optionKind,
    });
    emitPermissionRecord(entry, meta);
    return { ok: true, outcome: normalized };
  }

  function cancelSessionPermissions(sessionId, reason = 'cancelled') {
    const target = String(sessionId || '');
    for (const [key, entry] of Array.from(pendingPermissions.entries())) {
      if (entry.sessionId === target) {
        pendingPermissions.delete(key);
        const outcome = { outcome: 'cancelled', reason };
        entry.resolve(outcome);
        const meta = permissionMetaFor(entry, outcome);
        push('permission/resolved', {
          permissionId: key,
          sessionId: entry.sessionId,
          outcome,
          title: entry.title,
          kind: entry.kind,
          decision: meta.decision,
          optionId: meta.optionId,
          optionName: meta.optionName,
          optionKind: meta.optionKind,
        });
        emitPermissionRecord(entry, meta);
      }
    }
  }

  // #156: pending ACP form elicitations (agent questions), queued for the UI
  // exactly like permissions. The promise settles with the validated
  // response ({ action: 'accept', content } | { action: 'decline' | 'cancel' })
  // that the ACP handler returns to the agent verbatim.
  function listPendingElicitations() {
    return Array.from(pendingElicitations.values()).map(
      ({ elicitationId, sessionId, agentId, toolCallId, message, requestedSchema, createdAt }) => ({
        elicitationId,
        sessionId,
        agentId,
        toolCallId,
        message,
        requestedSchema,
        createdAt,
      }),
    );
  }

  function enqueueElicitation({ sessionId, agentId, toolCallId, message, requestedSchema }) {
    const elicitationId = `elicit_${nextElicitId++}`;
    let resolvePromise;
    const promise = new Promise((resolve) => {
      resolvePromise = resolve;
    });
    const entry = {
      elicitationId,
      sessionId: String(sessionId || ''),
      agentId: String(agentId || ''),
      toolCallId: toolCallId || null,
      message: String(message || ''),
      requestedSchema: requestedSchema && typeof requestedSchema === 'object' ? requestedSchema : null,
      createdAt: Date.now(),
      resolve: resolvePromise,
    };
    pendingElicitations.set(elicitationId, entry);
    push('elicitation/requested', {
      elicitationId: entry.elicitationId,
      sessionId: entry.sessionId,
      agentId: entry.agentId,
      toolCallId: entry.toolCallId,
      message: entry.message,
      requestedSchema: entry.requestedSchema,
      createdAt: entry.createdAt,
    });
    return { elicitationId, promise };
  }

  function sanitizeElicitationContent(content) {
    if (!content || typeof content !== 'object' || Array.isArray(content)) return {};
    const out = {};
    for (const [key, value] of Object.entries(content)) {
      if (typeof value === 'string' || typeof value === 'boolean') out[key] = value;
      else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
      else if (Array.isArray(value)) {
        out[key] = value
          .filter((item) => ['string', 'number', 'boolean'].includes(typeof item))
          .map((item) => String(item));
      }
    }
    return out;
  }

  function respondElicitation(elicitationId, response) {
    const key = String(elicitationId || '').trim();
    const entry = pendingElicitations.get(key);
    if (!entry) {
      return { ok: false, error: `Elicitation request "${key}" not found or already resolved.` };
    }
    pendingElicitations.delete(key);
    const action = response?.action === 'accept' ? 'accept' : response?.action === 'decline' ? 'decline' : 'cancel';
    const normalized =
      action === 'accept' ? { action, content: sanitizeElicitationContent(response.content) } : { action };
    entry.resolve(normalized);
    push('elicitation/resolved', { elicitationId: key, sessionId: entry.sessionId, action });
    return { ok: true, response: normalized };
  }

  function cancelSessionElicitations(sessionId, reason = 'cancelled') {
    const target = String(sessionId || '');
    for (const [key, entry] of Array.from(pendingElicitations.entries())) {
      if (entry.sessionId === target) {
        pendingElicitations.delete(key);
        entry.resolve({ action: 'cancel' });
        push('elicitation/resolved', { elicitationId: key, sessionId: entry.sessionId, action: 'cancel', reason });
      }
    }
  }

  async function poll(afterSeq = 0, timeoutMs = 12_000, viewId = 'default') {
    markPollerSeen(viewId);
    const cursor = Number.isFinite(Number(afterSeq)) ? Number(afterSeq) : 0;
    const boundedTimeout = Math.max(50, Math.min(15_000, Number(timeoutMs) || 12_000));

    const slice = () => events.filter((e) => e.seq > cursor);
    const meta = () => {
      const oldestSeq = events.length > 0 ? events[0].seq : seq;
      // A cursor ahead of this server belongs to a previous instance. Force a
      // bootstrap immediately, including on SSE where empty polls are suppressed.
      const truncated = cursor > seq || (cursor > 0 && events.length > 0 && oldestSeq > cursor + 1);
      return { oldestSeq, truncated };
    };
    const immediate = slice();
    const immediateMeta = meta();
    if (immediate.length > 0 || immediateMeta.truncated) {
      return {
        seq,
        oldestSeq: immediateMeta.oldestSeq,
        truncated: immediateMeta.truncated,
        events: immediate,
        pendingPermissions: listPendingPermissions(),
        pendingElicitations: listPendingElicitations(),
      };
    }

    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        waiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, boundedTimeout);
      waiters.add(finish);
    });

    markPollerSeen(viewId);
    const finalMeta = meta();
    return {
      seq,
      oldestSeq: finalMeta.oldestSeq,
      truncated: finalMeta.truncated,
      events: slice(),
      pendingPermissions: listPendingPermissions(),
      pendingElicitations: listPendingElicitations(),
    };
  }

  return {
    push,
    poll,
    getSeq,
    markPollerSeen,
    hasActiveUiPoller,
    getPollerCount,
    setPermissionRecorder,
    enqueuePermission,
    respondPermission,
    cancelSessionPermissions,
    listPendingPermissions,
    enqueueElicitation,
    respondElicitation,
    cancelSessionElicitations,
    listPendingElicitations,
  };
}

// High-frequency streaming events that may be coalesced into one poll response.
// Everything else (permissions, agent status, turn lifecycle, session changes) wakes pollers immediately.
const COALESCED_EVENT_TYPES = new Set(['session/delta', 'session/item']);

export function createEventBus({ maxEvents = 1000, wakeDelayMs = 40, pollerTtlMs = 5 * 60_000 } = {}) {
  let seq = 0;
  let nextPermId = 1;
  const events = [];
  const waiters = new Set();
  const pendingPermissions = new Map();
  const pollerLastSeen = new Map();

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
    push('permission/resolved', {
      permissionId: key,
      sessionId: entry.sessionId,
      outcome: normalized,
    });
    return { ok: true, outcome: normalized };
  }

  function cancelSessionPermissions(sessionId, reason = 'cancelled') {
    const target = String(sessionId || '');
    for (const [key, entry] of Array.from(pendingPermissions.entries())) {
      if (entry.sessionId === target) {
        pendingPermissions.delete(key);
        const outcome = { outcome: 'cancelled', reason };
        entry.resolve(outcome);
        push('permission/resolved', {
          permissionId: key,
          sessionId: entry.sessionId,
          outcome,
        });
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
      const truncated = cursor > 0 && events.length > 0 && oldestSeq > cursor + 1;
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
    };
  }

  return {
    push,
    poll,
    getSeq,
    markPollerSeen,
    hasActiveUiPoller,
    getPollerCount,
    enqueuePermission,
    respondPermission,
    cancelSessionPermissions,
    listPendingPermissions,
  };
}

// #99: queued follow-up prompts per session, mirrored into the durable draft
// store. Queues restored after a server restart are PAUSED: they never auto-fire
// (their originating turn is gone) until an explicit Resume. Clear drops them.
export const MAX_QUEUED_PROMPTS = 10;
const PREVIEW_CHARS = 80;
const MAX_PREVIEWS = 3;

export function createPromptQueue({ draftStore, eventBus, sessionExists = () => true }) {
  const queues = new Map(); // sessionId -> Array<{ queueId, text, source, mode, modelId, queuedAt }>
  const paused = new Set();

  for (const [sessionId, q] of Object.entries(draftStore?.listQueues?.() || {})) {
    if (!sessionExists(sessionId)) {
      draftStore.setQueue(sessionId, []);
      continue;
    }
    queues.set(sessionId, q.items.slice());
    paused.add(sessionId); // restart safety: never auto-fire restored work
  }

  const persist = (sessionId) => draftStore?.setQueue?.(sessionId, queues.get(sessionId) || [], paused.has(sessionId));

  function state(sessionId) {
    const q = queues.get(sessionId) || [];
    return {
      count: q.length,
      paused: q.length > 0 && paused.has(sessionId),
      previews: q.slice(0, MAX_PREVIEWS).map((i) => String(i.text).slice(0, PREVIEW_CHARS)),
    };
  }

  function emit(sessionId) {
    const s = state(sessionId);
    eventBus.push('session/queue', { sessionId, ...s, preview: s.previews[0] || null });
  }

  return {
    state,
    emit,
    length: (sessionId) => (queues.get(sessionId) || []).length,
    isPaused: (sessionId) => paused.has(sessionId),
    list: (sessionId) => (queues.get(sessionId) || []).slice(),
    allStates() {
      const out = {};
      for (const sessionId of queues.keys()) out[sessionId] = state(sessionId);
      return out;
    },
    push(sessionId, item) {
      const q = queues.get(sessionId) || [];
      q.push(item);
      queues.set(sessionId, q);
      persist(sessionId);
      emit(sessionId);
      return q.length;
    },
    /** Next item to auto-drain; null when empty or paused. */
    shift(sessionId) {
      if (paused.has(sessionId)) return null;
      const q = queues.get(sessionId);
      if (!q || q.length === 0) return null;
      const next = q.shift();
      if (q.length === 0) queues.delete(sessionId);
      persist(sessionId);
      emit(sessionId);
      return next;
    },
    clear(sessionId) {
      const had = queues.has(sessionId);
      queues.delete(sessionId);
      paused.delete(sessionId);
      persist(sessionId);
      if (had) emit(sessionId);
      return had;
    },
    /** Unpause; returns the state. The caller decides whether to start the next turn now. */
    resume(sessionId) {
      paused.delete(sessionId);
      persist(sessionId);
      emit(sessionId);
      return state(sessionId);
    },
    /** Drop in-memory state on session delete / hub close without touching other sessions' persisted data. */
    forget(sessionId, { persistDeletion = true } = {}) {
      queues.delete(sessionId);
      paused.delete(sessionId);
      if (persistDeletion) draftStore?.deleteSession?.(sessionId);
    },
    /** Hub close: keep the durable copy, drop memory. */
    releaseAll() {
      queues.clear();
      paused.clear();
    },
  };
}

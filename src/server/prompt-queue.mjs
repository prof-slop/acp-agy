// #99: queued follow-up prompts per session, mirrored into the durable draft
// store. Queues restored after a server restart are PAUSED: they never auto-fire
// (their originating turn is gone) until an explicit Resume. Clear drops them.
// #151: items are addressed by their stable `queueId`, never by index or text:
// once an item has been shifted into a running turn, edit/move/remove on that id
// must be a no-op so a stale editor can never mutate the next prompt.
export const MAX_QUEUED_PROMPTS = 10;
const PREVIEW_CHARS = 80;
const MAX_PREVIEWS = 3;

/** Defensive copy so callers (editor tools) cannot mutate queue metadata in place. */
function copyItem(item) {
  return {
    ...item,
    ...(Array.isArray(item.files) ? { files: item.files.slice() } : {}),
    ...(item.effort && typeof item.effort === 'object' ? { effort: { ...item.effort } } : {}),
  };
}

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
    /**
     * #151: detailed view for the queued-prompt editor. `state()` stays compact for
     * events/bootstrap; only an explicitly opened editor asks for full items.
     */
    details(sessionId) {
      return {
        ...state(sessionId),
        items: (queues.get(sessionId) || []).map(copyItem),
      };
    },
    /**
     * #151: edit one waiting prompt's text in place. Attachments, source, mode,
     * model and effort are preserved; the FIFO position does not change.
     * Returns { ok:false, reason } without touching the queue when the item is
     * missing (e.g. it already started) or the text is blank; unchanged text is
     * reported as an ok:true, changed:false no-op.
     */
    update(sessionId, queueId, text) {
      const q = queues.get(sessionId);
      if (!q) return { ok: false, reason: 'item_not_found' };
      const idx = q.findIndex((item) => item.queueId === queueId);
      if (idx === -1) return { ok: false, reason: 'item_not_found' };
      const nextText = typeof text === 'string' ? text.trim() : '';
      if (!nextText) return { ok: false, reason: 'invalid_text' };
      const current = q[idx];
      if (current.text === nextText) return { ok: true, changed: false, reason: 'unchanged', item: copyItem(current) };
      q[idx] = { ...current, text: nextText, editedAt: Date.now() };
      persist(sessionId);
      emit(sessionId);
      return { ok: true, changed: true, item: copyItem(q[idx]) };
    },
    /**
     * #151: swap one waiting prompt with its neighbour. `direction` is
     * "earlier" (toward the head) or "later" (toward the tail); moving past an
     * edge is a documented no-op. The item keeps every metadata field.
     */
    move(sessionId, queueId, direction) {
      const q = queues.get(sessionId);
      if (!q) return { ok: false, reason: 'item_not_found' };
      const idx = q.findIndex((item) => item.queueId === queueId);
      if (idx === -1) return { ok: false, reason: 'item_not_found' };
      const delta = direction === 'earlier' ? -1 : direction === 'later' ? 1 : 0;
      if (delta === 0) return { ok: false, reason: 'invalid_direction' };
      const target = idx + delta;
      if (target < 0 || target >= q.length) return { ok: true, changed: false, reason: 'boundary', item: copyItem(q[idx]) };
      const [item] = q.splice(idx, 1);
      q.splice(target, 0, item);
      persist(sessionId);
      emit(sessionId);
      return { ok: true, changed: true, item: copyItem(item), from: idx, to: target };
    },
    /**
     * #151: drop exactly one waiting prompt by id. Removing the last item also
     * clears the paused flag so a later prompt is not silently resurrected paused.
     * Missing ids are a no-op, never a shift of the next item.
     */
    remove(sessionId, queueId) {
      const q = queues.get(sessionId);
      if (!q) return { ok: false, reason: 'item_not_found' };
      const idx = q.findIndex((item) => item.queueId === queueId);
      if (idx === -1) return { ok: false, reason: 'item_not_found' };
      const [item] = q.splice(idx, 1);
      if (q.length === 0) {
        queues.delete(sessionId);
        paused.delete(sessionId);
      }
      persist(sessionId);
      emit(sessionId);
      return { ok: true, changed: true, item: copyItem(item) };
    },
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

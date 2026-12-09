import type { TranscriptItem } from './types';

export interface TranscriptEvent {
  type?: string;
  payload?: any;
}

/**
 * Applies all active-session `session/delta` and `session/item` events in a single pass,
 * allocating at most one shallow copy of `prev` (or returning `prev` unchanged if nothing matched).
 */
export function applyTranscriptEvents(
  prev: TranscriptItem[],
  events: TranscriptEvent[],
  activeSessionId: string | null,
): TranscriptItem[] {
  if (!activeSessionId || !Array.isArray(events) || events.length === 0) {
    return prev;
  }

  let next: TranscriptItem[] | null = null;
  let indexById: Map<string, number> | null = null;

  const ensureWorkingCopy = () => {
    if (next && indexById) return;
    next = prev.slice();
    indexById = new Map<string, number>();
    for (let i = 0; i < next.length; i += 1) {
      indexById.set(next[i].id, i);
    }
  };

  for (const evt of events) {
    if (!evt) continue;
    if (evt.type === 'session/delta' && evt.payload?.id) {
      if (evt.payload.sessionId !== activeSessionId) continue;
      ensureWorkingCopy();
      const { id, turnId, kind, agentId, modelId, delta, durationMs, streaming } = evt.payload;
      const idx = indexById!.get(id);
      if (idx !== undefined) {
        const cur = next![idx];
        next![idx] = {
          ...cur,
          text: `${cur.text || ''}${delta || ''}`,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(modelId && !cur.modelId ? { modelId } : {}),
          streaming: Boolean(streaming),
        };
      } else {
        const created: TranscriptItem = {
          id,
          turnId,
          kind,
          agentId,
          ...(modelId ? { modelId } : {}),
          text: String(delta || ''),
          durationMs,
          streaming: Boolean(streaming),
        };
        indexById!.set(id, next!.length);
        next!.push(created);
      }
    } else if (evt.type === 'session/item' && evt.payload?.item) {
      if (evt.payload.sessionId !== activeSessionId) continue;
      ensureWorkingCopy();
      const incoming = evt.payload.item as TranscriptItem;
      const idx = indexById!.get(incoming.id);
      if (idx !== undefined) {
        next![idx] = incoming;
      } else {
        indexById!.set(incoming.id, next!.length);
        next!.push(incoming);
      }
    }
  }

  return next ?? prev;
}

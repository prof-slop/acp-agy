/**
 * #136: sessions whose tab the user closed with ×. Closing only hides the tab; the
 * session stays in History and its tab returns as soon as it becomes active again.
 * Persisted like tab order so closed tabs stay closed across pane reloads.
 */
export const MAX_CLOSED_TABS = 200;
const STORAGE_KEY = 'acp-agy:closedTabs';

export function addClosedTab(ids: string[], sessionId: string): string[] {
  const next = [...ids.filter((id) => id !== sessionId), sessionId];
  return next.length > MAX_CLOSED_TABS ? next.slice(next.length - MAX_CLOSED_TABS) : next;
}

export function reopenClosedTab(ids: string[], sessionId: string | null | undefined): string[] {
  return sessionId && ids.includes(sessionId) ? ids.filter((id) => id !== sessionId) : ids;
}

export function loadClosedTabs(): string[] {
  try {
    const raw = typeof window !== 'undefined' ? window.localStorage?.getItem(STORAGE_KEY) : null;
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string').slice(-MAX_CLOSED_TABS) : [];
  } catch {
    return [];
  }
}

export function saveClosedTabs(ids: string[]): void {
  try {
    if (typeof window !== 'undefined') window.localStorage?.setItem(STORAGE_KEY, JSON.stringify(ids));
  } catch {
    // Storage may be unavailable (sandboxed iframe); closing still works for this session.
  }
}

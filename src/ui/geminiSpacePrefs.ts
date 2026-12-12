/**
 * #179: per-conversation UI prefs for the Gemini space, kept in localStorage like tab order
 * and closed tabs: which space (Chats / Gemini) the pane shows, and which finished agents the
 * user cleared from the space (the sessions stay in History).
 */
export type Space = 'chats' | 'gemini';

const SPACE_PREFIX = 'acp-agy:space:';
const CLEARED_PREFIX = 'acp-agy:geminiCleared:';
export const MAX_CLEARED_AGENTS = 200;

function storage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? (window.localStorage ?? null) : null;
  } catch {
    return null;
  }
}

function scope(conversationId: string | null | undefined): string {
  return conversationId || '_global';
}

export function loadSpace(conversationId: string | null | undefined): Space {
  try {
    return storage()?.getItem(SPACE_PREFIX + scope(conversationId)) === 'gemini' ? 'gemini' : 'chats';
  } catch {
    return 'chats';
  }
}

export function saveSpace(conversationId: string | null | undefined, space: Space): void {
  try {
    storage()?.setItem(SPACE_PREFIX + scope(conversationId), space);
  } catch {
    // Storage may be unavailable (sandboxed iframe); the choice still holds for this session.
  }
}

export function addClearedAgents(ids: string[], more: Iterable<string>): string[] {
  const next = [...ids];
  for (const id of more) if (!next.includes(id)) next.push(id);
  return next.length > MAX_CLEARED_AGENTS ? next.slice(next.length - MAX_CLEARED_AGENTS) : next;
}

export function restoreClearedAgent(ids: string[], sessionId: string): string[] {
  return ids.includes(sessionId) ? ids.filter((id) => id !== sessionId) : ids;
}

export function loadClearedAgents(conversationId: string | null | undefined): string[] {
  try {
    const raw = storage()?.getItem(CLEARED_PREFIX + scope(conversationId));
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string').slice(-MAX_CLEARED_AGENTS) : [];
  } catch {
    return [];
  }
}

export function saveClearedAgents(conversationId: string | null | undefined, ids: string[]): void {
  try {
    storage()?.setItem(CLEARED_PREFIX + scope(conversationId), JSON.stringify(ids));
  } catch {
    // Same as above: clearing still works for this session.
  }
}

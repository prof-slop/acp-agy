/**
 * #179: per-conversation UI prefs for the Gemini space, kept in localStorage like tab order
 * and closed tabs: which space (Chats / Gemini) the pane shows, and which finished agents the
 * user cleared from the space (the sessions stay in History).
 */
export type Space = 'chats' | 'gemini';

const SPACE_PREFIX = 'acp-agy:space:';
const CLEARED_PREFIX = 'acp-agy:geminiCleared:';
const CLEARED_AT_PREFIX = 'acp-agy:geminiClearedAt:';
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

/**
 * #185: dismissal baselines — the `lastTurn.startedAt` each cleared agent had when
 * it was dismissed. A later turn (startedAt past the baseline) revives the agent
 * even if the live window was never rendered (fast turn, reload mid-turn).
 */
export function loadClearedAt(conversationId: string | null | undefined): Record<string, number> {
  try {
    const raw = storage()?.getItem(CLEARED_AT_PREFIX + scope(conversationId));
    const parsed = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [id, v] of Object.entries(parsed)) {
      if (id && Number.isFinite(Number(v))) out[id] = Number(v);
    }
    return out;
  } catch {
    return {};
  }
}

export function saveClearedAt(conversationId: string | null | undefined, at: Record<string, number>): void {
  try {
    storage()?.setItem(CLEARED_AT_PREFIX + scope(conversationId), JSON.stringify(at));
  } catch {
    // Storage may be unavailable; revival still works in-session via the live path.
  }
}

export function dropClearedAt(at: Record<string, number>, ids: Iterable<string>): Record<string, number> {
  const drop = new Set(ids);
  if (!Object.keys(at).some((id) => drop.has(id))) return at;
  const next: Record<string, number> = {};
  for (const [id, v] of Object.entries(at)) if (!drop.has(id)) next[id] = v;
  return next;
}

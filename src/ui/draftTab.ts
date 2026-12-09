// #115: a "+" tab is a local draft until the first prompt. Nothing here touches
// the server; App materializes the real session when the user sends.
import type { EffortConfig, ReviewSourceLink, SessionRecord } from './types';

export const DRAFT_ID_PREFIX = 'draft_';

export function isDraftSessionId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(DRAFT_ID_PREFIX);
}

export function newDraftTab(opts: {
  agentId: string;
  cwd: string;
  conversationId?: string | null;
  modelId?: string | null;
  mode: string;
  effortConfigId?: string | null;
  effortValue?: string | null;
  reviewSource?: ReviewSourceLink | null;
  now?: number;
  rand?: string;
}): SessionRecord {
  const now = opts.now ?? Date.now();
  return {
    sessionId: `${DRAFT_ID_PREFIX}${opts.rand ?? Math.random().toString(36).slice(2, 10)}`,
    acpSessionId: null,
    agentId: opts.agentId,
    cwd: opts.cwd,
    conversationId: opts.conversationId ?? null,
    title: 'New session',
    modelId: opts.modelId ?? null,
    modeId: opts.mode,
    effortConfigId: opts.effortConfigId ?? null,
    effortValue: opts.effortValue ?? null,
    ...(opts.reviewSource ? { reviewSource: opts.reviewSource } : {}),
    createdAt: now,
    updatedAt: now,
    lastSource: 'user',
  };
}

/** Switching agent resets model/effort to that agent's saved default; mode stays. */
export function draftWithAgent(draft: SessionRecord, agentId: string, modelId: string | null): SessionRecord {
  if (draft.agentId === agentId) return draft;
  return { ...draft, agentId, modelId, effortConfigId: null, effortValue: null };
}

/** Overlay the draft's own effort pick on the agent's capability effort config. */
export function draftEffort(caps: EffortConfig | null, draft: SessionRecord): EffortConfig | null {
  if (!caps) return null;
  if (draft.effortValue && caps.options.some((o) => o.id === draft.effortValue)) {
    return { ...caps, currentValue: draft.effortValue };
  }
  return caps;
}

/** Server args that materialize a draft into a real persisted session. */
export function draftCreateArgs(draft: SessionRecord, cwd: string): Record<string, unknown> {
  return {
    agentId: draft.agentId,
    cwd,
    mode: draft.modeId,
    ...(draft.modelId ? { modelId: draft.modelId } : {}),
    ...(draft.reviewSource ? { reviewSource: draft.reviewSource } : {}),
  };
}

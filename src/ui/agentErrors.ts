import type { AgentDescriptor } from './types';

export interface AgentStatusErrorPayload {
  agentId?: string;
  error?: string;
}

const AGENT_ERROR_HINTS: Record<string, string> = {
  claude: 'If auth expired, run `claude login` in terminal.',
  codex: 'If auth expired, run `codex login` in terminal.',
  opencode: 'Check your OpenCode provider/auth config (`opencode`) and retry.',
};

/** Formats an `agent/status` error payload with an agent-appropriate recovery hint. */
export function formatAgentErrorBanner(
  payload: AgentStatusErrorPayload | null | undefined,
  agents: AgentDescriptor[] = [],
): string {
  const baseRaw = (payload?.error || '').trim();
  const base = baseRaw || 'ACP agent exited unexpectedly';
  const normalizedBase = /[.!?]$/.test(base) ? base : `${base}.`;

  const agentId = (payload?.agentId || '').trim();
  const specificHint = agentId ? AGENT_ERROR_HINTS[agentId] : undefined;
  if (specificHint) {
    return `${normalizedBase} ${specificHint}`;
  }

  const matched = agentId ? agents.find((a) => a.id === agentId) : undefined;
  const customHint = matched?.hint?.trim();
  if (customHint) {
    return `${normalizedBase} ${customHint}`;
  }

  return baseRaw || 'ACP agent exited unexpectedly.';
}

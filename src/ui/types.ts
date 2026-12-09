export interface AgentMode {
  id: string;
  name: string;
  description?: string;
}

export interface AgentModel {
  id: string;
  name: string;
  description?: string;
}

export interface EffortOption {
  id: string;
  name: string;
  description?: string;
}

export interface EffortConfig {
  configId: string;
  name: string;
  currentValue: string | null;
  options: EffortOption[];
}

export interface SlashCommand {
  name: string;
  description?: string;
  inputHint?: string;
}

export interface AgentCapabilities {
  models?: AgentModel[];
  modes?: AgentMode[];
  commands?: SlashCommand[];
  configOptions?: unknown[];
  effort?: EffortConfig | null;
  currentModeId?: string | null;
  currentModelId?: string | null;
}

export interface AgentDescriptor {
  id: string;
  name: string;
  builtIn: boolean;
  status: 'available' | 'missing' | 'error';
  hint?: string;
  capabilities?: AgentCapabilities | null;
}

export interface WorkspaceState {
  cwd: string;
  workspacePaths: string[];
  conversationId: string | null;
  pinned: boolean;
  autoSynced: boolean;
  hookCwd: string | null;
  recentWorkspaces: string[];
  updatedAt: number | null;
  /** #126: the Antigravity conversation this pane is bound to (absent for global views). */
  ownerConversationId?: string | null;
  /** #126: false while the hook has not recorded the owner conversation yet. */
  conversationKnown?: boolean;
}

export interface PrefsState {
  agent: string;
  mode: string;
  modelsByAgent: Record<string, string>;
  effortByKey?: Record<string, string>;
  cwd: string | null;
  pinnedCwd: string | null;
}

/** #87: one subscription rate-limit window reported by Claude Code or Codex. */
export interface RateLimitWindow {
  id: string;
  label: string;
  percent: number;
  resetsAt?: number | null;
  status?: string | null;
}

/** #87: normalized subscription rate limits for Claude Code and Codex. */
export interface SessionRateLimits {
  source: 'claude' | 'codex';
  status?: string | null;
  primaryId?: string | null;
  planType?: string | null;
  updatedAt?: number | null;
  windows: RateLimitWindow[];
}

/** #76/#87: normalized `usage_update` metadata; nulls mean "not reported by the agent". */
export interface SessionUsage {
  used?: number | null;
  size?: number | null;
  costAmount?: number | null;
  costCurrency?: string | null;
  rateLimits?: SessionRateLimits | null;
}

export interface SessionRecord {
  sessionId: string;
  acpSessionId: string | null;
  agentId: string;
  cwd: string;
  conversationId?: string | null;
  title: string;
  modelId: string | null;
  modeId: string;
  effortConfigId?: string | null;
  effortValue?: string | null;
  usage?: SessionUsage | null;
  createdAt: number;
  updatedAt: number;
  source?: 'headless' | string;
  resumeCommand?: string | null;
  lastSource: 'user' | 'gemini' | string;
}

/** #75: one step of an ACP `plan` checklist. */
export interface PlanEntry {
  content: string;
  priority?: 'high' | 'medium' | 'low';
  status: 'pending' | 'in_progress' | 'completed';
}

export interface TranscriptItem {
  id: string;
  turnId?: string | null;
  kind: 'user' | 'thought' | 'tool' | 'assistant' | 'error' | 'plan' | 'permission' | 'stopped';
  source?: 'user' | 'gemini' | string;
  agentId?: string;
  text?: string;
  files?: string[];
  durationMs?: number;
  modelId?: string | null;
  turnDurationMs?: number;
  startedAt?: number;
  streaming?: boolean;
  toolCallId?: string;
  title?: string;
  toolKind?: string;
  rawInput?: Record<string, unknown>;
  status?: string;
  output?: string;
  diff?: string | null;
  additions?: number;
  deletions?: number;
  /** #75: checklist steps of a `plan` item. */
  entries?: PlanEntry[];
  ts?: number;
  /** #77: resolved-permission transcript record fields. */
  decision?: 'allowed' | 'denied' | 'cancelled';
  optionName?: string | null;
  optionKind?: string | null;
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

export interface PendingPermission {
  permissionId: string;
  sessionId: string;
  agentId: string;
  title: string;
  kind: string;
  detail: string;
  options: PermissionOption[];
  createdAt: number;
}

export interface BackgroundRun {
  sessionId: string;
  turnId: string;
  agentId: string;
  source: 'user' | 'gemini' | string;
  title: string;
  startedAt: number;
  /** #92: absolute workspace folder the running turn belongs to. */
  cwd?: string | null;
  /** #92: Antigravity conversation the running turn belongs to. */
  conversationId?: string | null;
}

/** #100: unseen outcome on an inactive tab; cleared when the tab is focused. */
export type TabAttention = 'done' | 'failed' | 'permission';

/** #99: a tab's persisted composer draft. */
export interface ComposerDraft {
  text: string;
  files: string[];
}

/** #99: compact queued-prompt state per tab (`session/queue` payload). */
export interface QueueState {
  count: number;
  /** True for queues restored after a server restart; they never auto-fire until Resume. */
  paused: boolean;
  previews: string[];
}

/** #103: one changed or untracked file in a Git-derived session change set. */
export interface GitChangesetFile {
  path: string;
  oldPath?: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | string;
  added: number;
  removed: number;
  untracked?: boolean;
  binary?: boolean;
}

/** #103: full bounded Git change set returned by `acp_session_changeset`. */
export interface GitChangeset {
  isGitRepo: boolean;
  branch: string | null;
  files: GitChangesetFile[];
  totalAdded: number;
  totalRemoved: number;
  patch: string;
  truncated: boolean;
}

export interface BootstrapPayload {
  workspace: WorkspaceState;
  agents: AgentDescriptor[];
  prefs: PrefsState;
  sessions: SessionRecord[];
  activeSession: SessionRecord | null;
  activeCapabilities?: AgentCapabilities | null;
  transcript: TranscriptItem[];
  /** #66: draft staged into the active tab's composer (never auto-sent). */
  stagedDraft?: string | null;
  /** #99: persisted composer drafts keyed by sessionId. */
  drafts?: Record<string, ComposerDraft>;
  /** #99: queued prompts keyed by sessionId (only tabs with a queue). */
  queues?: Record<string, QueueState>;
  pendingPermissions: PendingPermission[];
  backgroundRuns: BackgroundRun[];
  seq: number;
  sse?: { url: string; token: string } | null;
  /** #126: conversation id from the host's request `_meta`; null in global views. */
  ownerConversationId?: string | null;
}

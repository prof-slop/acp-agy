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
  canonicalCwd?: string | null;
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

/** #151: a named agent/model/effort/mode configuration scoped to one project. */
export interface WorkspacePreset {
  name: string;
  agentId: string;
  modelId: string | null;
  modeId: string;
  effortConfigId?: string | null;
  effortValue?: string | null;
  updatedAt?: number;
}

export interface PrefsState {
  agent: string;
  mode: string;
  modelsByAgent: Record<string, string>;
  effortByKey?: Record<string, string>;
  cwd: string | null;
  pinnedCwd: string | null;
  /** #151: presets keyed by absolute project cwd; global defaults stay untouched. */
  presetsByCwd?: Record<string, WorkspacePreset[]>;
  /** #157: Generative UI widgets opt-in keyed by absolute project cwd. */
  widgetsEnabledByCwd?: Record<string, boolean>;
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

/** #151: compact provenance for a review tab opened from a captured diff. */
export interface ReviewSourceLink {
  sourceSessionId: string;
  sourceTitle?: string | null;
  snapshotId: string;
  capturedAt: number;
  branch?: string | null;
  files?: number;
  added?: number;
  removed?: number;
  truncated?: boolean;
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
  /** #151: source session + captured diff snapshot this review tab belongs to. */
  reviewSource?: ReviewSourceLink | null;
  createdAt: number;
  updatedAt: number;
  source?: 'headless' | string;
  pendingTurn?: { pid: number; startedAt: number };
  resumeCommand?: string | null;
  lastSource: 'user' | 'gemini' | string;
  /** #179: who created the session; 'gemini' sessions live in the Gemini space. */
  origin?: 'user' | 'gemini';
  /** #25: repo root when this session runs in an isolated worktree of it. */
  worktreeRepoRoot?: string | null;
  /** #179: outcome summary of the most recent finished turn. */
  lastTurn?: {
    status: 'done' | 'failed' | 'cancelled';
    startedAt: number;
    endedAt: number;
    filesEdited: number;
  } | null;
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
  kind: 'user' | 'thought' | 'tool' | 'assistant' | 'error' | 'plan' | 'permission' | 'stopped' | 'widget';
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
  /** #157: Generative UI widget hosted on the loopback viewer (`kind: 'widget'`). */
  widgetId?: string;
  widgetMode?: 'inline' | 'pane';
  libraries?: string[];
  height?: number | null;
  createdAt?: number;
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

/** #156: one titled option of a single/multi-select elicitation field. */
export interface ElicitationEnumOption {
  const: string;
  title: string;
  description?: string;
}

/** #156: a JSON-schema-like elicitation form field (ACP requestedSchema). */
export interface ElicitationProperty {
  type: string;
  title?: string;
  description?: string;
  default?: unknown;
  enum?: string[];
  oneOf?: ElicitationEnumOption[];
  items?: { enum?: string[]; anyOf?: ElicitationEnumOption[] };
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  format?: string;
  [key: string]: unknown;
}

export interface ElicitationSchema {
  type: 'object';
  title?: string;
  description?: string;
  properties: Record<string, ElicitationProperty>;
  required?: string[];
}

export type ElicitationContentValue = string | number | boolean | string[];

export type ElicitationResponse =
  | { action: 'accept'; content: Record<string, ElicitationContentValue> }
  | { action: 'decline' | 'cancel' };

/** #156: an agent question form waiting for the user, mirrored from the server queue. */
export interface PendingElicitation {
  elicitationId: string;
  sessionId: string;
  agentId: string;
  toolCallId?: string | null;
  message: string;
  requestedSchema: ElicitationSchema | null;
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
  /** #179: short live label from the server, e.g. "Running npm test". */
  step?: string | null;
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

/** #151: one waiting prompt shown in the queued-prompt editor (`acp_queue_list`). */
export interface QueuedPrompt {
  /** Stable identity; edit/move/remove must target this, never an index. */
  queueId: string;
  text: string;
  files?: string[];
  source?: string;
  mode?: string | null;
  modelId?: string | null;
  effort?: string | null;
  queuedAt?: number;
  editedAt?: number;
}

/** #151: app-only queue mutation result. `changed:false` is a documented no-op. */
export interface QueueMutationResult {
  ok: boolean;
  changed?: boolean;
  reason?: string;
  error?: string;
  queue: QueueState;
  items: QueuedPrompt[];
  item?: QueuedPrompt;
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

/** #151: one recorded test/verification tool call, derived from the task transcript. */
export interface RunSetVerification {
  reported: boolean;
  command: string | null;
  status: 'passed' | 'failed' | 'running' | 'unknown';
  at?: number | null;
}

/** #151: bounded task summary fields reused from the server turn summary. */
export interface RunSetTaskSummary {
  filesTouched?: Array<{ path: string; added?: number; removed?: number }>;
  gitChangeset?: {
    branch?: string | null;
    files?: GitChangesetFile[];
    totalAdded?: number;
    totalRemoved?: number;
    filesTruncated?: number;
  };
  lastAssistantExcerpt?: string;
  toolFailures?: { count: number; labels: string[] };
  pendingPermission?: { id?: string; title?: string; kind?: string; detail?: string; blocked?: string };
}

/** #151: one isolated task in a parallel Run-Set. */
export interface RunSetTask {
  index: number;
  taskId: string;
  title: string;
  sessionId: string | null;
  turnId: string | null;
  agent: string;
  model: string | null;
  effort?: string | null;
  mode: string;
  branch: string | null;
  worktreePath: string | null;
  status: string;
  summary?: RunSetTaskSummary | null;
  pendingPermission?: { id?: string; title?: string; kind?: string; blocked?: string } | null;
  error?: string | null;
  /** #151: null when no test/verification command was recorded (never an implicit pass). */
  verification?: RunSetVerification | null;
}

/** #151: read-only Run-Set snapshot for the History inbox/dashboard. */
export interface RunSetSummary {
  batchId: string;
  status: string;
  terminal: boolean;
  seq?: number;
  maxParallel: number;
  baseRef: string;
  cwd: string;
  repoRoot?: string | null;
  stateFile?: string;
  createdAt: number;
  updatedAt: number;
  callerConversationId?: string | null;
  tasks: RunSetTask[];
}

export interface RunSetListPayload {
  runSets: RunSetSummary[];
  runs: RunActivity[];
}

export interface RunActivity {
  sessionId: string;
  agentId: string;
  title: string;
  status: string;
  updatedAt: number;
  permissionTitle?: string;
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
  /** #156: agent question forms still awaiting an answer. */
  pendingElicitations?: PendingElicitation[];
  backgroundRuns: BackgroundRun[];
  seq: number;
  sse?: { url: string; token: string } | null;
  /** #126: conversation id from the host's request `_meta`; null in global views. */
  ownerConversationId?: string | null;
}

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
}

export interface PrefsState {
  agent: string;
  mode: string;
  modelsByAgent: Record<string, string>;
  effortByKey?: Record<string, string>;
  cwd: string | null;
  pinnedCwd: string | null;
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
  createdAt: number;
  updatedAt: number;
  lastSource: 'user' | 'gemini' | string;
}

export interface TranscriptItem {
  id: string;
  turnId?: string | null;
  kind: 'user' | 'thought' | 'tool' | 'assistant' | 'error';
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
  status?: string;
  output?: string;
  diff?: string | null;
  additions?: number;
  deletions?: number;
  ts?: number;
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
  pendingPermissions: PendingPermission[];
  backgroundRuns: BackgroundRun[];
  seq: number;
  sse?: { url: string; token: string } | null;
}

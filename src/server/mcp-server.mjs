import { compactVerification } from './turn-summary.mjs';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_URI = 'ui://acp-agy/app.html';
const DEFAULT_HTML_PATH =
  process.env.ACP_AGY_APP_HTML || path.resolve(__dirname, '..', '..', 'dist', 'app.html');

const RESOURCE_META = {
  ui: {
    prefersBorder: false,
  },
};

// #157: the KaTeX stylesheet is inlined but its fonts are loaded from the
// jsDelivr CDN, so the app iframe must be allowed to fetch that origin.
const RESOURCE_DOMAINS = ['https://cdn.jsdelivr.net'];

const APP_ONLY = { ui: { visibility: ['app'] } };

// #126: Antigravity tags every tools/call made from a conversation (including the
// side-pane iframe's app-only calls) with this key; global sidebar views omit it.
export const CONVERSATION_META_KEY = 'antigravity.google/conversation_id';

export function getCallerConversationId(req, extra) {
  const raw = req?.params?._meta?.[CONVERSATION_META_KEY] ?? extra?._meta?.[CONVERSATION_META_KEY];
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

// #182: compact delegation outputs. Default ("full") keeps the historical
// responseText-in-text + structuredContent shape; "summary" swaps the text for
// one concise line and drops the duplicate raw responseText from structured.
export function normalizeResponseMode(value) {
  return value === 'summary' ? 'summary' : 'full';
}

export function formatVerificationForSummary(verification) {
  if (!verification) return null;
  if (verification === true) return 'reported';
  if (typeof verification === 'string') return verification;
  if (typeof verification === 'object') {
    const status = verification.status || (verification.passed !== undefined ? (verification.passed ? 'passed' : 'failed') : null);
    const command = verification.command || verification.cmd;
    if (typeof verification.exitCode === 'number') {
      return `${status || (verification.exitCode === 0 ? 'passed' : 'failed')}${command ? `:${command}` : ''} (exit ${verification.exitCode})`;
    }
    if (status && command) return `${status}:${command}`;
    if (command) return command;
    if (status) return String(status);
    return verification.reported ? 'reported' : null;
  }
  return String(verification);
}

export function turnSummaryLine(result) {
  const summary = result?.summary || {};
  const touchedCount = Array.isArray(result?.touchedFiles)
    ? result.touchedFiles.length
    : Array.isArray(summary.filesTouched)
      ? summary.filesTouched.length
      : Array.isArray(summary.gitChangeset?.files)
        ? summary.gitChangeset.files.length
        : 0;
  const failureCount = typeof summary.toolFailures?.count === 'number'
    ? summary.toolFailures.count
    : Array.isArray(summary.toolFailures?.labels)
      ? summary.toolFailures.labels.length
      : 0;
  const verification = formatVerificationForSummary(result?.verification ?? summary.verification);
  // Prefer the bounded summary excerpt; fall back to a bounded tail of any raw
  // text a minimal hub result carried without a summary.
  const rawExcerpt = typeof summary.lastAssistantExcerpt === 'string' && summary.lastAssistantExcerpt
    ? summary.lastAssistantExcerpt
    : typeof result?.responseText === 'string' && result.responseText
      ? result.responseText
      : typeof result?.partialOutput === 'string'
        ? result.partialOutput
        : '';
  const excerpt = rawExcerpt.length > 1500 ? `…${rawExcerpt.slice(rawExcerpt.length - 1499)}` : rawExcerpt;
  const parts = [
    `status=${result?.status ?? 'unknown'}`,
    result?.sessionId ? `sessionId=${result.sessionId}` : null,
    result?.turnId ? `turnId=${result.turnId}` : null,
    `filesTouched=${touchedCount}`,
    `toolFailures=${failureCount}`,
    verification ? `verification=${verification}` : null,
  ].filter(Boolean);
  return excerpt ? `${parts.join(' ')} ${excerpt}` : parts.join(' ');
}

export function compactTurnResult(result) {
  if (!result || typeof result !== 'object') return result;
  const { responseText: _responseText, partialOutput: _partialOutput, ...rest } = result;
  if (rest.verification) rest.verification = compactVerification(rest.verification);
  return rest;
}

// #182 lean acp_list_agents rows: ids only, no bulky modes/commands/config or
// model descriptions. A minimal capabilities.{models,effort.options} id shim
// is kept because existing consumers/tests read capabilities.models[].id (#28).
export function leanListAgent(agent, defaultModel) {
  const modelIds = (Array.isArray(agent?.capabilities?.models) ? agent.capabilities.models : [])
    .map((m) => (typeof m === 'string' ? m : m?.id))
    .filter(Boolean);
  const effortIds = (Array.isArray(agent?.capabilities?.effort?.options) ? agent.capabilities.effort.options : [])
    .map((o) => (typeof o === 'string' ? o : o?.id))
    .filter(Boolean);
  return {
    id: agent?.id,
    name: agent?.name ?? agent?.id ?? null,
    status: agent?.status ?? null,
    defaultModel: defaultModel ?? null,
    modelIds,
    effortOptions: effortIds,
    capabilities: {
      models: modelIds.map((id) => ({ id })),
      ...(effortIds.length > 0 ? { effort: { options: effortIds.map((id) => ({ id })) } } : {}),
    },
  };
}

const COMPACT_SESSION_FIELDS = [
  'sessionId', 'agentId', 'modelId', 'modeId', 'effortValue', 'effortConfigId',
  'title', 'cwd', 'conversationId', 'createdAt', 'updatedAt',
  'worktreePath', 'worktreeBranch', 'batchId', 'isolateProcess',
  'origin', 'source', 'lastSource',
];

export function compactListSession(session) {
  if (!session || typeof session !== 'object') return session;
  const out = {};
  for (const field of COMPACT_SESSION_FIELDS) {
    if (session[field] !== undefined) out[field] = session[field];
  }
  return out;
}

export function createAcpServer({ hub, workspaceStore, eventBus, sseServer, appHtmlPath = DEFAULT_HTML_PATH } = {}) {
  const getResourceMeta = () => {
    const origin = sseServer?.getClientConfig()?.origin;
    const csp = {
      // #157: frameDomains lets the app iframe nest the loopback widget viewer.
      ...(origin ? { connectDomains: [origin], frameDomains: [origin] } : {}),
      resourceDomains: [...RESOURCE_DOMAINS],
    };
    return {
      ui: {
        ...RESOURCE_META.ui,
        csp,
      },
    };
  };
  const server = new Server(
    { name: 'acp-agy', version: '0.1.0' },
    { capabilities: { tools: {}, resources: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'open_acp',
        title: 'ACP',
        description:
          'Open or focus the Antigravity-native ACP side pane or sidebar connected to your local subscription-backed coding agents (Claude Code, Codex, OpenCode, Antigravity, and custom ACP agents). Calling with {} opens the pane synced to the active conversation workspace.',
        inputSchema: {
          type: 'object',
          properties: {
            cwd: { type: 'string', description: 'Optional working directory to initialize without pinning.' },
            agent: { type: 'string', description: 'Optional agent ID (claude, codex, opencode, agy, or custom).' },
            sessionId: { type: 'string', description: 'Optional existing session ID to focus.' },
          },
        },
        _meta: {
          ui: { resourceUri: APP_URI },
          'com.google.antigravity/ui': {
            entrypoints: [
              { type: 'aux_pane', title: 'ACP' },
              { type: 'global', title: 'ACP' },
            ],
          },
        },
      },
      {
        name: 'acp_list_agents',
        title: 'List ACP Agents',
        description:
          'List installed ACP agents (Claude Code, Codex, OpenCode, Antigravity, custom), their availability status, active workspace, current persisted defaults (agent, model, mode), advertised models and reasoning effort levels, and recent workspace sessions.',
        inputSchema: {
          type: 'object',
          properties: {
            verbose: { type: 'boolean', description: 'When true, return full agent capabilities and full sessions in structuredContent. Default false returns lean agent rows (ids only) and compact sessions; the text summary is identical either way.' },
          },
        },
      },
      {
        name: 'acp_delegate',
        title: 'Delegate Task to ACP Agent',
        description:
          'Send a prompt, review, or edit task to an ACP agent (Claude Code, Codex, OpenCode, Antigravity, etc.) streaming live into the ACP side pane. Each call without sessionId starts a fresh session that appears in the Agents space of the pane (never in the chat tabs); pass sessionId to continue an earlier delegated session. Inherits the pane defaults unless overridden; overrides never mutate saved pane preferences.',
        inputSchema: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'Prompt or task for the ACP agent.' },
            agent: { type: 'string', description: 'Optional agent ID override (claude, codex, opencode, agy, or custom).' },
            model: { type: 'string', description: 'Optional model ID override.' },
            effort: { type: 'string', description: 'Optional reasoning effort / thought level override (e.g. low, medium, high), applied after the model. Must be one of the agent\'s advertised effort options (see acp_list_agents); unsupported values are reported via effortWarning.' },
            mode: { type: 'string', description: 'Optional mode override (ask, auto, plan, or raw agent mode ID).' },
            cwd: { type: 'string', description: 'Optional working directory override (scoped to this call).' },
            sessionId: { type: 'string', description: 'Optional existing session ID to continue (a follow-up to the same agent). Omit to start a new session.' },
            newSession: { type: 'boolean', description: 'Deprecated no-op kept for compatibility: a delegation without sessionId always starts a fresh session.' },
            isolateProcess: { type: 'boolean', description: 'Run this session in its own dedicated agent CLI process instead of sharing the default process for that agent.' },
            isolate: { type: 'string', enum: ['worktree'], description: 'Optional isolation mode. Pass "worktree" to run in a fresh isolated git worktree (branch acp/<sessionId>) with a dedicated agent process.' },
            baseRef: { type: 'string', description: 'Optional git ref (branch, tag, or commit) to base the isolated worktree on when isolate is "worktree" (defaults to HEAD).' },
            waitSec: { type: 'number', description: 'Bounded wait window in seconds (default 45, max 300; pass 0 for immediate fire-and-return with status "running"). Use the returned waitCmd for a zero-token background wakeup.' },
            stageOnly: { type: 'boolean', description: 'Stage the text into the target tab composer without starting a turn.' },
            queueIfBusy: { type: 'boolean', description: 'If the target tab is currently busy, queue this prompt to run automatically when the active turn finishes.' },
            responseMode: { type: 'string', enum: ['summary', 'full'], description: 'Output mode (default "full" for backward compatibility). Use "summary" for a concise one-line result (status, ids, touched-file and tool-failure counts, verification, lastAssistantExcerpt) and omit raw responseText from structuredContent.' },
            verifyCmd: { type: 'string', description: 'Trusted local shell command run in the session directory after completion. Runs outside agent permission prompts.' },
            maxRetries: { type: 'number', description: 'Same-session retries on verification failure (default 0, capped at 3).' },
            requireCleanGit: { type: 'boolean', description: 'When true, require a clean git working tree for this delegation (passthrough).' },
          },
          required: ['prompt'],
        },
      },
      {
        name: 'acp_wait',
        title: 'Wait for ACP Turn',
        description: 'Continue waiting on an in-flight acp_delegate turn that returned status "running".',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string' },
            turnId: { type: 'string' },
            waitSec: { type: 'number', description: 'Bounded wait window in seconds (default 45, max 300; pass 0 to check status immediately without waiting).' },
            responseMode: { type: 'string', enum: ['summary', 'full'], description: 'Output mode (default "full" for backward compatibility). Use "summary" for a concise one-line result and omit raw responseText from structuredContent.' },
          },
          required: ['sessionId'],
        },
      },
      {
        name: 'acp_read_session',
        title: 'Read ACP Session',
        description: 'Inspect recent turns, active status, and touched files from the active (or specified) ACP side-pane session.',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string' },
            maxTurns: { type: 'number' },
          },
        },
      },
      {
        name: 'acp_run_set',
        title: 'Run Parallel ACP Run-Set',
        description:
          'Launch an explicit parallel Run-Set of up to 3 concurrent ACP tasks, each in its own isolated git worktree (branch acp/<sessionId>) and dedicated agent process. Extra tasks queue and drain automatically as slots finish.',
        inputSchema: {
          type: 'object',
          properties: {
            tasks: {
              type: 'array',
              minItems: 1,
              description: 'Explicit list of tasks to execute in isolated git worktrees (no automatic task splitting).',
              items: {
                type: 'object',
                properties: {
                  prompt: { type: 'string', description: 'Prompt or task for this isolated worker.' },
                  agent: { type: 'string', description: 'Optional agent ID override.' },
                  model: { type: 'string', description: 'Optional model ID override.' },
                  effort: { type: 'string', description: 'Optional reasoning effort / thought level override for this task, applied after the model.' },
                  mode: { type: 'string', description: 'Optional mode override (ask, auto, plan, or raw agent mode ID).' },
                  title: { type: 'string', description: 'Optional explicit tab title.' },
                  label: { type: 'string', description: 'Optional short label for the tab title (swarm:<n> — <label>).' },
                  verifyCmd: { type: 'string', description: 'Trusted local shell command run in the session directory after completion. Runs outside agent permission prompts.' },
                  maxRetries: { type: 'number', description: 'Same-session retries on verification failure (default 0, capped at 3).' },
                  requireCleanGit: { type: 'boolean', description: 'When true, require a clean git working tree for this task (passthrough).' },
                },
                required: ['prompt'],
              },
            },
            baseRef: { type: 'string', description: 'Optional git ref (branch, tag, or commit) to base every worktree on (defaults to HEAD).' },
            maxParallel: { type: 'number', description: 'Maximum concurrent tasks (capped at 3, default 3). Extra tasks stay queued until a slot finishes.' },
            cwd: { type: 'string', description: 'Optional git repository working directory override.' },
            waitSec: { type: 'number', description: 'Optional bounded wait window in seconds (default 0 for immediate fire-and-return with waitCmd).' },
            verifyCmd: { type: 'string', description: 'Trusted local shell command run in the session directory after completion. Runs outside agent permission prompts.' },
            maxRetries: { type: 'number', description: 'Same-session retries on verification failure (default 0, capped at 3).' },
            requireCleanGit: { type: 'boolean', description: 'When true, require a clean git working tree for every task (passthrough, batch-level default).' },
          },
          required: ['tasks'],
        },
      },
      {
        name: 'acp_run_set_status',
        title: 'Get ACP Run-Set Status',
        description:
          'Return aggregate status for a parallel Run-Set batch, including per-task status, branch, worktreePath, bounded summary, and waiter command while running.',
        inputSchema: {
          type: 'object',
          properties: {
            batchId: { type: 'string', description: 'Batch ID returned by acp_run_set.' },
          },
          required: ['batchId'],
        },
      },

      // --- App-only tools ---
      {
        name: 'acp_bootstrap',
        title: 'Bootstrap ACP Pane',
        description: 'App-only: fetch workspace, agents, prefs, sessions, active transcript, pending permissions, and event cursor.',
        inputSchema: {
          type: 'object',
          properties: {
            cwd: { type: 'string' },
          },
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_run_set_list',
        title: 'List ACP Run-Sets',
        description:
          'App-only: list workspace- and conversation-scoped runs and Run-Sets for the History inbox, with per-task status, branch, changed files, and recorded verification when available.',
        inputSchema: { type: 'object', properties: {} },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_run_set_delete',
        title: 'Delete ACP Run-Set',
        description:
          'App-only: permanently delete a Run-Set (in memory and its persisted batch file) and, by default, its child sessions. Git worktrees and branches are left intact.',
        inputSchema: {
          type: 'object',
          properties: {
            batchId: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,128}$', description: 'Batch ID of the Run-Set to delete.' },
            finishedOnly: { type: 'boolean', description: 'Skip Run-Sets with active, queued, or waiting work.' },
            deleteSessions: {
              type: 'boolean',
              description: 'When true (default), also delete every child session belonging to the Run-Set. Git worktrees and branches are never deleted automatically.',
            },
          },
          required: ['batchId'],
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_agent_probe',
        title: 'Probe ACP Agent',
        description: 'App-only: lazily start an ACP agent and fetch its advertised models, modes, config options, and slash commands.',
        inputSchema: {
          type: 'object',
          properties: {
            agentId: { type: 'string' },
            cwd: { type: 'string' },
            force: { type: 'boolean' },
          },
          required: ['agentId'],
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_session_create',
        title: 'Create ACP Session',
        description: 'App-only: create a new ACP session in the active workspace.',
        inputSchema: {
          type: 'object',
          properties: {
            agentId: { type: 'string' },
            cwd: { type: 'string' },
            modelId: { type: ['string', 'null'] },
            mode: { type: 'string' },
            title: { type: 'string' },
            reviewSource: {
              type: ['object', 'null'],
              description: 'Captured review provenance: source session id, snapshot id, and compact diff counters.',
              properties: {
                sourceSessionId: { type: 'string' },
                sourceTitle: { type: ['string', 'null'] },
                snapshotId: { type: 'string' },
                capturedAt: { type: 'number' },
                branch: { type: ['string', 'null'] },
                files: { type: 'number' },
                added: { type: 'number' },
                removed: { type: 'number' },
                truncated: { type: 'boolean' },
              },
              required: ['sourceSessionId', 'snapshotId'],
            },
            isolateProcess: { type: 'boolean', description: 'Run this session in its own dedicated agent CLI process instead of sharing the default process for that agent.' },
          },
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_session_open',
        title: 'Open ACP Session',
        description: 'App-only: open and resume an existing ACP session with its saved transcript.',
        inputSchema: {
          type: 'object',
          properties: { sessionId: { type: 'string' } },
          required: ['sessionId'],
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_session_changeset',
        title: 'Get Session Git Changeset',
        description: 'App-only: lazily compute the Git-derived change set (branch, changed/untracked files, line stats, and bounded unified diff) for a session workspace.',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string' },
            cwd: { type: 'string' },
          },
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_draft_save',
        title: 'Save ACP Composer Draft',
        description: 'App-only: persist a tab\'s composer draft (text + @file attachments) so it survives tab switches, reloads and restarts. Empty text and files clear it.',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string' },
            text: { type: 'string' },
            files: { type: 'array', items: { type: 'string' } },
          },
          required: ['sessionId'],
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_queue_resume',
        title: 'Resume ACP Queued Prompts',
        description: 'App-only: resume a paused prompt queue (restored after a server restart) and start its next prompt if the tab is idle.',
        inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_queue_clear',
        title: 'Clear ACP Queued Prompts',
        description: 'App-only: discard every queued prompt for a tab.',
        inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_queue_list',
        title: 'List ACP Queued Prompts',
        description: 'App-only: list a tab\'s waiting prompts in FIFO order with stable queue ids, text, attachments, source, mode/model/effort metadata and paused state for the queued-prompt editor.',
        inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_queue_update',
        title: 'Edit ACP Queued Prompt',
        description: 'App-only: replace one waiting prompt\'s text by stable queueId. Attachments and mode/model/effort metadata are preserved. A prompt that already started is reported as item_not_found without mutating the queue.',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string' },
            queueId: { type: 'string', description: 'Stable id from acp_queue_list.' },
            text: { type: 'string', description: 'New prompt text; must not be blank.' },
          },
          required: ['sessionId', 'queueId', 'text'],
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_queue_move',
        title: 'Reorder ACP Queued Prompt',
        description: 'App-only: move one waiting prompt one slot earlier or later by stable queueId. Moving past either edge is a no-op; metadata and attachments are preserved.',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string' },
            queueId: { type: 'string' },
            direction: { type: 'string', enum: ['earlier', 'later'] },
          },
          required: ['sessionId', 'queueId', 'direction'],
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_queue_remove',
        title: 'Remove ACP Queued Prompt',
        description: 'App-only: remove exactly one waiting prompt by stable queueId. A prompt that already started is reported as item_not_found without removing the next item.',
        inputSchema: {
          type: 'object',
          properties: { sessionId: { type: 'string' }, queueId: { type: 'string' } },
          required: ['sessionId', 'queueId'],
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_session_delete',
        title: 'Delete ACP Session',
        description:
          'App-only: delete a session and its saved transcript, propagating deletion/close to the ACP agent when supported unless localOnly is true.',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string' },
            localOnly: {
              type: 'boolean',
              description: 'When true, remove only local history and leave the agent-side session untouched.',
            },
            finishedAgentOnly: {
              type: 'boolean',
              description: 'For History bulk cleanup, skip chats and agents with active or queued work or pending approval.',
            },
          },
          required: ['sessionId'],
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_prompt_send',
        title: 'Send ACP Prompt',
        description: 'App-only: send a user prompt (with optional attached workspace files) to an ACP session.',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string' },
            text: { type: 'string' },
            files: { type: 'array', items: { type: 'string' } },
            agentId: { type: 'string' },
            cwd: { type: 'string' },
            modelId: { type: ['string', 'null'] },
            mode: { type: 'string' },
          },
          required: ['text'],
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_prompt_cancel',
        title: 'Cancel ACP Turn',
        description: 'App-only: cancel an actively streaming turn on a session.',
        inputSchema: {
          type: 'object',
          properties: { sessionId: { type: 'string' }, turnId: { type: 'string' } },
          required: ['sessionId'],
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_session_configure',
        title: 'Configure ACP Session',
        description: 'App-only: update agent, model, mode, or ACP config option and persist preferences globally.',
        inputSchema: {
          type: 'object',
          properties: {
            sessionId: { type: 'string' },
            agentId: { type: 'string' },
            modelId: { type: ['string', 'null'] },
            mode: { type: 'string' },
            configId: { type: 'string' },
            value: { type: 'string' },
          },
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_workspace_set',
        title: 'Set ACP Workspace',
        description: 'App-only: switch or pin a working directory override, or resume following the active Antigravity conversation.',
        inputSchema: {
          type: 'object',
          properties: {
            cwd: { type: 'string' },
            followActive: { type: 'boolean' },
            pin: { type: 'boolean' },
          },
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_workspace_widgets',
        title: 'Set Workspace Generative UI Widgets',
        description: 'App-only: enable or disable Generative UI widgets (the built-in acp-genui MCP server) for a workspace, rebinding the target idle session when the agent supports session/load.',
        inputSchema: {
          type: 'object',
          properties: {
            cwd: { type: 'string', description: 'Optional workspace directory (defaults to the session or active workspace).' },
            enabled: { type: 'boolean', description: 'Whether Generative UI widgets are enabled for the workspace.' },
            sessionId: { type: 'string', description: 'Optional bound session to rebind onto the updated MCP server set.' },
          },
          required: ['enabled'],
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_workspace_files',
        title: 'Search Workspace Files',
        description: 'App-only: search workspace files for @file autocomplete.',
        inputSchema: {
          type: 'object',
          properties: {
            cwd: { type: 'string' },
            query: { type: 'string' },
            limit: { type: 'number' },
          },
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_workspace_presets',
        title: 'Workspace Presets',
        description: 'App-only: list, save, or remove named project presets for agent, model, effort, and mode without changing global defaults.',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'save', 'delete'] },
            cwd: { type: 'string' },
            preset: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                agentId: { type: 'string' },
                modelId: { type: ['string', 'null'] },
                modeId: { type: 'string' },
                effortConfigId: { type: ['string', 'null'] },
                effortValue: { type: ['string', 'null'] },
              },
              required: ['name', 'agentId'],
            },
            name: { type: 'string' },
          },
          required: ['action'],
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_permission_respond',
        title: 'Respond to ACP Permission',
        description: 'App-only: resolve a pending ACP permission request.',
        inputSchema: {
          type: 'object',
          properties: {
            permissionId: { type: 'string' },
            outcome: { type: 'string', enum: ['selected', 'cancelled'] },
            optionId: { type: 'string' },
          },
          required: ['permissionId', 'outcome'],
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_elicitation_respond',
        title: 'Respond to ACP Elicitation',
        description: 'App-only: resolve a pending ACP elicitation (agent question form) with accept content, decline, or cancel.',
        inputSchema: {
          type: 'object',
          properties: {
            elicitationId: { type: 'string' },
            action: { type: 'string', enum: ['accept', 'decline', 'cancel'] },
            content: { type: 'object', additionalProperties: true },
          },
          required: ['elicitationId', 'action'],
        },
        _meta: APP_ONLY,
      },
      {
        name: 'acp_poll',
        title: 'Poll ACP Events',
        description: 'App-only: long-poll for streaming ACP updates, pending permissions, background runs, and workspace changes.',
        inputSchema: {
          type: 'object',
          properties: {
            afterSeq: { type: 'number' },
            timeoutMs: { type: 'number' },
            viewId: { type: 'string' },
          },
        },
        _meta: APP_ONLY,
      },
    ],
  }));

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: APP_URI,
        name: 'ACP Side Pane',
        mimeType: 'text/html;profile=mcp-app',
        _meta: getResourceMeta(),
      },
    ],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    if (req.params.uri !== APP_URI) {
      throw new Error(`Unknown resource: ${req.params.uri}`);
    }
    const html = readFileSync(appHtmlPath, 'utf8');
    return {
      contents: [
        {
          uri: APP_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: html,
          _meta: getResourceMeta(),
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const name = req.params.name;
    const args = req.params.arguments && typeof req.params.arguments === 'object' ? req.params.arguments : {};
    const callerConversationId = getCallerConversationId(req, extra);

    try {
      if (name === 'open_acp') {
        const boot = hub.bootstrap({ callerConversationId });
        const initialCwd = typeof args.cwd === 'string' && args.cwd.trim() ? path.resolve(args.cwd.trim()) : null;
        const initialAgent = typeof args.agent === 'string' && args.agent.trim() ? args.agent.trim() : null;
        const initialSessionId = typeof args.sessionId === 'string' && args.sessionId.trim() ? args.sessionId.trim() : null;
        return {
          content: [{ type: 'text', text: `Opened ACP pane (workspace: ${initialCwd || boot.workspace.cwd}).` }],
          structuredContent: {
            workspace: boot.workspace,
            prefs: boot.prefs,
            initialCwd,
            initialAgent,
            initialSessionId,
          },
        };
      }

      if (name === 'acp_list_agents') {
        const boot = hub.bootstrap({ callerConversationId });
        const summary = boot.agents
          .map((a) => {
            const defaultModel = boot.prefs?.modelsByAgent?.[a.id];
            const modelIds = Array.isArray(a.capabilities?.models)
              ? a.capabilities.models.map((m) => m.id).filter(Boolean)
              : [];
            const parts = [a.status];
            if (defaultModel) parts.push(`defaultModel=${defaultModel}`);
            if (modelIds.length > 0) parts.push(`models=[${modelIds.join(', ')}]`);
            // #128: advertised reasoning effort levels (may depend on the current model).
            const effortIds = Array.isArray(a.capabilities?.effort?.options)
              ? a.capabilities.effort.options.map((o) => o.id).filter(Boolean)
              : [];
            if (effortIds.length > 0) parts.push(`effort=[${effortIds.join(', ')}]`);
            return `${a.id} (${parts.join('; ')})`;
          })
          .join(', ');
        const modelsByAgentText =
          boot.prefs?.modelsByAgent && Object.keys(boot.prefs.modelsByAgent).length > 0
            ? `, modelsByAgent=${JSON.stringify(boot.prefs.modelsByAgent)}`
            : '';

        const activeSessionId = boot.activeSession?.sessionId || null;
        // #92: `boot.backgroundRuns` is scoped to the active workspace, so the
        // running marker comes from the unscoped live-turn list instead — every
        // listed tab (including "other workspace sessions") keeps its status.
        const runningIds = new Set(
          typeof hub.listRunningSessionIds === 'function'
            ? hub.listRunningSessionIds()
            : (boot.backgroundRuns || []).map((r) => r.sessionId),
        );
        const conversationId = boot.workspace.conversationId;
        const openTabs = (conversationId
          ? boot.sessions.filter((s) => s.conversationId === conversationId)
          : boot.sessions.slice(0, 8)
        )
          .slice()
          .sort(
            (a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a.sessionId).localeCompare(String(b.sessionId)),
          );
        const openIds = new Set(openTabs.map((s) => s.sessionId));
        const formatTab = (s) => {
          const status = runningIds.has(s.sessionId) ? 'running' : 'idle';
          const agentPart = s.modelId ? `${s.agentId}/${s.modelId}` : s.agentId;
          const marker = s.sessionId === activeSessionId ? '[active] ' : '';
          const q = boot.queues?.[s.sessionId];
          const queued = q?.count ? `, ${q.count} queued${q.paused ? ' paused' : ''}` : '';
          return `${marker}${s.sessionId} (${agentPart}, ${status}${queued}, "${s.title}")`;
        };
        let tabsText = openTabs.length > 0 ? openTabs.map(formatTab).join(', ') : 'none';
        const otherSessions = boot.sessions.filter((s) => !openIds.has(s.sessionId)).slice(0, 5);
        if (conversationId && otherSessions.length > 0) {
          tabsText += ` | Other workspace sessions: ${otherSessions.map(formatTab).join(', ')}`;
        }

        // #182: text stays byte-identical; only structuredContent sheds bulk
        // unless verbose:true. Lean agents keep an id-only capabilities shim
        // for existing capabilities.models[].id consumers (#28).
        const verbose = args.verbose === true;
        return {
          content: [
            {
              type: 'text',
              text: `ACP agents: ${summary}. Active workspace: ${boot.workspace.cwd}, defaults: agent=${boot.prefs.agent}, mode=${boot.prefs.mode}${modelsByAgentText}. Open tabs: ${tabsText}.`,
            },
          ],
          structuredContent: {
            agents: verbose
              ? boot.agents
              : boot.agents.map((a) => leanListAgent(a, boot.prefs?.modelsByAgent?.[a.id] ?? null)),
            workspace: boot.workspace,
            prefs: boot.prefs,
            sessions: verbose ? boot.sessions.slice(0, 15) : boot.sessions.slice(0, 15).map(compactListSession),
            activeSessionId,
            runningSessionIds: [...runningIds],
            queues: boot.queues || {},
          },
        };
      }

      if (name === 'acp_delegate') {
        let result = await hub.delegatePrompt({ ...args, callerConversationId });
        let waiterText = '';
        if (['running', 'needs_permission'].includes(result.status) && result.sessionId && result.turnId) {
          const waitInfo = hub.getTurnWaitInfo?.(result.sessionId, result.turnId);
          if (waitInfo) {
            result = { ...result, ...waitInfo };
            waiterText = `\n\nWaiter: ${waitInfo.waitCmd}`;
          }
        }
        if (normalizeResponseMode(args.responseMode) === 'summary') {
          let text = turnSummaryLine(result);
          if (result.status === 'staged') text += ` Staged draft in composer for session ${result.sessionId} (no turn started).`;
          else if (result.status === 'queued') text += ` Queued follow-up #${result.queuePosition} on busy session ${result.sessionId}; it will start automatically when the active turn finishes.`;
          else if (result.status === 'needs_permission' && !result.waitCmd && !result.error) text += ' needs permission: approve in the ACP pane or switch mode to Auto.';
          if (result.error && result.status !== 'completed') text += ` ${result.error}`;
          text += waiterText;
          return {
            isError: result.status === 'error' ? true : undefined,
            content: [{ type: 'text', text }],
            structuredContent: compactTurnResult(result),
          };
        }
        const text =
          result.status === 'completed'
            ? result.responseText || '(Completed with no text output)'
            : result.status === 'running'
              ? `Delegated turn ${result.turnId} on session ${result.sessionId} is still running. Use the returned waiter command for a zero-token wakeup, or acp_wait as a fallback.\n\nPartial output:\n${result.partialOutput || '(none yet)'}${waiterText}`
              : result.status === 'staged'
                ? `Staged draft in composer for session ${result.sessionId} (no turn started).`
                : result.status === 'queued'
                  ? `Queued follow-up #${result.queuePosition} on busy session ${result.sessionId}; it will start automatically when the active turn finishes.`
                  : result.status === 'needs_permission'
                    ? result.waitCmd
                      ? `Turn ${result.turnId} on session ${result.sessionId} needs permission. Approve it in the ACP pane, then run the waiter again.\n\nWaiter: ${result.waitCmd}`
                      : result.error || `Turn ${result.turnId} on session ${result.sessionId} needs permission. Open the ACP pane or switch mode to Auto, then re-run.`
                    : result.error || `Delegation ended with status: ${result.status}`;
        return {
          isError: result.status === 'error' ? true : undefined,
          content: [{ type: 'text', text }],
          structuredContent: result,
        };
      }

      if (name === 'acp_wait') {
        let result = await hub.waitForTurn(args);
        let waiterText = '';
        if (['running', 'needs_permission'].includes(result.status) && result.sessionId && result.turnId) {
          const waitInfo = hub.getTurnWaitInfo?.(result.sessionId, result.turnId);
          if (waitInfo) {
            result = { ...result, ...waitInfo };
            waiterText = `\n\nWaiter: ${waitInfo.waitCmd}`;
          }
        }
        if (normalizeResponseMode(args.responseMode) === 'summary') {
          let text = turnSummaryLine(result);
          if (result.status === 'needs_permission' && !result.waitCmd && !result.error) text += ' needs permission: approve in the ACP pane or switch mode to Auto.';
          if (result.error && result.status !== 'completed') text += ` ${result.error}`;
          text += waiterText;
          return {
            isError: result.status === 'error' ? true : undefined,
            content: [{ type: 'text', text }],
            structuredContent: compactTurnResult(result),
          };
        }
        const text =
          result.status === 'completed'
            ? result.responseText || '(Completed with no text output)'
            : result.status === 'running'
              ? `Turn ${result.turnId} on session ${result.sessionId} is still running.\n\nPartial output:\n${result.partialOutput || '(none yet)'}${waiterText}`
              : result.status === 'needs_permission'
                ? result.waitCmd
                  ? `Turn ${result.turnId} on session ${result.sessionId} needs permission. Approve it in the ACP pane, then run the waiter again.\n\nWaiter: ${result.waitCmd}`
                  : result.error || `Turn ${result.turnId} on session ${result.sessionId} needs permission. Open the ACP pane or switch mode to Auto, then re-run.`
              : result.error || `Wait ended with status: ${result.status}`;
        return {
          isError: result.status === 'error' ? true : undefined,
          content: [{ type: 'text', text }],
          structuredContent: result,
        };
      }

      if (name === 'acp_read_session') {
        const data = hub.readSession({ ...args, callerConversationId });
        const text = data.session
          ? `Session "${data.session.title}" (${data.session.agentId}, ${data.status}, ${data.turns.length} items, ${data.touchedFiles.length} touched files).`
          : 'No active ACP session found for this workspace.';
        return {
          content: [{ type: 'text', text }],
          structuredContent: data,
        };
      }

      if (name === 'acp_run_set') {
        const result = await hub.startRunSet({ ...args, callerConversationId });
        if (result.status === 'error' && !result.batchId) {
          return {
            isError: true,
            content: [{ type: 'text', text: result.error || 'Failed to start Run-Set.' }],
            structuredContent: result,
          };
        }
        const runningCount = (result.tasks || []).filter((t) => t.status === 'running').length;
        const queuedCount = (result.tasks || []).filter((t) => t.status === 'queued').length;
        const completedCount = (result.tasks || []).filter((t) => t.status === 'completed').length;
        const waiterLine = result.waitCmd ? `\n\nWaiter: ${result.waitCmd}` : '';
        const text = `Run-Set ${result.batchId} (${result.status}): ${completedCount}/${(result.tasks || []).length} completed, ${runningCount} running, ${queuedCount} queued (maxParallel=${result.maxParallel}).${waiterLine}`;
        return {
          isError: result.status === 'error' ? true : undefined,
          content: [{ type: 'text', text }],
          structuredContent: result,
        };
      }

      if (name === 'acp_run_set_status') {
        const result = hub.getRunSetStatus(args.batchId);
        if (result.status === 'error' && !result.tasks) {
          return {
            isError: true,
            content: [{ type: 'text', text: result.error || `Run-Set not found: ${args.batchId}` }],
            structuredContent: result,
          };
        }
        const tasks = result.tasks || [];
        const completedCount = tasks.filter((t) => t.status === 'completed').length;
        const waiterLine = result.waitCmd ? `\n\nWaiter: ${result.waitCmd}` : '';
        const text = `Run-Set ${result.batchId} (${result.status}): ${completedCount}/${tasks.length} completed.${waiterLine}`;
        return {
          isError: result.status === 'error' ? true : undefined,
          content: [{ type: 'text', text }],
          structuredContent: result,
        };
      }

      if (name === 'acp_run_set_list') {
        const data = hub.listRunSets({ callerConversationId });
        const count = data.runSets?.length || 0;
        return {
          content: [{ type: 'text', text: `${count} Run-Set${count === 1 ? '' : 's'} in this workspace.` }],
          structuredContent: data,
        };
      }

      // #187: app-only on purpose (like acp_session_delete) — deletion is a
      // History-UI action, never a model-facing tool.
      if (name === 'acp_run_set_delete') {
        if (typeof hub.deleteRunSet !== 'function') throw new Error('Run-Set deletion is not available.');
        const data = await hub.deleteRunSet(args.batchId, {
          deleteSessions: args.deleteSessions !== false,
          finishedOnly: args.finishedOnly === true,
        });
        if (data?.reason === 'not_finished_run_set') {
          return { content: [{ type: 'text', text: 'Skipped Run-Set because it is no longer finished.' }], structuredContent: data };
        }
        if (!data?.ok) {
          return {
            isError: true,
            content: [{ type: 'text', text: data?.error || `Run-Set not found: ${args.batchId}` }],
            structuredContent: data || { ok: false, batchId: args.batchId },
          };
        }
        let list = null;
        try {
          list = hub.listRunSets({ callerConversationId });
        } catch {
          list = null;
        }
        return {
          content: [{ type: 'text', text: `Deleted Run-Set ${data.batchId}.` }],
          structuredContent: {
            ...data,
            ...(list ? { runSets: list.runSets, runs: list.runs } : {}),
          },
        };
      }

      if (name === 'acp_bootstrap') {
        const data = hub.bootstrap({ cwd: args.cwd, callerConversationId });
        const sseCfg = sseServer?.getClientConfig();
        const structuredContent = sseCfg
          ? { ...data, sse: { url: sseCfg.url, token: sseCfg.token } }
          : data;
        return {
          content: [{ type: 'text', text: `Bootstrapped ACP (${data.agents.length} agents, ${data.sessions.length} sessions).` }],
          structuredContent,
        };
      }

      if (name === 'acp_agent_probe') {
        const data = await hub.probeAgent(args.agentId, args.cwd, { force: Boolean(args.force) });
        return {
          content: [{ type: 'text', text: `Probed ${data.agentId} (${data.status}).` }],
          structuredContent: data,
        };
      }

      if (name === 'acp_session_create') {
        // #85/#158: return the new tab immediately as an unbound shell. Binding eagerly
        // writes a permanent blank session into the agent's own store for tabs that are
        // never prompted; the first prompt binds lazily.
        const data = await hub.createSession({ ...args, focus: true, persistPrefs: true, deferBind: true, callerConversationId });
        return {
          content: [{ type: 'text', text: `Created session ${data.session.sessionId}.` }],
          structuredContent: data,
        };
      }

      if (name === 'acp_session_open') {
        const data = await hub.openSession(args.sessionId, { focus: true, backgroundBind: true, callerConversationId });
        return {
          content: [{ type: 'text', text: `Opened session ${data.session.sessionId}.` }],
          structuredContent: data,
        };
      }

      if (name === 'acp_session_changeset') {
        const data = hub.getSessionChangeset({ sessionId: args.sessionId, cwd: args.cwd, callerConversationId });
        const text = data.isGitRepo
          ? `${data.files.length} changed file${data.files.length === 1 ? '' : 's'} (+${data.totalAdded} -${data.totalRemoved})${data.branch ? ` on ${data.branch}` : ''}.`
          : 'Workspace is not a Git repository.';
        return {
          content: [{ type: 'text', text }],
          structuredContent: data,
        };
      }

      if (name === 'acp_draft_save') {
        const data = hub.saveDraft(args);
        return { content: [{ type: 'text', text: data.ok ? 'Draft saved.' : data.error }], structuredContent: data, ...(data.ok ? {} : { isError: true }) };
      }

      if (name === 'acp_queue_resume' || name === 'acp_queue_clear') {
        const data = name === 'acp_queue_resume' ? hub.resumeQueue(args.sessionId) : hub.clearQueue(args.sessionId);
        return {
          content: [{ type: 'text', text: data.ok ? `${data.queue.count} queued${data.queue.paused ? ' (paused)' : ''}.` : data.error }],
          structuredContent: data,
          ...(data.ok ? {} : { isError: true }),
        };
      }

      // #151: editable queued prompts. `item_not_found` is a non-error no-op
      // (the prompt started while the editor was open) so the UI can refresh
      // quietly instead of drawing an error banner.
      if (name === 'acp_queue_list' || name === 'acp_queue_update' || name === 'acp_queue_move' || name === 'acp_queue_remove') {
        const data =
          name === 'acp_queue_list'
            ? hub.getQueueDetails(args.sessionId)
            : name === 'acp_queue_update'
              ? hub.updateQueueItem({ sessionId: args.sessionId, queueId: args.queueId, text: args.text })
              : name === 'acp_queue_move'
                ? hub.moveQueueItem({ sessionId: args.sessionId, queueId: args.queueId, direction: args.direction })
                : hub.removeQueueItem({ sessionId: args.sessionId, queueId: args.queueId });
        const text = data.ok
          ? name === 'acp_queue_list'
            ? `${data.queue.count} queued${data.queue.paused ? ' (paused)' : ''}.`
            : data.changed === false
              ? `No change (${data.reason}).`
              : name === 'acp_queue_remove'
                ? 'Queued prompt removed.'
                : 'Queued prompt updated.'
          : data.error;
        const isError = !data.ok && data.reason !== 'item_not_found';
        return { content: [{ type: 'text', text }], structuredContent: data, ...(isError ? { isError: true } : {}) };
      }

      if (name === 'acp_session_delete') {
        const data = await hub.deleteSession(args.sessionId, {
          localOnly: Boolean(args.localOnly),
          finishedAgentOnly: Boolean(args.finishedAgentOnly),
        });
        if (data.reason === 'not_finished_agent') {
          return {
            content: [{ type: 'text', text: 'Skipped session because it is no longer a finished agent.' }],
            structuredContent: data,
          };
        }
        const detail = data.agentDeleted
          ? ' (deleted on agent)'
          : data.agentClosed
            ? ' (closed on agent)'
            : data.warning
              ? ` (${data.warning})`
              : '';
        return {
          content: [{ type: 'text', text: `Deleted session ${args.sessionId}${detail}.` }],
          structuredContent: data,
        };
      }

      if (name === 'acp_prompt_send') {
        const data = await hub.sendUserPrompt({ ...args, callerConversationId });
        return {
          content: [{ type: 'text', text: `Started turn ${data.turnId} on ${data.sessionId}.` }],
          structuredContent: data,
        };
      }

      if (name === 'acp_prompt_cancel') {
        const data = await hub.cancelTurn(args.sessionId, args.turnId);
        return {
          content: [{ type: 'text', text: data.ok ? 'Requested turn cancellation.' : 'No running turn to cancel.' }],
          structuredContent: data,
        };
      }

      if (name === 'acp_session_configure') {
        const data = await hub.configureSession({ ...args, callerConversationId });
        return {
          content: [{ type: 'text', text: 'Updated ACP configuration.' }],
          structuredContent: data,
        };
      }

      if (name === 'acp_workspace_set') {
        const data = hub.setWorkspaceOverride({ ...args, callerConversationId });
        return {
          content: [{ type: 'text', text: `Active workspace set to ${data.workspace.cwd}.` }],
          structuredContent: data,
        };
      }

      if (name === 'acp_workspace_widgets') {
        const data = await hub.setWorkspaceWidgets({
          cwd: args.cwd,
          enabled: Boolean(args.enabled),
          sessionId: args.sessionId,
          callerConversationId,
        });
        const text =
          data.notice ||
          `Generative UI widgets ${data.enabled ? 'enabled' : 'disabled'} for ${data.cwd}.`;
        return {
          content: [{ type: 'text', text }],
          structuredContent: data,
        };
      }

      if (name === 'acp_workspace_files') {
        const targetCwd = args.cwd || workspaceStore.getActiveState({ conversationId: callerConversationId }).cwd;
        const files = await workspaceStore.searchFiles(targetCwd, args.query || '', args.limit || 30);
        return {
          content: [{ type: 'text', text: `Found ${files.length} files.` }],
          structuredContent: { cwd: targetCwd, files },
        };
      }

      if (name === 'acp_workspace_presets') {
        const data = hub.workspacePresets({
          action: args.action,
          cwd: args.cwd,
          preset: args.preset,
          name: args.name,
          callerConversationId,
        });
        const text =
          args.action === 'save'
            ? `Saved workspace preset "${data.presets.find((p) => p.name === args.preset?.name)?.name || args.preset?.name}".`
            : args.action === 'delete'
              ? `Removed workspace preset "${args.name}".`
              : `${data.presets.length} workspace preset${data.presets.length === 1 ? '' : 's'}.`;
        return { content: [{ type: 'text', text }], structuredContent: data };
      }

      if (name === 'acp_permission_respond') {
        const outcome =
          args.outcome === 'selected' && args.optionId
            ? { outcome: 'selected', optionId: args.optionId }
            : { outcome: 'cancelled', reason: 'user declined' };
        const result = eventBus.respondPermission(args.permissionId, outcome);
        return {
          isError: result.ok ? undefined : true,
          content: [{ type: 'text', text: result.ok ? `Resolved permission ${args.permissionId}.` : result.error }],
          structuredContent: result,
        };
      }

      if (name === 'acp_elicitation_respond') {
        const action = args.action === 'accept' || args.action === 'decline' ? args.action : 'cancel';
        const result = eventBus.respondElicitation(args.elicitationId, {
          action,
          ...(action === 'accept' ? { content: args.content } : {}),
        });
        return {
          isError: result.ok ? undefined : true,
          content: [{ type: 'text', text: result.ok ? `Resolved elicitation ${args.elicitationId} (${action}).` : result.error }],
          structuredContent: result,
        };
      }

      if (name === 'acp_poll') {
        const data = await hub.poll({
          afterSeq: args.afterSeq ?? 0,
          timeoutMs: args.timeoutMs ?? 12_000,
          viewId: args.viewId || 'default',
          callerConversationId,
        });
        return {
          content: [{ type: 'text', text: `Polled ${data.events.length} events (seq ${data.seq}).` }],
          structuredContent: data,
        };
      }

      throw new Error(`Unknown tool: ${name}`);
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: err?.message || String(err) }],
        structuredContent: { error: err?.message || String(err) },
      };
    }
  });

  return server;
}

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { CodexBridge } from './codex-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_URI = 'ui://codex-panel/app.html';
const DEFAULT_HTML_PATH = process.env.CODEX_PANEL_APP_HTML || path.join(__dirname, 'dist', 'app.html');
const DEFAULT_DATA_DIR = process.env.CODEX_PANEL_DATA_DIR || path.join(__dirname, '.data');

const VALID_SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const VALID_APPROVALS = new Set(['on-request', 'never', 'untrusted']);

const RESOURCE_META = {
  ui: {
    prefersBorder: false,
  },
};

function sanitizeSandbox(value, fallback = 'workspace-write') {
  return VALID_SANDBOXES.has(value) ? value : fallback;
}

function sanitizeApproval(value, fallback = 'on-request') {
  return VALID_APPROVALS.has(value) ? value : fallback;
}

export function buildSandboxPolicy(sandboxMode, cwd) {
  const mode = sanitizeSandbox(sandboxMode);
  if (mode === 'read-only') {
    return { type: 'readOnly', networkAccess: false };
  }
  if (mode === 'danger-full-access') {
    return { type: 'dangerFullAccess' };
  }
  const root = typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd.trim()) : os.homedir();
  return {
    type: 'workspaceWrite',
    writableRoots: [root],
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false,
  };
}

function flattenThreadItems(thread) {
  if (!thread || !Array.isArray(thread.turns)) return [];
  const out = [];
  for (const turn of thread.turns) {
    if (!Array.isArray(turn?.items)) continue;
    for (const item of turn.items) {
      if (!item || typeof item !== 'object') continue;
      out.push({
        ...item,
        turnId: turn.id,
        turnStatus: turn.status,
      });
    }
  }
  return out;
}

function createPrefsStore(dataDir, defaultCwd) {
  const filePath = path.join(dataDir, 'prefs.json');
  const defaults = {
    cwd: defaultCwd || process.cwd() || os.homedir(),
    model: null,
    effort: null,
    sandbox: 'workspace-write',
    approvalPolicy: 'on-request',
  };

  function load() {
    try {
      if (!existsSync(filePath)) return { ...defaults };
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      return {
        cwd: typeof parsed.cwd === 'string' && parsed.cwd.trim() ? parsed.cwd.trim() : defaults.cwd,
        model: typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : null,
        effort: typeof parsed.effort === 'string' && parsed.effort.trim() ? parsed.effort.trim() : null,
        sandbox: sanitizeSandbox(parsed.sandbox, defaults.sandbox),
        approvalPolicy: sanitizeApproval(parsed.approvalPolicy, defaults.approvalPolicy),
      };
    } catch {
      return { ...defaults };
    }
  }

  function save(patch = {}) {
    const current = load();
    const next = {
      cwd: typeof patch.cwd === 'string' && patch.cwd.trim() ? patch.cwd.trim() : current.cwd,
      model: patch.model !== undefined ? (patch.model ? String(patch.model).trim() : null) : current.model,
      effort: patch.effort !== undefined ? (patch.effort ? String(patch.effort).trim() : null) : current.effort,
      sandbox: patch.sandbox !== undefined ? sanitizeSandbox(patch.sandbox, current.sandbox) : current.sandbox,
      approvalPolicy:
        patch.approvalPolicy !== undefined
          ? sanitizeApproval(patch.approvalPolicy, current.approvalPolicy)
          : current.approvalPolicy,
    };
    mkdirSync(dataDir, { recursive: true });
    const tmp = `${filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    renameSync(tmp, filePath);
    return next;
  }

  return { load, save };
}

export function createCodexPanelServer(options = {}) {
  const bridge = options.bridge || new CodexBridge();
  const dataDir = options.dataDir || DEFAULT_DATA_DIR;
  const appHtmlPath = options.appHtmlPath || DEFAULT_HTML_PATH;
  const prefsStore = createPrefsStore(dataDir, options.defaultCwd);

  const server = new Server(
    { name: 'codex-panel', version: '0.1.0' },
    { capabilities: { tools: {}, resources: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'open_codex',
        title: 'Codex',
        description:
          'Open the interactive Codex side-pane or sidebar panel connected to your local Codex CLI subscription. Calling with {} opens the panel with saved settings.',
        inputSchema: {
          type: 'object',
          properties: {
            cwd: { type: 'string', description: 'Optional working directory to pre-fill in the Codex panel.' },
            threadId: { type: 'string', description: 'Optional existing Codex thread ID to open.' },
          },
        },
        _meta: {
          ui: {
            resourceUri: APP_URI,
          },
          'com.google.antigravity/ui': {
            entrypoints: [
              { type: 'aux_pane', title: 'Codex' },
              { type: 'global', title: 'Codex' },
            ],
          },
        },
      },
      {
        name: 'codex_bootstrap',
        title: 'Bootstrap Codex Panel',
        description: 'App-only: connect to local codex app-server and fetch account, rate limits, models, threads, and prefs.',
        inputSchema: { type: 'object', properties: {} },
        _meta: { ui: { visibility: ['app'] } },
      },
      {
        name: 'codex_prefs_save',
        title: 'Save Codex Panel Prefs',
        description: 'App-only: save working directory, model, effort, sandbox, and approval preferences.',
        inputSchema: {
          type: 'object',
          properties: {
            cwd: { type: 'string' },
            model: { type: ['string', 'null'] },
            effort: { type: ['string', 'null'] },
            sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
            approvalPolicy: { type: 'string', enum: ['on-request', 'never', 'untrusted'] },
          },
        },
        _meta: { ui: { visibility: ['app'] } },
      },
      {
        name: 'codex_thread_start',
        title: 'Start Codex Thread',
        description: 'App-only: start a new Codex thread.',
        inputSchema: {
          type: 'object',
          properties: {
            cwd: { type: 'string' },
            model: { type: ['string', 'null'] },
            sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
            approvalPolicy: { type: 'string', enum: ['on-request', 'never', 'untrusted'] },
          },
        },
        _meta: { ui: { visibility: ['app'] } },
      },
      {
        name: 'codex_thread_open',
        title: 'Open Codex Thread',
        description: 'App-only: resume and read an existing Codex thread with its turns/items.',
        inputSchema: {
          type: 'object',
          properties: {
            threadId: { type: 'string' },
          },
          required: ['threadId'],
        },
        _meta: { ui: { visibility: ['app'] } },
      },
      {
        name: 'codex_turn_start',
        title: 'Send Codex Turn',
        description: 'App-only: send a prompt turn to an active Codex thread.',
        inputSchema: {
          type: 'object',
          properties: {
            threadId: { type: 'string' },
            text: { type: 'string' },
            cwd: { type: 'string' },
            model: { type: ['string', 'null'] },
            effort: { type: ['string', 'null'] },
            sandbox: { type: 'string', enum: ['read-only', 'workspace-write', 'danger-full-access'] },
            approvalPolicy: { type: 'string', enum: ['on-request', 'never', 'untrusted'] },
          },
          required: ['threadId', 'text'],
        },
        _meta: { ui: { visibility: ['app'] } },
      },
      {
        name: 'codex_turn_interrupt',
        title: 'Interrupt Codex Turn',
        description: 'App-only: cancel a running Codex turn.',
        inputSchema: {
          type: 'object',
          properties: {
            threadId: { type: 'string' },
            turnId: { type: 'string' },
          },
          required: ['threadId', 'turnId'],
        },
        _meta: { ui: { visibility: ['app'] } },
      },
      {
        name: 'codex_approval_respond',
        title: 'Respond to Codex Approval',
        description: 'App-only: answer a pending Codex command or file-change approval request.',
        inputSchema: {
          type: 'object',
          properties: {
            approvalId: { type: 'string' },
            decision: { type: 'string', enum: ['accept', 'acceptForSession', 'decline', 'cancel'] },
          },
          required: ['approvalId', 'decision'],
        },
        _meta: { ui: { visibility: ['app'] } },
      },
      {
        name: 'codex_poll',
        title: 'Poll Codex Events',
        description: 'App-only: long-poll for streaming Codex events and pending approvals.',
        inputSchema: {
          type: 'object',
          properties: {
            afterSeq: { type: 'number' },
            timeoutMs: { type: 'number' },
          },
        },
        _meta: { ui: { visibility: ['app'] } },
      },
    ],
  }));

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      {
        uri: APP_URI,
        name: 'Codex Panel',
        mimeType: 'text/html;profile=mcp-app',
        _meta: RESOURCE_META,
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
          _meta: RESOURCE_META,
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = req.params.arguments && typeof req.params.arguments === 'object' ? req.params.arguments : {};

    if (name === 'open_codex') {
      const explicitCwd = typeof args.cwd === 'string' && args.cwd.trim().length > 0;
      const prefs = explicitCwd ? prefsStore.save({ cwd: args.cwd }) : prefsStore.load();
      return {
        content: [{ type: 'text', text: `Opened Codex panel (cwd: ${prefs.cwd}).` }],
        structuredContent: {
          prefs,
          explicitCwd,
          initialThreadId: typeof args.threadId === 'string' && args.threadId.trim() ? args.threadId.trim() : null,
          status: bridge.getStatus(),
        },
      };
    }

    if (name === 'codex_prefs_save') {
      const prefs = prefsStore.save(args);
      return {
        content: [{ type: 'text', text: 'Saved Codex panel preferences.' }],
        structuredContent: { prefs },
      };
    }

    if (name === 'codex_bootstrap') {
      const prefs = prefsStore.load();
      await bridge.ensureStarted();
      const [accountRes, rateLimitsRes, modelsRes, threadsRes] = await Promise.allSettled([
        bridge.request('account/read', { refreshToken: false }),
        bridge.request('account/rateLimits/read', {}),
        bridge.request('model/list', { limit: 100 }),
        bridge.request('thread/list', { limit: 30, archived: false }),
      ]);

      const status = bridge.getStatus();
      if (status.state === 'error') {
        return {
          isError: true,
          content: [{ type: 'text', text: status.lastError || 'Codex app-server failed during bootstrap.' }],
          structuredContent: { status, prefs },
        };
      }

      const models =
        modelsRes.status === 'fulfilled' && Array.isArray(modelsRes.value?.data)
          ? modelsRes.value.data.filter((m) => !m.hidden)
          : [];
      const threads =
        threadsRes.status === 'fulfilled' && Array.isArray(threadsRes.value?.data) ? threadsRes.value.data : [];
      const account = accountRes.status === 'fulfilled' ? accountRes.value : null;
      const rateLimits = rateLimitsRes.status === 'fulfilled' ? rateLimitsRes.value : null;

      return {
        content: [{ type: 'text', text: `Codex connected (${models.length} models, ${threads.length} threads).` }],
        structuredContent: {
          status,
          account,
          rateLimits,
          models,
          threads,
          prefs,
          seq: status.seq,
          pendingApprovals: status.pendingApprovals,
        },
      };
    }

    if (name === 'codex_thread_start') {
      const prefs = prefsStore.save({
        cwd: args.cwd,
        model: args.model,
        sandbox: args.sandbox,
        approvalPolicy: args.approvalPolicy,
      });
      const res = await bridge.request('thread/start', {
        cwd: prefs.cwd,
        model: prefs.model || undefined,
        sandbox: prefs.sandbox,
        approvalPolicy: prefs.approvalPolicy,
      });
      const thread = res?.thread || res;
      if (thread?.id) bridge.markThreadLoaded(thread.id);
      return {
        content: [{ type: 'text', text: `Started Codex thread ${thread?.id || ''}.` }],
        structuredContent: { thread, prefs, seq: bridge.getStatus().seq },
      };
    }

    if (name === 'codex_thread_open') {
      const threadId = String(args.threadId || '').trim();
      if (!threadId) {
        return { isError: true, content: [{ type: 'text', text: 'Missing threadId.' }] };
      }
      await bridge.request('thread/resume', { threadId });
      bridge.markThreadLoaded(threadId);
      const readRes = await bridge.request('thread/read', { threadId, includeTurns: true });
      const thread = readRes?.thread || { id: threadId };
      const items = flattenThreadItems(thread);
      return {
        content: [{ type: 'text', text: `Opened Codex thread ${threadId}.` }],
        structuredContent: {
          thread,
          items,
          seq: bridge.getStatus().seq,
        },
      };
    }

    if (name === 'codex_turn_start') {
      const threadId = String(args.threadId || '').trim();
      const text = String(args.text || '');
      if (!threadId || !text.trim()) {
        return { isError: true, content: [{ type: 'text', text: 'Both threadId and text are required.' }] };
      }
      const prefs = prefsStore.save({
        cwd: args.cwd,
        model: args.model,
        effort: args.effort,
        sandbox: args.sandbox,
        approvalPolicy: args.approvalPolicy,
      });

      // Ensure the thread is loaded in the current codex app-server instance (recovers seamlessly after crash/restart)
      await bridge.ensureStarted();
      if (!bridge.isThreadLoaded(threadId)) {
        await bridge.request('thread/resume', { threadId });
        bridge.markThreadLoaded(threadId);
      }

      const res = await bridge.request('turn/start', {
        threadId,
        input: [{ type: 'text', text, text_elements: [] }],
        cwd: prefs.cwd,
        model: prefs.model || undefined,
        effort: prefs.effort || undefined,
        sandboxPolicy: buildSandboxPolicy(prefs.sandbox, prefs.cwd),
        approvalPolicy: prefs.approvalPolicy,
      });
      const turn = res?.turn || res;
      return {
        content: [{ type: 'text', text: `Started turn ${turn?.id || ''} on ${threadId}.` }],
        structuredContent: { turn, prefs },
      };
    }

    if (name === 'codex_turn_interrupt') {
      const threadId = String(args.threadId || '').trim();
      const turnId = String(args.turnId || '').trim();
      if (!threadId || !turnId) {
        return { isError: true, content: [{ type: 'text', text: 'Both threadId and turnId are required.' }] };
      }
      await bridge.request('turn/interrupt', { threadId, turnId });
      return {
        content: [{ type: 'text', text: `Interrupted turn ${turnId}.` }],
        structuredContent: { ok: true },
      };
    }

    if (name === 'codex_approval_respond') {
      const result = bridge.respondApproval(args.approvalId, args.decision);
      return {
        content: [{ type: 'text', text: result.ok ? `Sent approval decision: ${args.decision}` : result.error }],
        structuredContent: result,
      };
    }

    if (name === 'codex_poll') {
      const polled = await bridge.poll(args.afterSeq ?? 0, args.timeoutMs ?? 12_000);
      return {
        content: [{ type: 'text', text: `Polled ${polled.events.length} events (seq ${polled.seq}).` }],
        structuredContent: polled,
      };
    }

    throw new Error(`Unknown tool: ${name}`);
  });

  return server;
}

function normalizeToolCallMessage(message) {
  if (
    message &&
    typeof message === 'object' &&
    message.method === 'tools/call' &&
    message.params &&
    typeof message.params === 'object' &&
    typeof message.params.arguments === 'string'
  ) {
    const trimmed = message.params.arguments.trim();
    if (!trimmed) {
      return { ...message, params: { ...message.params, arguments: {} } };
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ...message, params: { ...message.params, arguments: parsed } };
      }
    } catch {
      // Leave invalid JSON string untouched
    }
  }
  return message;
}

class CoercingStdioServerTransport extends StdioServerTransport {
  set onmessage(handler) {
    this._wrappedOnMessage = handler
      ? (message, extra) => handler(normalizeToolCallMessage(message), extra)
      : undefined;
  }

  get onmessage() {
    return this._wrappedOnMessage;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const bridge = new CodexBridge();
  const server = createCodexPanelServer({ bridge });
  const transport = new CoercingStdioServerTransport();

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    bridge.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);

  await server.connect(transport);
}

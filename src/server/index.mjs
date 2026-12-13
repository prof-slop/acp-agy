#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from './stores.mjs';
import { createAgentRegistry } from './agent-registry.mjs';
import { createEventBus } from './event-bus.mjs';
import { createAcpHub } from './acp-hub.mjs';
import { createAcpServer } from './mcp-server.mjs';
import { createSseServer } from './sse-server.mjs';
import { createWidgetStore } from './widget-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');

export function normalizeToolCallMessage(message) {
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

export class CoercingStdioServerTransport extends StdioServerTransport {
  set onmessage(handler) {
    this._wrappedOnMessage = handler
      ? (message, extra) => handler(normalizeToolCallMessage(message), extra)
      : undefined;
  }

  get onmessage() {
    return this._wrappedOnMessage;
  }
}

function isEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(path.resolve(process.argv[1]));
  } catch {
    return metaUrl === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

const isMain = isEntrypoint(import.meta.url);
if (isMain && process.env.ACP_AGY_NESTED === '1') {
  const server = new Server(
    { name: 'acp-agy', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  server.setRequestHandler(CallToolRequestSchema, async () => ({
    isError: true,
    content: [
      {
        type: 'text',
        text: 'Nested ACP panel is disabled inside an ACP-spawned Antigravity session (ACP_AGY_NESTED=1).',
      },
    ],
  }));
  const transport = new CoercingStdioServerTransport();
  const shutdown = () => process.exit(0);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  await server.connect(transport);
} else if (isMain) {
  const dataDir = process.env.ACP_AGY_DATA_DIR || process.env.PLUGIN_DATA || path.join(PLUGIN_ROOT, '.data');
  const prefsStore = createPrefsStore(dataDir);
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, process.cwd() || os.homedir());
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: PLUGIN_ROOT, dataDir });
  const eventBus = createEventBus();
  // #157: the SSE server hosts widget records on loopback and emits them into
  // transcripts through the hub; the hub reads the live widget endpoint config
  // back (for acp-genui injection) once the SSE server is listening.
  const widgetStore = createWidgetStore(dataDir);
  const getWorkspaceRoots = ({ sessionId } = {}) => {
    const roots = [];
    const add = (candidate) => {
      if (typeof candidate !== 'string' || !candidate) return;
      const resolved = path.resolve(candidate);
      if (!roots.includes(resolved)) roots.push(resolved);
    };
    const session = sessionId ? sessionStore.get(sessionId) : null;
    if (session) {
      // Session-scoped: only this session's cwd (plus its conversation's
      // workspace paths when the active workspace is that conversation) —
      // never an unrelated active workspace.
      add(session.cwd);
      const active = workspaceStore.getActiveState();
      if (session.conversationId && active.conversationId === session.conversationId) {
        add(active.cwd);
        for (const workspacePath of active.workspacePaths || []) add(workspacePath);
      }
      return roots;
    }
    const active = workspaceStore.getActiveState();
    add(active.cwd);
    for (const workspacePath of active.workspacePaths || []) add(workspacePath);
    return roots;
  };
  let sseServer = null;
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    dataDir,
    widgetStore,
    getWidgetServerConfig: () => sseServer?.getClientConfig() ?? null,
  });
  sseServer = createSseServer({
    hub,
    dataDir,
    eventBus,
    widgetStore,
    onWidgetCreated: (record) => hub.recordWidget(record),
    getWorkspaceRoots,
    isWidgetSessionAvailable: (sessionId) => hub.isWidgetSessionAvailable(sessionId),
  });
  try {
    await sseServer.start();
  } catch {
    // Restricted sandboxes may disallow loopback listen; acp_poll fallback remains active.
  }
  const server = createAcpServer({ hub, workspaceStore, eventBus, sseServer });
  const transport = new CoercingStdioServerTransport();

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await Promise.race([
      Promise.allSettled([hub.close(), sseServer.close()]),
      new Promise((r) => setTimeout(r, 250)),
    ]);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);

  await server.connect(transport);
}

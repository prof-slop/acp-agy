#!/usr/bin/env node
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { APP_URI, createAcpServer } from '../src/server/mcp-server.mjs';
import { createSseServer } from '../src/server/sse-server.mjs';
import { createWidgetStore } from '../src/server/widget-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const DEFAULT_APP_HTML = path.join(PLUGIN_ROOT, 'dist', 'app.html');
const MOCK_AGENT_PATH = path.join(PLUGIN_ROOT, 'test', 'mock-acp-agent.mjs');

const HOST_THEMES = {
  dark: {
    '--color-background-primary': '#141518',
    '--color-background-secondary': '#1b1d22',
    '--color-background-tertiary': 'rgba(255, 255, 255, 0.06)',
    '--color-background-inverse': '#e8eaed',
    '--color-background-disabled': 'rgba(255, 255, 255, 0.04)',
    '--color-background-info': 'rgba(96, 165, 250, 0.14)',
    '--color-background-danger': 'rgba(248, 113, 113, 0.14)',
    '--color-background-success': 'rgba(52, 211, 153, 0.14)',
    '--color-background-warning': 'rgba(251, 191, 36, 0.14)',
    '--color-text-primary': '#e8eaed',
    '--color-text-secondary': '#a0a8b5',
    '--color-text-tertiary': '#767f8e',
    '--color-text-inverse': '#111317',
    '--color-text-disabled': '#5c6472',
    '--color-text-info': '#93c5fd',
    '--color-text-danger': '#f87171',
    '--color-text-success': '#34d399',
    '--color-text-warning': '#fbbf24',
    '--color-border-primary': 'rgba(255, 255, 255, 0.12)',
    '--color-border-secondary': 'rgba(255, 255, 255, 0.07)',
    '--color-border-inverse': 'rgba(17, 19, 23, 0.2)',
    '--color-border-info': 'rgba(96, 165, 250, 0.35)',
    '--color-border-danger': 'rgba(248, 113, 113, 0.35)',
    '--color-border-success': 'rgba(52, 211, 153, 0.35)',
    '--color-border-warning': 'rgba(251, 191, 36, 0.35)',
    '--color-ring-primary': '#60a5fa',
    '--color-ring-info': '#60a5fa',
    '--color-ring-danger': '#f87171',
    '--color-ring-success': '#34d399',
    '--color-ring-warning': '#fbbf24',
    '--font-sans': '-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif',
  },
  light: {
    '--color-background-primary': '#ffffff',
    '--color-background-secondary': '#ffffff',
    '--color-background-tertiary': 'rgba(0, 0, 0, 0.055)',
    '--color-background-inverse': '#111827',
    '--color-background-disabled': 'rgba(15, 23, 42, 0.04)',
    '--color-background-info': 'rgba(37, 99, 235, 0.1)',
    '--color-background-danger': 'rgba(220, 38, 38, 0.1)',
    '--color-background-success': 'rgba(21, 128, 61, 0.12)',
    '--color-background-warning': 'rgba(180, 83, 9, 0.1)',
    '--color-text-primary': '#111827',
    '--color-text-secondary': '#4b5563',
    '--color-text-tertiary': '#6b7280',
    '--color-text-inverse': '#ffffff',
    '--color-text-disabled': '#9ca3af',
    '--color-text-info': '#2563eb',
    '--color-text-danger': '#dc2626',
    '--color-text-success': '#15803d',
    '--color-text-warning': '#b45309',
    '--color-border-primary': 'rgba(0, 0, 0, 0.08)',
    '--color-border-secondary': 'rgba(0, 0, 0, 0.06)',
    '--color-border-inverse': 'rgba(255, 255, 255, 0.2)',
    '--color-border-info': 'rgba(37, 99, 235, 0.3)',
    '--color-border-danger': 'rgba(220, 38, 38, 0.3)',
    '--color-border-success': 'rgba(21, 128, 61, 0.3)',
    '--color-border-warning': 'rgba(180, 83, 9, 0.3)',
    '--color-ring-primary': '#2563eb',
    '--color-ring-info': '#2563eb',
    '--color-ring-danger': '#dc2626',
    '--color-ring-success': '#15803d',
    '--color-ring-warning': '#b45309',
    '--font-sans': '-apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif',
  },
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 5 * 1024 * 1024) {
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function writeJson(res, statusCode, body) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function renderHostHtml({ initialTheme, initialSurface, initialWidth, cwd, includeMock, sseEnabled }) {
  const bootConfig = JSON.stringify({
    initialTheme,
    initialSurface,
    initialWidth,
    cwd,
    includeMock,
    sseEnabled,
    themes: HOST_THEMES,
  }).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="en" data-theme="${initialTheme}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ACP-AGY UI Dogfood Host</title>
  <style>
    :root {
      color-scheme: light dark;
      --host-bg: #0c0d10;
      --host-bar: #16181d;
      --host-fg: #e5e7eb;
      --host-muted: #9ca3af;
      --host-border: rgba(255, 255, 255, 0.12);
      --host-btn: rgba(255, 255, 255, 0.06);
      --host-btn-active: #2563eb;
      --host-btn-active-fg: #ffffff;
    }
    html[data-theme="light"] {
      --host-bg: #e5e7eb;
      --host-bar: #f3f4f6;
      --host-fg: #111827;
      --host-muted: #4b5563;
      --host-border: rgba(15, 23, 42, 0.12);
      --host-btn: rgba(15, 23, 42, 0.06);
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: var(--host-bg);
      color: var(--host-fg);
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      font-size: 12px;
    }
    .layout {
      display: flex;
      flex-direction: column;
      height: 100%;
    }
    .toolbar {
      flex: 0 0 auto;
      min-height: 38px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      padding: 6px 12px;
      row-gap: 6px;
      background: var(--host-bar);
      border-bottom: 1px solid var(--host-border);
      user-select: none;
    }
    .toolbar-group {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .brand {
      font-weight: 600;
      letter-spacing: -0.01em;
      white-space: nowrap;
    }
    .badge {
      font-size: 11px;
      padding: 2px 6px;
      border-radius: 999px;
      background: var(--host-btn);
      color: var(--host-muted);
      border: 1px solid var(--host-border);
      white-space: nowrap;
    }
    .btn {
      appearance: none;
      border: 1px solid var(--host-border);
      background: var(--host-btn);
      color: var(--host-fg);
      border-radius: 6px;
      padding: 4px 8px;
      font-size: 11.5px;
      cursor: pointer;
      white-space: nowrap;
    }
    .btn:hover { filter: brightness(1.12); }
    .btn.active {
      background: var(--host-btn-active);
      border-color: var(--host-btn-active);
      color: var(--host-btn-active-fg);
    }
    .stage {
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      justify-content: center;
      align-items: stretch;
      padding: 10px;
      gap: 10px;
      overflow: hidden;
    }
    .stage.full-bleed {
      padding: 0;
    }
    .pane-frame-wrap {
      display: flex;
      flex-direction: column;
      height: 100%;
      width: 420px;
      max-width: 100%;
      border: 1px solid var(--host-border);
      border-radius: 0;
      overflow: hidden;
      background: var(--host-bar);
      box-shadow: none;
      transition: width 0.14s ease;
    }
    .stage.full-bleed .pane-frame-wrap {
      width: 100% !important;
      border: none;
      border-radius: 0;
      box-shadow: none;
    }
    iframe#app-frame {
      width: 100%;
      height: 100%;
      border: 0;
      display: block;
      background: transparent;
    }
    .events-drawer {
      width: 320px;
      max-width: 35vw;
      height: 100%;
      display: none;
      flex-direction: column;
      border: 1px solid var(--host-border);
      border-radius: 8px;
      background: var(--host-bar);
      overflow: hidden;
    }
    .events-drawer.open { display: flex; }
    .events-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 8px 10px;
      border-bottom: 1px solid var(--host-border);
      font-weight: 600;
    }
    .events-list {
      flex: 1 1 auto;
      overflow: auto;
      padding: 8px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
    }
    .event-entry {
      padding: 6px 8px;
      border-radius: 6px;
      background: var(--host-btn);
      border: 1px solid var(--host-border);
      word-break: break-word;
      white-space: pre-wrap;
    }
    .event-method {
      color: #60a5fa;
      font-weight: 600;
      margin-bottom: 2px;
    }
  </style>
</head>
<body>
  <div class="layout">
    <header class="toolbar">
      <div class="toolbar-group">
        <span class="brand">ACP-AGY Dogfood Host</span>
        <span class="badge" id="status-badge">connecting...</span>
        <span class="badge" id="surface-badge">aux_pane</span>
      </div>
      <div class="toolbar-group">
        <button class="btn" id="theme-toggle" type="button">Theme: Dark</button>
        <button class="btn width-btn" data-width="360" type="button">360px</button>
        <button class="btn width-btn" data-width="420" type="button">420px</button>
        <button class="btn width-btn" data-width="560" type="button">560px</button>
        <button class="btn width-btn" data-width="global" type="button">Global</button>
        <button class="btn" id="reload-btn" type="button">Reload App</button>
        <button class="btn" id="events-btn" type="button">Host Log (0)</button>
      </div>
    </header>
    <main class="stage" id="stage">
      <div class="pane-frame-wrap" id="pane-wrap">
        <iframe id="app-frame" src="/app.html" title="ACP Side Pane"></iframe>
      </div>
      <aside class="events-drawer" id="events-drawer">
        <div class="events-header">
          <span>Host Bridge Events</span>
          <button class="btn" id="clear-events-btn" type="button">Clear</button>
        </div>
        <div class="events-list" id="events-list"></div>
      </aside>
    </main>
  </div>

  <script>
    (() => {
      const CONFIG = ${bootConfig};
      const frame = document.getElementById('app-frame');
      const stage = document.getElementById('stage');
      const paneWrap = document.getElementById('pane-wrap');
      const statusBadge = document.getElementById('status-badge');
      const surfaceBadge = document.getElementById('surface-badge');
      const themeToggle = document.getElementById('theme-toggle');
      const eventsBtn = document.getElementById('events-btn');
      const eventsDrawer = document.getElementById('events-drawer');
      const eventsList = document.getElementById('events-list');
      const reloadBtn = document.getElementById('reload-btn');
      const clearEventsBtn = document.getElementById('clear-events-btn');
      const widthBtns = Array.from(document.querySelectorAll('.width-btn'));

      let theme = CONFIG.initialTheme === 'light' ? 'light' : 'dark';
      let surface = CONFIG.initialSurface === 'global' ? 'global' : 'aux_pane';
      let paneWidth = CONFIG.initialWidth || 420;
      let initialized = false;
      const hostEvents = [];

      function buildHostCapabilities() {
        if (surface === 'global') {
          return {
            serverTools: {},
            openLinks: {},
          };
        }
        return {
          serverTools: {},
          message: { text: {} },
          updateModelContext: { text: {}, resourceLink: {} },
          openLinks: {},
        };
      }

      function buildHostContext() {
        return {
          theme,
          styles: { variables: CONFIG.themes[theme] },
          displayMode: 'inline',
          availableDisplayModes: ['inline'],
          platform: 'web',
          locale: navigator.language || 'en-US',
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        };
      }

      function postToApp(msg) {
        if (frame.contentWindow) {
          frame.contentWindow.postMessage(msg, '*');
        }
      }

      function recordHostEvent(method, params) {
        const entry = { ts: new Date().toISOString(), method, params };
        hostEvents.push(entry);
        eventsBtn.textContent = 'Host Log (' + hostEvents.length + ')';
        const div = document.createElement('div');
        div.className = 'event-entry';
        div.innerHTML =
          '<div class="event-method">' +
          method.replace(/</g, '&lt;') +
          '</div>' +
          JSON.stringify(params ?? {}, null, 2).replace(/</g, '&lt;');
        eventsList.prepend(div);
      }

      function applyChrome() {
        document.documentElement.setAttribute('data-theme', theme);
        themeToggle.textContent = 'Theme: ' + (theme === 'dark' ? 'Dark' : 'Light');
        surfaceBadge.textContent = surface + (CONFIG.sseEnabled ? ' · SSE' : ' · Poll');
        const isGlobal = surface === 'global';
        stage.classList.toggle('full-bleed', isGlobal);
        if (!isGlobal) {
          paneWrap.style.width = typeof paneWidth === 'number' ? paneWidth + 'px' : String(paneWidth);
        }
        for (const btn of widthBtns) {
          const val = btn.getAttribute('data-width');
          const active = isGlobal ? val === 'global' : String(paneWidth) === val;
          btn.classList.toggle('active', active);
        }
      }

      function setTheme(next) {
        theme = next === 'light' ? 'light' : 'dark';
        applyChrome();
        if (initialized) {
          postToApp({
            jsonrpc: '2.0',
            method: 'ui/notifications/host-context-changed',
            params: {
              theme,
              styles: { variables: CONFIG.themes[theme] },
            },
          });
        }
      }

      function setSurface(nextSurface) {
        surface = nextSurface === 'global' ? 'global' : 'aux_pane';
        applyChrome();
        reloadApp();
      }

      function setWidth(w) {
        if (w === 'global' || w === '100%') {
          setSurface('global');
          return;
        }
        const needReload = surface === 'global';
        surface = 'aux_pane';
        paneWidth = Number(w) || 420;
        applyChrome();
        if (needReload) reloadApp();
      }

      function reloadApp() {
        initialized = false;
        statusBadge.textContent = 'reloading...';
        frame.src = '/app.html?t=' + Date.now();
      }

      async function callServerTool(name, args) {
        const resp = await fetch('/api/tools/call', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, arguments: args || {} }),
        });
        const data = await resp.json();
        if (!resp.ok) {
          throw new Error(data.error || 'Tool call failed (' + resp.status + ')');
        }
        return data;
      }

      function sendToolResult(structuredContent, text) {
        postToApp({
          jsonrpc: '2.0',
          method: 'ui/notifications/tool-result',
          params: {
            content: [{ type: 'text', text: text || 'Opened ACP pane.' }],
            structuredContent: structuredContent || {},
          },
        });
      }

      window.addEventListener('message', async (ev) => {
        if (ev.source !== frame.contentWindow) return;
        const msg = ev.data;
        if (!msg || msg.jsonrpc !== '2.0') return;

        // Notifications from app (no id)
        if (msg.id === undefined || msg.id === null) {
          if (msg.method === 'ui/notifications/initialized') {
            initialized = true;
            statusBadge.textContent = 'connected';
          }
          return;
        }

        const { id, method, params } = msg;
        try {
          if (method === 'ui/initialize') {
            postToApp({
              jsonrpc: '2.0',
              id,
              result: {
                protocolVersion: params?.protocolVersion || '2026-01-26',
                hostInfo: { name: 'Antigravity Dogfood Host', version: '0.1.0' },
                hostCapabilities: buildHostCapabilities(),
                hostContext: buildHostContext(),
              },
            });
            return;
          }

          if (method === 'tools/call') {
            const result = await callServerTool(params?.name, params?.arguments);
            postToApp({ jsonrpc: '2.0', id, result });
            return;
          }

          if (method === 'ui/message') {
            recordHostEvent(method, params);
            const target = params?._meta?.['com.google.antigravity/message']?.target;
            const res = target === 'new'
              ? { _meta: { 'com.google.antigravity/message': { conversationId: 'dogfood-conv-' + hostEvents.length } } }
              : {};
            postToApp({ jsonrpc: '2.0', id, result: res });
            return;
          }

          if (method === 'ui/update-model-context') {
            recordHostEvent(method, params);
            postToApp({ jsonrpc: '2.0', id, result: {} });
            return;
          }

          if (method === 'ui/open-link') {
            recordHostEvent(method, params);
            postToApp({ jsonrpc: '2.0', id, result: {} });
            return;
          }

          if (method === 'com.google.antigravity/toggle-aux-pane') {
            recordHostEvent(method, params);
            const result = surface === 'global' ? { isError: true } : {};
            postToApp({ jsonrpc: '2.0', id, result });
            return;
          }

          postToApp({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: 'Method not found: ' + method },
          });
        } catch (err) {
          postToApp({
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: err?.message || String(err) },
          });
        }
      });

      themeToggle.addEventListener('click', () => setTheme(theme === 'dark' ? 'light' : 'dark'));
      reloadBtn.addEventListener('click', reloadApp);
      eventsBtn.addEventListener('click', () => eventsDrawer.classList.toggle('open'));
      clearEventsBtn.addEventListener('click', () => {
        hostEvents.length = 0;
        eventsList.innerHTML = '';
        eventsBtn.textContent = 'Host Log (0)';
      });
      for (const btn of widthBtns) {
        btn.addEventListener('click', () => setWidth(btn.getAttribute('data-width')));
      }

      applyChrome();

      window.__dogfoodHost = {
        setTheme,
        setWidth,
        setSurface,
        reloadApp,
        callServerTool,
        sendToolResult,
        getEvents: () => hostEvents.slice(),
        clearEvents: () => clearEventsBtn.click(),
        getState: () => ({ theme, surface, paneWidth, initialized, eventsCount: hostEvents.length }),
        getFrame: () => frame,
      };
    })();
  </script>
</body>
</html>`;
}

export async function startDogfoodHost({
  port = 4317,
  cwd = null,
  dataDir = null,
  includeMock = true,
  initialAgent = null,
  initialTheme = 'dark',
  initialSurface = 'aux_pane',
  initialWidth = 420,
  enableSse = true,
  appHtmlPath = DEFAULT_APP_HTML,
  conversationId = 'dogfood-conv-1',
} = {}) {
  if (!existsSync(appHtmlPath)) {
    throw new Error(`UI bundle not found at ${appHtmlPath}. Run "npm run build" first.`);
  }

  // Without an explicit workspace we must never touch the real repo working tree:
  // the mock agent can write files (e.g. [write:src/demo.txt]) straight into cwd.
  // Instead we spin up an isolated temp workspace and delete it on close().
  const explicitCwd = typeof cwd === 'string' ? cwd.trim() : '';
  let resolvedCwd;
  let ownsWorkspace = false;
  if (explicitCwd) {
    resolvedCwd = path.resolve(explicitCwd);
  } else {
    resolvedCwd = mkdtempSync(path.join(os.tmpdir(), 'acp-dogfood-ws-'));
    ownsWorkspace = true;
    // #108: an empty workspace sends real agents searching outside it. Seed a few
    // small files so read-only prompts have something to read.
    mkdirSync(path.join(resolvedCwd, 'src', 'server'), { recursive: true });
    writeFileSync(path.join(resolvedCwd, 'README.md'), '# Dogfood workspace\n\nSample files for UI dogfooding.\n', 'utf8');
    writeFileSync(path.join(resolvedCwd, 'package.json'), '{\n  "name": "dogfood-sample",\n  "version": "0.0.0"\n}\n', 'utf8');
    writeFileSync(path.join(resolvedCwd, 'src', 'server', 'hello.mjs'), "export const hello = () => 'hello from the dogfood workspace';\n", 'utf8');
  }

  let ownsDataDir = false;
  let effectiveDataDir = dataDir ? path.resolve(dataDir) : null;
  if (!effectiveDataDir) {
    effectiveDataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-agy-dogfood-'));
    ownsDataDir = true;
  } else {
    mkdirSync(effectiveDataDir, { recursive: true });
  }

  if (includeMock) {
    const agentsFile = path.join(effectiveDataDir, 'agents.json');
    if (!existsSync(agentsFile)) {
      writeFileSync(
        agentsFile,
        JSON.stringify(
          {
            agents: [
              {
                id: 'mock',
                name: 'Mock ACP',
                command: process.execPath,
                args: [MOCK_AGENT_PATH],
              },
            ],
          },
          null,
          2,
        ),
        'utf8',
      );
    }
  }

  const prefsStore = createPrefsStore(effectiveDataDir);
  const chosenAgent = initialAgent || (includeMock ? 'mock' : null);
  if (chosenAgent) {
    const existingPrefs = prefsStore.load();
    if (!existingPrefs.agent || ownsDataDir || initialAgent) {
      prefsStore.save({ agent: chosenAgent });
    }
  }

  // Seed the workspace hook so dogfood exercises the live Antigravity sync path:
  // workspace.autoSynced becomes true (green ws-chip dot) and #43 conversation-scoped
  // tabs are driven by a real conversationId instead of falling back to manual mode.
  if (conversationId !== null) {
    const activeWorkspaceFile = path.join(effectiveDataDir, 'active-workspace.json');
    if (!existsSync(activeWorkspaceFile)) {
      writeFileSync(
        activeWorkspaceFile,
        JSON.stringify(
          {
            cwd: resolvedCwd,
            workspacePaths: [resolvedCwd],
            conversationId,
            updatedAt: Date.now(),
            recentWorkspaces: [resolvedCwd],
          },
          null,
          2,
        ),
        'utf8',
      );
    }
  }

  const workspaceStore = createWorkspaceStore(effectiveDataDir, prefsStore, resolvedCwd);
  const sessionStore = createSessionStore(effectiveDataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: PLUGIN_ROOT, dataDir: effectiveDataDir });
  const eventBus = createEventBus();
  // #157: live widgets end to end in dogfood — same wiring as src/server/index.mjs.
  const widgetStore = createWidgetStore(effectiveDataDir);
  let sseServer = null;
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    getWidgetServerConfig: () => sseServer?.getClientConfig?.() || null,
  });

  if (enableSse) {
    sseServer = createSseServer({
      hub,
      eventBus,
      widgetStore,
      onWidgetCreated: (rec) => hub.recordWidget(rec),
      isWidgetSessionAvailable: (sessionId) => hub.isWidgetSessionAvailable(sessionId),
      getWorkspaceRoots: ({ sessionId } = {}) => {
        const session = sessionId ? sessionStore.get(sessionId) : null;
        return session?.cwd ? [session.cwd] : [resolvedCwd];
      },
    });
    try {
      await sseServer.start();
    } catch {
      sseServer = null;
    }
  }

  const mcpServer = createAcpServer({ hub, workspaceStore, eventBus, sseServer, appHtmlPath });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'acp-dogfood-host', version: '0.1.0' });
  await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

  const sseOrigin = sseServer?.getClientConfig()?.origin || null;

  const httpServer = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');

      // #144: no icon to serve; a 204 keeps the console free of a noise 404.
      if (req.method === 'GET' && reqUrl.pathname === '/favicon.ico') {
        res.writeHead(204, { 'Cache-Control': 'max-age=86400' });
        res.end();
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/') {
        const html = renderHostHtml({
          initialTheme,
          initialSurface,
          initialWidth,
          cwd: resolvedCwd,
          includeMock,
          sseEnabled: Boolean(sseOrigin),
        });
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/app.html') {
        const resource = await mcpClient.readResource({ uri: APP_URI });
        const html = resource?.contents?.[0]?.text || '';
        const connectSrc = sseOrigin ? `${sseOrigin}` : "'none'";
        const csp = [
          "default-src 'none'",
          "script-src 'unsafe-inline'",
          "style-src 'unsafe-inline'",
          'img-src data: blob:',
          // #157: the KaTeX stylesheet loads its fonts from the jsDelivr CDN.
          'font-src data: blob: https://cdn.jsdelivr.net',
          'media-src data: blob:',
          `connect-src ${connectSrc}`,
          // #157: widget iframes are served from the SSE loopback origin.
          ...(sseOrigin ? [`frame-src ${connectSrc}`] : []),
        ].join('; ');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': csp,
        });
        res.end(html);
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/tools/call') {
        const raw = await readBody(req);
        const parsed = raw ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed.name !== 'string' || !parsed.name.trim()) {
          writeJson(res, 400, { error: 'Missing tool name' });
          return;
        }
        const args = parsed.arguments && typeof parsed.arguments === 'object' ? parsed.arguments : {};
        const result = await mcpClient.callTool({ name: parsed.name, arguments: args });
        writeJson(res, 200, result);
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/health') {
        const agents = agentRegistry.listAgents().map((a) => ({
          id: a.id,
          name: a.name,
          status: a.status,
          builtIn: a.builtIn,
        }));
        writeJson(res, 200, {
          ok: true,
          cwd: resolvedCwd,
          dataDir: effectiveDataDir,
          sseOrigin,
          agents,
        });
        return;
      }

      writeJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (!res.headersSent) {
        writeJson(res, 500, { error: err?.message || String(err) });
      } else {
        res.end();
      }
    }
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, '127.0.0.1', () => {
      httpServer.removeListener('error', reject);
      resolve();
    });
  });

  const addr = httpServer.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const url = `http://127.0.0.1:${actualPort}`;

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await new Promise((resolve) => {
      httpServer.closeAllConnections?.();
      httpServer.close(() => resolve());
    });
    await Promise.allSettled([mcpClient.close(), hub.close(), sseServer?.close()]);
    if (ownsWorkspace) {
      try {
        rmSync(resolvedCwd, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors on exit
      }
    }
    if (ownsDataDir) {
      try {
        rmSync(effectiveDataDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors on exit
      }
    }
  }

  return {
    url,
    port: actualPort,
    cwd: resolvedCwd,
    dataDir: effectiveDataDir,
    sseOrigin,
    hub,
    mcpClient,
    close,
  };
}

export function parseCliArgs(argv) {
  const opts = {
    port: 4317,
    cwd: null,
    dataDir: null,
    includeMock: true,
    initialAgent: null,
    initialTheme: 'dark',
    initialSurface: 'aux_pane',
    initialWidth: 420,
    enableSse: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--port' && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if (arg === '--cwd' && argv[i + 1]) {
      opts.cwd = argv[++i];
    } else if (arg === '--data-dir' && argv[i + 1]) {
      opts.dataDir = argv[++i];
    } else if (arg === '--agent' && argv[i + 1]) {
      opts.initialAgent = argv[++i];
    } else if (arg === '--theme' && argv[i + 1]) {
      opts.initialTheme = argv[++i];
    } else if (arg === '--surface' && argv[i + 1]) {
      opts.initialSurface = argv[++i];
    } else if (arg === '--width' && argv[i + 1]) {
      opts.initialWidth = Number(argv[++i]);
    } else if (arg === '--no-mock') {
      opts.includeMock = false;
    } else if (arg === '--mock') {
      // #80: explicit no-op twin of --no-mock; the mock agent is on by default.
      opts.includeMock = true;
    } else if (arg === '--no-sse') {
      opts.enableSse = false;
    }
  }
  return opts;
}

function isEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(path.resolve(process.argv[1]));
  } catch {
    return metaUrl === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isEntrypoint(import.meta.url)) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`Usage: node scripts/dogfood-ui.mjs [options]

Options:
  --port <n>          Loopback port to listen on (default: 4317, 0 for ephemeral)
  --cwd <path>        Initial workspace directory (default: isolated temporary workspace
                     under os.tmpdir(), removed on shutdown)
  --agent <id>        Initial default agent (default: mock, or claude/codex/opencode)
  --no-mock           Do not register test/mock-acp-agent.mjs
  --mock              Explicitly register test/mock-acp-agent.mjs (default)
  --no-sse            Disable loopback SSE server (forces acp_poll fallback)
  --theme <mode>      Initial host theme: dark | light (default: dark)
  --surface <type>    Initial surface: aux_pane | global (default: aux_pane)
  --width <px>        Initial side-pane width in px (default: 420)
  --data-dir <path>   Persist state in this directory instead of an ephemeral temp dir
`);
    process.exit(0);
  }

  const host = await startDogfoodHost(opts);
  console.log(`ACP-AGY UI Dogfood Host listening at ${host.url}`);
  console.log(`Workspace: ${host.cwd}`);
  if (!opts.cwd) console.log('           (seeded sample files; pass --cwd <dir> to dogfood against a real project)');
  console.log(`Data dir:  ${host.dataDir}`);
  console.log(`SSE:       ${host.sseOrigin || 'disabled (acp_poll fallback)'}`);
  console.log(`Mock tips: send [ask] for permissions, [slow:2500] for streaming/cancel, [crash] for error recovery.`);

  const shutdown = async () => {
    await host.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

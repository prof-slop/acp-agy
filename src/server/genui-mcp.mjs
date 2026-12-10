// #157: built-in Generative UI MCP server (`acp-genui`), injected into
// widgets-enabled ACP sessions by session-config.mjs. It is a thin stdio
// forwarder: render_widget / open_dashboard calls are POSTed to the loopback
// widget host (ACP_AGY_WIDGET_ENDPOINT) with the shared X-ACP-Token, and the
// host persists the widget and emits the transcript item.
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { ALLOWED_LIBRARIES } from './widget-store.mjs';

// Concise (~180-token) authoring guardrails. Coding sessions only pay for this
// when widgets are enabled, because the server is only injected then.
export const GENUI_INSTRUCTIONS = [
  'Use render_widget to show an inline interactive widget in the ACP transcript and open_dashboard to (re)open a widget in the expanded pane.',
  'Pass fragment HTML (not a full document). Request libraries by preset key only — jsxgraph, plotly, three, chartjs, jstat, mermaid, d3, katex, tailwind — the host preloads pinned CDN scripts/styles; do not add your own CDN tags.',
  'Strict CSP: no eval and no new Function (JSXGraph: use a parametric curve, never functiongraph), no fetch(), XHR or WebSockets, no workers, and no nested iframes.',
  'Keep inline widgets <= 430px tall (height is clamped 120-780) and fluid-width responsive.',
  'Theme with CSS variables (--background, --card, --foreground, --primary, --chart-1..6) and listen for the themechange event.',
  'Call window.askAgent(prompt) to ask the agent a follow-up and window.updateModelContext(text) to share widget state with the next prompt. Set window.__GENUI_CLEANUP__ to release timers, listeners, and WebGL resources.',
].join(' ');

const LIBRARY_ENUM = [...ALLOWED_LIBRARIES];

function errorResult(text) {
  return {
    isError: true,
    content: [{ type: 'text', text }],
    structuredContent: { error: text },
  };
}

async function postWidget(payload) {
  const endpoint = process.env.ACP_AGY_WIDGET_ENDPOINT;
  if (!endpoint) {
    throw new Error('ACP_AGY_WIDGET_ENDPOINT is not configured for the acp-genui MCP server.');
  }
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-ACP-Token': process.env.ACP_AGY_WIDGET_TOKEN || '',
    },
    body: JSON.stringify(payload),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    // Non-JSON error bodies fall through to the status-based message below.
  }
  if (!res.ok) {
    throw new Error(data?.error || `Widget endpoint returned ${res.status}.`);
  }
  return data?.widget || {};
}

function buildPayload(args, mode) {
  const payload = { mode };
  if (typeof args.id === 'string' && args.id) payload.id = args.id;
  // Session routing comes from the per-session env injected at session/new
  // or session/load time, never from tool arguments.
  if (process.env.ACP_AGY_SESSION_ID) payload.sessionId = process.env.ACP_AGY_SESSION_ID;
  if (process.env.ACP_AGY_WORKSPACE_CWD) payload.workspaceCwd = process.env.ACP_AGY_WORKSPACE_CWD;
  if (typeof args.title === 'string' && args.title) payload.title = args.title;
  // Empty/whitespace html counts as omitted, so open_dashboard({ id, html: "" })
  // reopens the stored widget instead of overwriting it with "".
  if (typeof args.html === 'string' && args.html.trim().length > 0) payload.html = args.html;
  if (Array.isArray(args.libraries)) payload.libraries = args.libraries;
  if (typeof args.height === 'number') payload.height = args.height;
  if (typeof args.savePath === 'string' && args.savePath) payload.savePath = args.savePath;
  return payload;
}

const WIDGET_PROPERTIES = {
  id: { type: 'string', description: 'Optional existing widget id (reopen/update).' },
  title: { type: 'string', description: 'Optional widget title shown in the transcript card header.' },
  html: { type: 'string', description: 'Widget HTML fragment (scripts execute in the sandboxed viewer under a strict CSP).' },
  libraries: {
    type: 'array',
    items: { type: 'string', enum: LIBRARY_ENUM },
    description: 'Optional pinned CDN library presets to preload.',
  },
  height: { type: 'number', description: 'Optional widget height in px (clamped 120-780; keep inline widgets <= 430px).' },
  savePath: { type: 'string', description: 'Optional .html path inside the workspace to also write a standalone runnable copy.' },
};

export function createGenuiServer() {
  const server = new Server(
    { name: 'acp-genui', version: '0.1.0' },
    { capabilities: { tools: {} }, instructions: GENUI_INSTRUCTIONS },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'render_widget',
        title: 'Render Widget',
        description:
          'Render an interactive HTML widget inline in the ACP transcript. Keep inline widgets <= 430px tall; no eval, no fetch(), and no custom CDN tags — request libraries by preset key.',
        inputSchema: {
          type: 'object',
          properties: WIDGET_PROPERTIES,
          required: ['html'],
        },
      },
      {
        name: 'open_dashboard',
        title: 'Open Dashboard',
        description:
          'Open or reopen a widget in the expanded full-pane dashboard. Omit html to reopen by id, or omit both id and html to reopen the latest widget in this session.',
        inputSchema: {
          type: 'object',
          properties: WIDGET_PROPERTIES,
        },
      },
    ],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = req.params.arguments && typeof req.params.arguments === 'object' ? req.params.arguments : {};
    try {
      if (name === 'render_widget') {
        if (typeof args.html !== 'string' || !args.html.trim()) {
          return errorResult('render_widget requires a non-empty html string.');
        }
        const widget = await postWidget(buildPayload(args, 'inline'));
        const title = widget.title || args.title || 'Widget';
        const mirror = widget.mirroredPath ? ` Saved standalone copy to ${widget.mirroredPath}.` : '';
        return {
          content: [{ type: 'text', text: `Rendered "${title}" (${widget.id}) inline.${mirror}` }],
          structuredContent: widget,
        };
      }
      if (name === 'open_dashboard') {
        const widget = await postWidget(buildPayload(args, 'pane'));
        const title = widget.title || args.title || 'Widget';
        const mirror = widget.mirroredPath ? ` Saved standalone copy to ${widget.mirroredPath}.` : '';
        return {
          content: [{ type: 'text', text: `Opened "${title}" (${widget.id}) in expanded view.${mirror}` }],
          structuredContent: widget,
        };
      }
      return errorResult(`Unknown tool: ${name}`);
    } catch (err) {
      return errorResult(err?.message || String(err));
    }
  });

  return server;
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
  const server = createGenuiServer();
  const transport = new StdioServerTransport();
  const shutdown = () => process.exit(0);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.on('end', shutdown);
  process.stdin.on('close', shutdown);
  await server.connect(transport);
}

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
import { WIDGET_GUIDE_TOPICS, widgetGuide } from './genui-guide.mjs';

export { WIDGET_GUIDE_TOPICS };

// Concise authoring guardrails. Coding sessions only pay for this
// when widgets are enabled, because the server is only injected then.
export const GENUI_INSTRUCTIONS = [
  'Use render_widget inline and open_dashboard for expanded or reopened widgets.',
  'Pass an HTML fragment and request preset libraries only: jsxgraph, plotly, three, chartjs, jstat, mermaid, d3, katex, tailwind. The host loads their assets.',
  'Never hand-draw math or charts in raw SVG or canvas with guessed coordinates; use the matching preset: JSXGraph for 2D math, vectors and draggable geometry; Plotly for 3D and scientific plots; Chart.js with jStat for statistics; Mermaid for flowcharts; D3 for force graphs and trees; Three.js for custom 3D; KaTeX for equations.',
  'Before using a library, call widget_guide with its name (or "layout" / "bridge") for a short CSP-safe recipe.',
  'For inline widgets, set a meaningful height hint (<= 430px) that matches the real content, use fluid-width/flush layout, and avoid nested scrollers. The host already draws the card: no outer border, background, shadow or max-width wrapper. To stay under 430px, put the plot and controls in two columns instead of stacking. Never use height:100%, 100vh, or h-screen on a top-level inline container. Use open_dashboard for tall or multi-tab views.',
  'Call render_widget last, then write concise explanatory prose directly.',
  'Strict CSP: no eval, new Function, fetch(), XHR, WebSockets, workers, nested iframes, or JessieCode strings. Use function/array parents for JSXGraph curves (avoid functiongraph), [x,y] for points, and existing points for arrow endpoints.',
  'For math, never leave raw $...$ in HTML. Render KaTeX with throwOnError:true inside try/catch and provide a semantic HTML fallback.',
  'For interactive updates, coalesce input with requestAnimationFrame and mutate existing charts/points in place; do not recreate charts while dragging.',
  'Use semantic theme variables (--background, --card, --foreground, --muted-foreground, --border, --primary, --chart-1..6) and font: inherit, and listen for themechange when drawing to canvas.',
  'Connect the widget to the chat: call window.updateModelContext(text) after every state change (debounced) so the user can ask about what they see, and add a window.askAgent(prompt) button for the obvious follow-up question. window.openExternalLink(url) opens a web link and window.openFileInSidePane(uri) opens a workspace file. Set window.__GENUI_CLEANUP__ to release timers, listeners, and WebGL resources. Pass savePath only when the user explicitly requests a standalone HTML copy or snapshot.',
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
  height: { type: 'number', description: 'Initial height hint in px; set to fit content and keep render_widget at or below 430px.' },
  savePath: { type: 'string', description: 'Optional workspace .html copy; set only when the user explicitly requests a standalone file or visual snapshot.' },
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
          'Render a fluid, interactive HTML fragment inline (<= 430px; height is an initial hint). Never set top-level height:100%, 100vh, or h-screen; avoid nested scrollers. The host already draws the card, border, background and padding: do not add an outer border/background/shadow/max-width wrapper, and fill the full width. Use preset libraries only. Follow strict CSP and safe math/graph rules. Make this the final tool call, then explain the result in prose.',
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
          'Open or reopen a tall or multi-tab widget in the expanded full-pane dashboard. Omit html to reopen by id, or omit both id and html to reopen the latest widget in this session. Use preset libraries and the same strict CSP and safe math/graph authoring rules as render_widget.',
        inputSchema: {
          type: 'object',
          properties: WIDGET_PROPERTIES,
        },
      },
      {
        name: 'widget_guide',
        title: 'Widget Guide',
        description:
          'Get a short CSP-safe recipe for building a widget with one library (jsxgraph, plotly, three, chartjs, mermaid, d3, katex) or for layout and the chat bridge. Call it before writing a widget with that library. Read-only; renders nothing.',
        inputSchema: {
          type: 'object',
          properties: {
            topic: { type: 'string', enum: WIDGET_GUIDE_TOPICS, description: 'Recipe to return. Omit for the topic list plus layout and bridge basics.' },
          },
        },
        annotations: { readOnlyHint: true },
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
      if (name === 'widget_guide') {
        const topic = typeof args.topic === 'string' ? args.topic.trim().toLowerCase() : '';
        const text = widgetGuide(topic);
        if (!text) return errorResult(`Unknown topic "${args.topic}". Topics: ${WIDGET_GUIDE_TOPICS.join(', ')}.`);
        return { content: [{ type: 'text', text }] };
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

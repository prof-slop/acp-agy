import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { flushMicrotasks, mountAppHarness } from './helpers/app-harness.mjs';

async function bundleCjs(contents) {
  const { build } = await import('esbuild');
  const out = await build({
    stdin: { contents, resolveDir: path.resolve('src/ui'), loader: 'tsx' },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    write: false,
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  return mod.exports;
}

const {
  buildWidgetIframeUrl,
  parseWidgetBridgeMessage,
  WidgetRow,
  WidgetOverlay,
  renderTranscript,
  renderWidgetRow,
  renderWidgetOverlay,
} = await bundleCjs(`
  import { createElement } from 'react';
  import { renderToStaticMarkup } from 'react-dom/server';
  import { buildWidgetIframeUrl, parseWidgetBridgeMessage, WidgetRow, WidgetOverlay } from './components/WidgetRow';
  import { Transcript } from './components/Transcript';
  export { buildWidgetIframeUrl, parseWidgetBridgeMessage, WidgetRow, WidgetOverlay };
  export const renderTranscript = (props) => renderToStaticMarkup(createElement(Transcript, props));
  export const renderWidgetRow = (props) => renderToStaticMarkup(createElement(WidgetRow, props));
  export const renderWidgetOverlay = (props) => renderToStaticMarkup(createElement(WidgetOverlay, props));
`);

const SSE = { url: 'http://127.0.0.1:4321/events', token: 'abc' };
const knownWindow = { name: 'known-widget-frame' };
const strangerWindow = { name: 'stranger' };
const knownWindows = new Set([knownWindow]);
const ev = (source, data) => ({ source, data });

test('#157 buildWidgetIframeUrl builds the exact loopback viewer URL and nulls out missing inputs', () => {
  assert.equal(
    buildWidgetIframeUrl({ url: 'http://127.0.0.1:4321/events', token: 'abc' }, 'w1', 'dark', 'inline'),
    'http://127.0.0.1:4321/widget/w1?token=abc&theme=dark&mode=inline',
  );
  // pane mode maps to the viewer's expanded mode; unknown themes fall back to light.
  assert.equal(
    buildWidgetIframeUrl(SSE, 'w1', 'dark', 'pane'),
    'http://127.0.0.1:4321/widget/w1?token=abc&theme=dark&mode=expanded',
  );
  assert.equal(
    buildWidgetIframeUrl(SSE, 'w1', 'sepia', 'inline'),
    'http://127.0.0.1:4321/widget/w1?token=abc&theme=light&mode=inline',
  );
  assert.equal(buildWidgetIframeUrl(null, 'w1', 'dark', 'inline'), null);
  assert.equal(buildWidgetIframeUrl(undefined, 'w1', 'dark', 'inline'), null);
  assert.equal(buildWidgetIframeUrl({ token: 'abc' }, 'w1', 'dark', 'inline'), null);
  assert.equal(buildWidgetIframeUrl({ url: SSE.url }, 'w1', 'dark', 'inline'), null);
  assert.equal(buildWidgetIframeUrl({ url: 'not a url', token: 'abc' }, 'w1', 'dark', 'inline'), null);
  assert.equal(buildWidgetIframeUrl(SSE, '', 'dark', 'inline'), null);
  assert.equal(buildWidgetIframeUrl(SSE, '   ', 'dark', 'inline'), null);
  assert.equal(buildWidgetIframeUrl(SSE, null, 'dark', 'inline'), null);
  assert.equal(buildWidgetIframeUrl(SSE, undefined, 'dark', 'inline'), null);
});

test('#157 parseWidgetBridgeMessage rejects sources outside the registered iframe window set', () => {
  const ask = { type: 'acp-widget:ask', widgetId: 'w1', prompt: 'hello there' };
  assert.equal(parseWidgetBridgeMessage(ev(strangerWindow, ask), knownWindows), null);
  assert.equal(parseWidgetBridgeMessage(ev(null, ask), knownWindows), null);
  assert.equal(parseWidgetBridgeMessage(null, knownWindows), null);
  assert.equal(parseWidgetBridgeMessage(undefined, knownWindows), null);
  assert.equal(parseWidgetBridgeMessage(ev(knownWindow, ask), null), null);
  assert.equal(parseWidgetBridgeMessage(ev(knownWindow, ask), new Set()), null);
  assert.equal(parseWidgetBridgeMessage(ev(knownWindow, 'ask'), knownWindows), null);
  assert.equal(parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:nope', widgetId: 'w1' }), knownWindows), null);
  assert.equal(parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:ask', prompt: 'hi' }), knownWindows), null, 'missing widgetId is rejected');
});

test('#157 parseWidgetBridgeMessage trims and caps ask prompts and rejects empty ones', () => {
  assert.deepEqual(
    parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:ask', widgetId: 'w1', prompt: '  explain this  ' }), knownWindows),
    { type: 'acp-widget:ask', widgetId: 'w1', prompt: 'explain this' },
  );
  const long = parseWidgetBridgeMessage(
    ev(knownWindow, { type: 'acp-widget:ask', widgetId: 'w1', prompt: ` ${'x'.repeat(9000)} ` }),
    knownWindows,
  );
  assert.equal(long.prompt.length, 8000);
  assert.equal(parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:ask', widgetId: 'w1', prompt: '' }), knownWindows), null);
  assert.equal(parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:ask', widgetId: 'w1', prompt: '   \n\t ' }), knownWindows), null);
  assert.equal(parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:ask', widgetId: 'w1', prompt: 42 }), knownWindows), null);
});

test('#157 parseWidgetBridgeMessage only allows http(s) open-link URLs', () => {
  assert.deepEqual(
    parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:open-link', widgetId: 'w1', url: '  https://example.com/a?b=1  ' }), knownWindows),
    { type: 'acp-widget:open-link', widgetId: 'w1', url: 'https://example.com/a?b=1' },
  );
  assert.equal(
    parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:open-link', widgetId: 'w1', url: 'http://example.com' }), knownWindows)?.url,
    'http://example.com',
  );
  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>1</script>', 'ftp://example.com', '//example.com', '', '   ', 7]) {
    assert.equal(
      parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:open-link', widgetId: 'w1', url: bad }), knownWindows),
      null,
      `rejects ${String(bad)}`,
    );
  }
});

test('#157 parseWidgetBridgeMessage accepts context (including empty-to-clear) and clamped resize', () => {
  assert.deepEqual(
    parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:context', widgetId: 'w1', text: '' }), knownWindows),
    { type: 'acp-widget:context', widgetId: 'w1', text: '' },
  );
  assert.deepEqual(
    parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:context', widgetId: 'w1', text: '   ' }), knownWindows),
    { type: 'acp-widget:context', widgetId: 'w1', text: '' },
  );
  assert.deepEqual(
    parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:context', widgetId: 'w1', text: '  slider=3  ' }), knownWindows),
    { type: 'acp-widget:context', widgetId: 'w1', text: 'slider=3' },
  );
  assert.equal(parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:context', widgetId: 'w1', text: 3 }), knownWindows), null);

  assert.deepEqual(
    parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:resize', widgetId: 'w1', height: 300 }), knownWindows),
    { type: 'acp-widget:resize', widgetId: 'w1', height: 300 },
  );
  assert.equal(parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:resize', widgetId: 'w1', height: 40 }), knownWindows).height, 160);
  assert.equal(parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:resize', widgetId: 'w1', height: 9999 }), knownWindows).height, 560);
  assert.equal(parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:resize', widgetId: 'w1', height: '300' }), knownWindows).height, 300);
  for (const bad of [undefined, null, 'tall', Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(
      parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:resize', widgetId: 'w1', height: bad }), knownWindows),
      null,
      `rejects height ${String(bad)}`,
    );
  }
});

test('#157 parseWidgetBridgeMessage accepts ready and file paths but rejects other schemes for open-file', () => {
  assert.deepEqual(
    parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:ready', widgetId: 'w1' }), knownWindows),
    { type: 'acp-widget:ready', widgetId: 'w1' },
  );
  assert.deepEqual(
    parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:close', widgetId: 'w1' }), knownWindows),
    { type: 'acp-widget:close', widgetId: 'w1' },
    'Escape inside the expanded iframe posts acp-widget:close',
  );
  assert.equal(
    parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:close' }), knownWindows),
    null,
    'close without a widgetId is rejected',
  );
  assert.deepEqual(
    parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:open-file', widgetId: 'w1', uri: 'file:///tmp/ws/a.txt' }), knownWindows),
    { type: 'acp-widget:open-file', widgetId: 'w1', uri: 'file:///tmp/ws/a.txt' },
  );
  assert.equal(
    parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:open-file', widgetId: 'w1', uri: 'src/a.txt' }), knownWindows)?.uri,
    'src/a.txt',
  );
  for (const bad of ['javascript:alert(1)', 'https://example.com/a.txt', 'data:text/html,x', '', '   ', 9]) {
    assert.equal(
      parseWidgetBridgeMessage(ev(knownWindow, { type: 'acp-widget:open-file', widgetId: 'w1', uri: bad }), knownWindows),
      null,
      `rejects uri ${String(bad)}`,
    );
  }
});

test('#157 WidgetRow/WidgetOverlay are memoized, sandboxed with allow-scripts only, and wired in types/transcript/app/styles', () => {
  const rowSrc = readFileSync(path.resolve('src/ui/components/WidgetRow.tsx'), 'utf8');
  assert.match(rowSrc, /const WidgetRow = memo\(/, 'WidgetRow must be wrapped in React.memo');
  assert.match(rowSrc, /const WidgetOverlay = memo\(/, 'WidgetOverlay must be wrapped in React.memo');
  assert.match(rowSrc, /sandbox="allow-scripts"/, 'iframe must use sandbox="allow-scripts"');
  assert.doesNotMatch(rowSrc, /allow-same-origin/, 'allow-same-origin must never appear');
  assert.match(rowSrc, /Escape/, 'overlay must handle Escape to close');
  assert.match(rowSrc, /acp-widget:ask/, 'bridge message types must match the viewer runtime');

  const typesSrc = readFileSync(path.resolve('src/ui/types.ts'), 'utf8');
  assert.match(typesSrc, /'widget'/, "TranscriptItem kind must include 'widget'");
  assert.match(typesSrc, /widgetId\?: string/);
  assert.match(typesSrc, /widgetMode\?: 'inline' \| 'pane'/);
  assert.match(typesSrc, /widgetsEnabledByCwd\?: Record<string, boolean>/);

  const transcriptSrc = readFileSync(path.resolve('src/ui/components/Transcript.tsx'), 'utf8');
  assert.match(transcriptSrc, /item\.kind === 'widget'/, 'Transcript must render widget items');
  assert.match(transcriptSrc, /WidgetRow/, 'Transcript must render widget items via WidgetRow');

  const appSrc = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  assert.match(appSrc, /parseWidgetBridgeMessage\(/, 'App must validate bridge messages');
  assert.match(appSrc, /addEventListener\('message'/, 'App must listen for parent postMessage');
  assert.match(appSrc, /acp-widget:theme/, 'App must broadcast theme updates to widgets');
  assert.match(appSrc, /onhostcontextchanged|hostcontextchanged/, 'App must react to host theme changes');
  assert.match(appSrc, /widgetContextBySession/, 'App must keep the per-session widget context slot (Task 6 consumes it)');
  assert.match(appSrc, /expandedWidget/, 'App must track the expanded overlay widget');
  assert.match(appSrc, /widgetMode === 'pane'/, 'App must auto-expand only pane widgets');
  assert.match(appSrc, /acp-widget:close/, 'App must handle acp-widget:close from the expanded iframe');
  assert.match(appSrc, /parseLocalWidgetCommand\(parsed\.prompt\)/, 'widget ask must be guarded against local /widgets//genui commands');
  assert.match(appSrc, /evt\.type !== 'session\/deleted'/, 'App must prune widget context when a session is deleted');
  assert.doesNotMatch(rowSrc + appSrc + transcriptSrc, /allow-same-origin/);

  // Auto-expand is live-only: it lives in applyEventBatch, never in bootstrap
  // or session-switch paths.
  const applyStart = appSrc.indexOf('const applyEventBatch');
  const applyEnd = appSrc.indexOf('const handleSelectSession');
  assert.ok(applyStart > 0 && applyEnd > applyStart, 'applyEventBatch must exist before session handlers');
  assert.match(appSrc.slice(applyStart, applyEnd), /setExpandedWidget/, 'applyEventBatch must auto-expand live pane widgets');
  const bootstrapStart = appSrc.indexOf('const refreshBootstrap');
  assert.ok(bootstrapStart > 0);
  assert.doesNotMatch(appSrc.slice(bootstrapStart, applyStart), /expandedWidget/, 'bootstrap must never auto-open the overlay');
  const selectStart = appSrc.indexOf('const handleSelectSession');
  const newSessionStart = appSrc.indexOf('const handleNewSession');
  assert.ok(selectStart > 0 && newSessionStart > selectStart);
  assert.doesNotMatch(appSrc.slice(selectStart, newSessionStart), /setExpandedWidget\(/, 'session switch must never auto-open the overlay');

  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  for (const selector of ['.widget-card', '.widget-head', '.widget-frame', '.widget-overlay']) {
    assert.ok(css.includes(selector), `styles.css must define ${selector}`);
  }
});

const transcriptProps = {
  activeAgentName: 'Mock Agent',
  workspaceName: 'repo',
  canSendToHost: true,
  canAttachToHost: true,
  canOpenFiles: false,
  models: [{ id: 'm1', name: 'Mock Sonnet' }],
  activeModelId: 'm1',
  onSendToGemini: () => {},
  onAttachToGemini: () => {},
  onCopyText: () => {},
  onOpenFile: () => {},
  onOpenLink: () => {},
  sse: SSE,
  widgetTheme: 'dark',
  onExpandWidget: () => {},
  onRegisterWidgetWindow: () => {},
  onUnregisterWidgetWindow: () => {},
};

test('#157 Transcript renders a sandboxed inline widget card and keeps hover-actions on the final reply before it', () => {
  const html = renderTranscript({
    ...transcriptProps,
    isStreaming: false,
    items: [
      { id: 'u1', turnId: 't1', kind: 'user', text: 'show me' },
      { id: 'a1', turnId: 't1', kind: 'assistant', text: 'FINAL_REPLY', streaming: false },
      { id: 'w-item-1', turnId: 't1', kind: 'widget', widgetId: 'w1', widgetMode: 'inline', title: 'My Chart', libraries: ['katex'], height: 200 },
    ],
  });

  assert.match(html, /class="widget-card"/);
  assert.match(html, /My Chart/);
  assert.match(html, />Reload</);
  assert.match(html, />Expand</);
  assert.match(html, /sandbox="allow-scripts"/);
  assert.doesNotMatch(html, /allow-same-origin/);
  assert.match(html, /http:\/\/127\.0\.0\.1:4321\/widget\/w1\?token=abc&amp;theme=dark&amp;mode=inline/);
  assert.match(html, /height:200px/, 'inline height comes from the widget item (clamped)');

  const assistantBlocks = html.split('<div class="assistant-block">').slice(1);
  assert.equal(assistantBlocks.length, 1);
  assert.match(assistantBlocks[0], /class="hover-actions"/, 'a trailing widget must not suppress the final reply hover-actions');
});

test('#157 WidgetRow clamps heights, falls back to 380, and shows unavailable without SSE; overlay renders expanded', () => {
  const clamped = renderWidgetRow({
    item: { id: 'wi', kind: 'widget', widgetId: 'w9', widgetMode: 'inline', title: 'Tall', height: 9999 },
    sse: SSE,
    theme: 'light',
  });
  assert.match(clamped, /height:560px/);

  const fallback = renderWidgetRow({
    item: { id: 'wi', kind: 'widget', widgetId: 'w9', widgetMode: 'inline', title: 'Plain', height: null },
    sse: SSE,
    theme: 'light',
  });
  assert.match(fallback, /height:380px/);

  const unavailable = renderWidgetRow({
    item: { id: 'wi', kind: 'widget', widgetId: 'w9', widgetMode: 'inline', title: 'Plain' },
    sse: null,
    theme: 'light',
  });
  assert.match(unavailable, /Widget unavailable/);
  assert.doesNotMatch(unavailable, /<iframe/);

  const overlay = renderWidgetOverlay({
    widgetId: 'w1',
    title: 'Big Widget',
    sse: SSE,
    theme: 'dark',
    onClose: () => {},
  });
  assert.match(overlay, /class="widget-overlay"/);
  assert.match(overlay, /role="dialog"/);
  assert.match(overlay, /Big Widget/);
  assert.match(overlay, />Reload</);
  assert.match(overlay, />Close</);
  assert.match(overlay, /sandbox="allow-scripts"/);
  assert.match(overlay, /mode=expanded/);
});

const WIDGET_SESSION = {
  sessionId: 's1',
  acpSessionId: 'acp-1',
  agentId: 'mock',
  cwd: '/tmp/ws',
  title: 'Widget session',
  modelId: 'mock-a',
  modeId: 'ask',
  createdAt: 1,
  updatedAt: 1,
  lastSource: 'user',
};

test('#157 App auto-expands only newly arrived live pane widgets, never bootstrap history or a redelivery', async () => {
  let pollWaiter = null;
  const pollQueue = [];
  const pushPoll = (res) => {
    if (pollWaiter) {
      const resolve = pollWaiter;
      pollWaiter = null;
      resolve(res);
    } else {
      pollQueue.push(res);
    }
  };
  const paneItem = {
    id: 'widget-live-1',
    turnId: 't1',
    kind: 'widget',
    widgetId: 'pane-widget',
    widgetMode: 'pane',
    title: 'Live Dashboard',
    libraries: [],
    height: 320,
  };

  const app = await mountAppHarness(async ({ name }) => {
    if (name === 'acp_bootstrap') {
      return {
        structuredContent: {
          workspace: { cwd: '/tmp/ws', workspacePaths: ['/tmp/ws'], conversationId: null, pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
          agents: [{ id: 'mock', name: 'Mock ACP', builtIn: false, status: 'available', capabilities: { models: [], modes: [], commands: [] } }],
          prefs: { agent: 'mock', mode: 'ask', modelsByAgent: {}, cwd: null, pinnedCwd: null },
          sessions: [WIDGET_SESSION],
          activeSession: WIDGET_SESSION,
          // Historical pane widget from a previous session visit: must render
          // inline only, never hijack the pane on bootstrap.
          transcript: [{ ...paneItem, id: 'widget-history-1' }],
          pendingPermissions: [],
          backgroundRuns: [],
          seq: 1,
        },
      };
    }
    if (name === 'acp_agent_probe') {
      return { structuredContent: { agentId: 'mock', status: 'available', models: [], modes: [], commands: [] } };
    }
    if (name === 'acp_poll') {
      if (pollQueue.length > 0) return pollQueue.shift();
      return new Promise((resolve) => { pollWaiter = resolve; });
    }
    return { structuredContent: {} };
  });

  try {
    app.render();
    await flushMicrotasks(12);
    app.render();
    await flushMicrotasks(4);
    app.render();
    assert.equal(app.getComponentProps('WidgetOverlay'), null, 'bootstrap history must not auto-open the overlay');

    // A newly arrived live pane widget for the active session auto-expands.
    pushPoll({ structuredContent: { seq: 2, events: [{ type: 'session/item', payload: { sessionId: 's1', item: paneItem } }] } });
    await flushMicrotasks(12);
    app.render();
    const overlayProps = app.getComponentProps('WidgetOverlay');
    assert.ok(overlayProps, 'live pane widget must auto-open the overlay');
    assert.equal(overlayProps.widgetId, 'pane-widget');
    assert.equal(overlayProps.title, 'Live Dashboard');

    // Closing it and redelivering the same item must not reopen it.
    overlayProps.onClose();
    app.render();
    assert.equal(app.getComponentProps('WidgetOverlay'), null);
    pushPoll({ structuredContent: { seq: 3, events: [{ type: 'session/item', payload: { sessionId: 's1', item: paneItem } }] } });
    await flushMicrotasks(12);
    app.render();
    assert.equal(app.getComponentProps('WidgetOverlay'), null, 'redelivered item must not reopen the overlay');
  } finally {
    app.unmount();
  }
});

test('#169 inline widgets join only an adjacent work run in their turn', () => {
  const user = { id: 'u1', turnId: 't1', kind: 'user', text: 'show me' };
  const tool = { id: 'tc1', turnId: 't1', kind: 'tool', title: 'Read chart', status: 'completed' };
  const widget = { id: 'w1', turnId: 't1', kind: 'widget', widgetId: 'chart' };
  const reply = { id: 'a1', turnId: 't1', kind: 'assistant', text: 'Done.' };
  const render = (items) => renderTranscript({ ...transcriptProps, items });
  const run = render([user, tool, widget, reply]);
  assert.match(run, /<div class="work-run"><div class="work-step is-tools is-done">/);
  assert.match(run, /<div class="work-step is-widget is-done"><div class="widget-card"/);
  const beforeWidget = run.split('<div class="work-run">')[1].split('<div class="work-step is-widget')[0];
  assert.equal((beforeWidget.match(/<div\b/g) || []).length, (beforeWidget.match(/<\/div>/g) || []).length,
    'the widget step starts directly inside the still-open work run');

  const standalone = render([user, widget]);
  assert.match(standalone, /class="widget-card"/);
  assert.doesNotMatch(standalone, /class="work-run"/);
  assert.doesNotMatch(render([user, tool, { ...widget, turnId: 't2' }]), /work-step is-widget/);
});

test('#169 inline widget actions stay visible but quiet', () => {
  // Pointing at the widget means pointing into its iframe, which never puts
  // :hover on the card, so hover-only actions would be hard to find.
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  assert.doesNotMatch(css, /\.widget-head-btn \{[^}]*opacity: 0/);
  assert.match(css, /\.widget-head-btn \{[^}]*color: var\(--fg-3\);[^}]*background: transparent;[^}]*border: 0;/);
});

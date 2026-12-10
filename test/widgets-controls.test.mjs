import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mountComposerHarness } from './helpers/composer-harness.mjs';
import { mountTopBarHarness } from './helpers/topbar-harness.mjs';
import { flushMicrotasks, mountAppHarness } from './helpers/app-harness.mjs';

async function loadWidgetCommands() {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/widgetCommands.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

function findAllIn(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findAllIn(child, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  const children = node.props?.children;
  if (children !== undefined) findAllIn(children, pred, out);
  return out;
}

const WS = '/tmp/ws';
const SESSION = {
  sessionId: 's1',
  acpSessionId: 'acp-1',
  agentId: 'mock',
  cwd: WS,
  title: 'Widget controls session',
  modelId: 'mock-a',
  modeId: 'ask',
  createdAt: 1,
  updatedAt: 1,
  lastSource: 'user',
};

test('#157 parseLocalWidgetCommand matches only standalone /widgets and /genui commands', async () => {
  const { parseLocalWidgetCommand, LOCAL_WIDGET_COMMANDS } = await loadWidgetCommands();
  assert.deepEqual(parseLocalWidgetCommand('/widgets'), { action: 'toggle' });
  assert.deepEqual(parseLocalWidgetCommand('/widgets on'), { action: 'on' });
  assert.deepEqual(parseLocalWidgetCommand('/widgets off'), { action: 'off' });
  assert.deepEqual(parseLocalWidgetCommand('/widgets status'), { action: 'status' });
  assert.deepEqual(parseLocalWidgetCommand('/genui on'), { action: 'on' });
  assert.deepEqual(parseLocalWidgetCommand('/genui'), { action: 'toggle' });
  assert.deepEqual(parseLocalWidgetCommand('/genui off'), { action: 'off' });
  assert.deepEqual(parseLocalWidgetCommand('/genui status'), { action: 'status' });
  assert.deepEqual(parseLocalWidgetCommand('  /widgets on  '), { action: 'on' });
  assert.deepEqual(parseLocalWidgetCommand('/WIDGETS OFF'), { action: 'off' });

  assert.equal(parseLocalWidgetCommand('explain /widgets'), null);
  assert.equal(parseLocalWidgetCommand('/compact'), null);
  assert.equal(parseLocalWidgetCommand('/review'), null);
  assert.equal(parseLocalWidgetCommand('/widgets bogus'), null);
  assert.equal(parseLocalWidgetCommand('/widgets on please'), null);
  assert.equal(parseLocalWidgetCommand('/widgetsxyz'), null);
  assert.equal(parseLocalWidgetCommand(''), null);
  assert.equal(parseLocalWidgetCommand('hello'), null);

  assert.deepEqual(
    LOCAL_WIDGET_COMMANDS.map((c) => c.name),
    ['widgets', 'genui'],
  );
  for (const cmd of LOCAL_WIDGET_COMMANDS) {
    assert.match(cmd.description || '', /Generative UI widgets/);
  }
});

test('#157 formatPromptWithWidgetContext prepends context only when non-empty and never mutates the prompt', async () => {
  const { formatPromptWithWidgetContext } = await loadWidgetCommands();
  const prompt = 'Explain this chart';
  assert.equal(formatPromptWithWidgetContext(prompt, null), prompt);
  assert.equal(formatPromptWithWidgetContext(prompt, ''), prompt);
  assert.equal(formatPromptWithWidgetContext(prompt, '   '), prompt);
  assert.equal(formatPromptWithWidgetContext(prompt, undefined), prompt);
  assert.equal(
    formatPromptWithWidgetContext(prompt, 'slider=3'),
    '[Widget context]\nslider=3\n\nExplain this chart',
  );
  assert.equal(prompt, 'Explain this chart', 'the typed prompt string is untouched');
});

const composerBase = (over = {}) => ({
  agents: [{ id: 'claude', name: 'Claude Code', status: 'available' }],
  selectedAgentId: 'claude',
  models: [],
  selectedModelId: null,
  modes: [],
  selectedMode: 'ask',
  commands: [],
  isStreaming: false,
  onSend: () => {},
  onStop: () => {},
  onSelectAgent: () => {},
  onSelectModel: () => {},
  onSelectMode: () => {},
  onSearchFiles: async () => [],
  ...over,
});

test('#157 Composer renders one dismissible widget context chip inside .composer-chips only when context is non-empty', async () => {
  const cleared = [];
  const sent = [];
  const h = await mountComposerHarness(
    composerBase({
      sessionId: 'A',
      widgetContext: 'slider=3',
      onClearWidgetContext: () => cleared.push('clear'),
      onSend: (text, files) => sent.push([text, files]),
    }),
  );
  const chipsRow = () =>
    h.findOne((n) => n.props?.className === 'composer-chips');
  const chipIn = (root) =>
    root ? findAllIn(root, (n) => n.props?.className === 'widget-context-chip') : [];
  try {
    const row = chipsRow();
    assert.ok(row, '.composer-chips must render when widget context is present even without attachments');
    const chips = chipIn(row);
    assert.equal(chips.length, 1, 'exactly one widget context chip');
    assert.equal(chipIn(h.findOne((n) => n.props?.className === 'composer-pills')).length, 0, 'chip must never render in .composer-pills');

    const dismiss = findAllIn(chips[0], (n) => n.type === 'button')[0];
    assert.ok(dismiss, 'chip must be dismissible');
    assert.equal(dismiss.props['aria-label'], 'Remove widget context');
    dismiss.props.onClick();
    assert.deepEqual(cleared, ['clear']);

    // Typing does not mutate the chip flow: textarea keeps exactly the typed text.
    const textarea = () => h.findOne((n) => n.type === 'textarea');
    textarea().props.onChange({ target: { value: 'hello agent' } });
    h.render();
    assert.equal(textarea().props.value, 'hello agent');

    // Replacement: a new context replaces the single slot, never stacks.
    h.render({ widgetContext: 'slider=5' });
    assert.equal(chipIn(chipsRow()).length, 1);
    const chipText = JSON.stringify(chipIn(chipsRow())[0]?.props?.children || '');
    assert.match(chipText, /slider=5/);
    assert.doesNotMatch(chipText, /slider=3/);

    // Empty context clears the chip (and the row when there are no attachments).
    h.render({ widgetContext: '' });
    assert.equal(chipsRow(), null);
    h.render({ widgetContext: null });
    assert.equal(chipsRow(), null);
    h.render({ widgetContext: '   ' });
    assert.equal(chipsRow(), null, 'whitespace-only context must not render the chip');

    // Sending passes the typed text through untouched; App wraps the context.
    h.render({ widgetContext: 'temp=21' });
    textarea().props.onKeyDown({
      key: 'Enter',
      shiftKey: false,
      preventDefault() {},
      nativeEvent: {},
    });
    assert.deepEqual(sent, [['hello agent', []]]);
  } finally {
    h.cleanup();
  }
});

test('#157 TopBar shows the Generative UI widgets toggle only inside the open Workspace menu', async () => {
  const toggles = [];
  const ws = {
    cwd: WS,
    workspacePaths: [WS],
    conversationId: null,
    pinned: false,
    autoSynced: true,
    hookCwd: WS,
    recentWorkspaces: [WS],
    updatedAt: null,
  };
  const h = await mountTopBarHarness({
    sessions: [],
    activeSession: null,
    workspace: ws,
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
    widgetsEnabled: true,
    onToggleWidgets: (enabled) => toggles.push(enabled),
  });
  const toggleButton = (tree) =>
    h.findAll(tree, (n) => n.type === 'button' && n.props?.role === 'menuitemcheckbox')[0] || null;
  try {
    let tree = h.render();
    assert.equal(toggleButton(tree), null, 'no toggle on the top bar button row while the menu is closed');

    const wsChip = h.findAll(tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('ws-chip'))[0];
    assert.ok(wsChip, 'workspace chip trigger must exist');
    wsChip.props.onClick();
    tree = h.render();

    const btn = toggleButton(tree);
    assert.ok(btn, 'toggle must render inside the Workspace popover');
    assert.equal(btn.props['aria-checked'], true);
    assert.match(h.textOf(btn), /Generative UI widgets/);
    const subOf = (node) =>
      h.findAll(node, (n) => String(n.props?.className || '').includes('popover-item-sub')).map((n) => h.textOf(n));
    assert.deepEqual(subOf(btn), ['On']);

    const popover = h.findAll(tree, (n) => n.props?.['aria-label'] === 'Workspace')[0];
    assert.ok(popover, 'Workspace popover must exist');
    assert.equal(
      findAllIn(popover, (n) => n.type === 'button' && n.props?.role === 'menuitemcheckbox').length,
      1,
      'the toggle lives inside the Workspace popover',
    );

    btn.props.onClick();
    assert.deepEqual(toggles, [false], 'clicking while On toggles widgets off');

    tree = h.render({ widgetsEnabled: false });
    const offBtn = toggleButton(tree);
    // The menu may have closed after the click; reopen if needed.
    const activeBtn = offBtn || (() => {
      const chip = h.findAll(tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('ws-chip'))[0];
      chip.props.onClick();
      return toggleButton(h.render());
    })();
    assert.equal(activeBtn.props['aria-checked'], false);
    assert.deepEqual(subOf(activeBtn), ['Off']);
    activeBtn.props.onClick();
    assert.deepEqual(toggles, [false, true], 'clicking while Off toggles widgets on');
  } finally {
    h.cleanup();
  }
});

async function mountWidgetsApp({ agentCommands = [{ name: 'compact', description: 'Compact context' }], widgetsEnabled = true } = {}) {
  const calls = [];
  const prefs = {
    agent: 'mock',
    mode: 'ask',
    modelsByAgent: {},
    cwd: null,
    pinnedCwd: null,
    widgetsEnabledByCwd: widgetsEnabled ? { [WS]: true } : {},
  };
  const app = await mountAppHarness(
    async ({ name, arguments: args }) => {
      calls.push({ name, args });
      if (name === 'acp_bootstrap') {
        return {
          structuredContent: {
            workspace: { cwd: WS, workspacePaths: [WS], conversationId: null, pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [WS], updatedAt: null },
            agents: [{ id: 'mock', name: 'Mock ACP', builtIn: false, status: 'available', capabilities: { models: [], modes: [], commands: agentCommands } }],
            prefs,
            sessions: [SESSION],
            activeSession: SESSION,
            transcript: [],
            pendingPermissions: [],
            backgroundRuns: [],
            seq: 1,
          },
        };
      }
      if (name === 'acp_agent_probe') {
        return { structuredContent: { agentId: 'mock', status: 'available', models: [], modes: [], commands: agentCommands } };
      }
      if (name === 'acp_poll') {
        return new Promise(() => {});
      }
      if (name === 'acp_workspace_widgets') {
        const enabled = Boolean(args?.enabled);
        return {
          structuredContent: {
            enabled,
            cwd: WS,
            prefs: { ...prefs, widgetsEnabledByCwd: enabled ? { [WS]: true } : {} },
            rebound: false,
            notice: null,
          },
        };
      }
      if (name === 'acp_prompt_send') {
        return { structuredContent: { sessionId: SESSION.sessionId } };
      }
      return { structuredContent: {} };
    },
    { realComponents: ['WidgetRow'] },
  );
  app.render();
  await flushMicrotasks(12);
  app.render();
  await flushMicrotasks(4);
  app.render();
  return { app, calls };
}

function toastText(app) {
  const node = app.findAll((n) => n.props?.className === 'toast')[0];
  return node ? String(node.props?.children ?? '') : null;
}

test('#157 App merges local widget commands into Composer autocomplete (deduplicated) without polluting starter chips', async () => {
  const { app } = await mountWidgetsApp();
  try {
    const composerProps = app.getComposerProps();
    assert.ok(composerProps, 'Composer props must exist');
    const names = (composerProps.commands || []).map((c) => c.name);
    assert.ok(names.includes('compact'), 'agent command stays');
    assert.equal(names.filter((n) => n === 'widgets').length, 1, '/widgets appears once');
    assert.equal(names.filter((n) => n === 'genui').length, 1, '/genui appears once');

    const transcriptProps = app.getComponentProps('Transcript');
    const starterLabels = (transcriptProps?.starterChips || []).map((c) => c.label);
    assert.ok(!starterLabels.includes('/widgets'), 'starter chips must not include /widgets');
    assert.ok(!starterLabels.includes('/genui'), 'starter chips must not include /genui');
  } finally {
    app.unmount();
  }

  const dedup = await mountWidgetsApp({
    agentCommands: [
      { name: 'widgets', description: 'Agent widgets command' },
      { name: 'compact', description: 'Compact context' },
    ],
  });
  try {
    const names = (dedup.app.getComposerProps().commands || []).map((c) => c.name);
    assert.equal(names.filter((n) => n === 'widgets').length, 1, 'agent-advertised /widgets is not duplicated');
    assert.equal(names.filter((n) => n === 'genui').length, 1);
  } finally {
    dedup.app.unmount();
  }
});

test('#157 App intercepts /widgets and /genui, talks to acp_workspace_widgets, and toasts instead of prompting', async () => {
  const { app, calls } = await mountWidgetsApp();
  try {
    const promptCalls = () => calls.filter((c) => c.name === 'acp_prompt_send');
    const widgetCalls = () => calls.filter((c) => c.name === 'acp_workspace_widgets');

    // Status (currently enabled): no tool call, no prompt, toast only.
    await app.getComposerProps().onSend('/widgets status', []);
    app.render();
    assert.equal(widgetCalls().length, 0);
    assert.equal(promptCalls().length, 0);
    assert.match(toastText(app) || '', /Generative UI widgets enabled/);

    // Toggle off via /widgets.
    await app.getComposerProps().onSend('/widgets', []);
    app.render();
    assert.equal(widgetCalls().length, 1);
    assert.deepEqual(widgetCalls()[0].args, { cwd: WS, enabled: false, sessionId: 's1' });
    assert.equal(promptCalls().length, 0, 'local command must never reach acp_prompt_send');
    assert.match(toastText(app) || '', /Generative UI widgets disabled/);
    assert.equal(app.getComponentProps('TopBar').widgetsEnabled, false, 'TopBar toggle reflects prefs after /widgets');

    // /genui on turns it back on.
    await app.getComposerProps().onSend('/genui on', []);
    app.render();
    assert.equal(widgetCalls().length, 2);
    assert.equal(widgetCalls()[1].args.enabled, true);
    assert.equal(promptCalls().length, 0);
    assert.equal(app.getComponentProps('TopBar').widgetsEnabled, true);

    // Workspace menu toggle handler goes through the same tool.
    await app.getComponentProps('TopBar').onToggleWidgets(false);
    app.render();
    assert.equal(widgetCalls().length, 3);
    assert.equal(widgetCalls()[2].args.enabled, false);
    assert.equal(promptCalls().length, 0);

    // Normal prompts still go to the agent (and are not intercepted).
    await app.getComposerProps().onSend('explain /widgets', []);
    app.render();
    assert.equal(promptCalls().length, 1);
    assert.equal(promptCalls()[0].args.text, 'explain /widgets');
  } finally {
    app.unmount();
  }
});

test('#157 App keeps one replaceable per-tab widget context slot, wraps it into the next prompt, and clears it after send', async () => {
  // The fake window must exist before mount so App's bridge effect registers on it.
  const listeners = new Map();
  const prevWindow = globalThis.window;
  globalThis.window = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };
  const { app, calls } = await mountWidgetsApp();
  const dispatchWidget = (data, source) => {
    for (const fn of [...(listeners.get('message') || [])]) fn({ source, data });
  };
  try {
    app.render();
    const fakeFrame = { name: 'fake-widget-frame' };
    app.getComponentProps('Transcript').onRegisterWidgetWindow(fakeFrame);

    const context = (text) => ({ type: 'acp-widget:context', widgetId: 'w1', text });
    dispatchWidget(context('slider=3'), fakeFrame);
    app.render();
    assert.equal(app.getComposerProps().widgetContext, 'slider=3');

    // Repeated updates replace the single slot; they never stack.
    dispatchWidget(context('slider=5'), fakeFrame);
    app.render();
    assert.equal(app.getComposerProps().widgetContext, 'slider=5');

    // Dismissing from the chip clears the active tab slot.
    app.getComposerProps().onClearWidgetContext();
    app.render();
    assert.equal(app.getComposerProps().widgetContext, null);

    // Messages from unregistered windows are ignored.
    dispatchWidget(context('stranger=1'), { name: 'stranger' });
    app.render();
    assert.equal(app.getComposerProps().widgetContext, null);

    // Sending wraps the context and clears the slot afterwards.
    dispatchWidget(context('temp=21'), fakeFrame);
    app.render();
    assert.equal(app.getComposerProps().widgetContext, 'temp=21');
    await app.getComposerProps().onSend('Explain this', []);
    app.render();
    const promptCalls = calls.filter((c) => c.name === 'acp_prompt_send');
    assert.equal(promptCalls.length, 1);
    assert.equal(promptCalls[0].args.text, '[Widget context]\ntemp=21\n\nExplain this');
    assert.equal(app.getComposerProps().widgetContext, null, 'context slot clears after send');

    // An empty context message clears the slot without sending.
    dispatchWidget(context('temp=22'), fakeFrame);
    app.render();
    assert.equal(app.getComposerProps().widgetContext, 'temp=22');
    dispatchWidget(context(''), fakeFrame);
    app.render();
    assert.equal(app.getComposerProps().widgetContext, null);

    // A widget must not invoke local /widgets commands via askAgent.
    const promptsBefore = calls.filter((c) => c.name === 'acp_prompt_send').length;
    const widgetToolBefore = calls.filter((c) => c.name === 'acp_workspace_widgets').length;
    dispatchWidget({ type: 'acp-widget:ask', widgetId: 'w1', prompt: '/widgets on' }, fakeFrame);
    await flushMicrotasks();
    app.render();
    assert.equal(
      calls.filter((c) => c.name === 'acp_prompt_send').length,
      promptsBefore,
      'widget ask of /widgets must not send a prompt',
    );
    assert.equal(
      calls.filter((c) => c.name === 'acp_workspace_widgets').length,
      widgetToolBefore,
      'widget ask of /widgets must not run the local command',
    );

    // A normal widget ask still sends its prompt.
    dispatchWidget({ type: 'acp-widget:ask', widgetId: 'w1', prompt: 'summarize this chart' }, fakeFrame);
    await flushMicrotasks();
    app.render();
    const promptsAfter = calls.filter((c) => c.name === 'acp_prompt_send');
    assert.equal(promptsAfter.length, promptsBefore + 1, 'normal widget ask must send');
    assert.equal(promptsAfter.at(-1).args.text, 'summarize this chart');
  } finally {
    app.unmount();
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('#157 styles define the widget context chip and App wires formatPromptWithWidgetContext', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  assert.ok(css.includes('.widget-context-chip'), 'styles.css must define .widget-context-chip');
  const appSrc = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  assert.match(appSrc, /formatPromptWithWidgetContext\(/);
  assert.match(appSrc, /parseLocalWidgetCommand\(/);
  assert.match(appSrc, /acp_workspace_widgets/);
  assert.match(appSrc, /LOCAL_WIDGET_COMMANDS/);
});

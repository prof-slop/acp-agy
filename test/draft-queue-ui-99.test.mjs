import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mountComposerHarness } from './helpers/composer-harness.mjs';

async function loadReducerModule() {
  const { build } = await import('esbuild');
  const out = await build({ entryPoints: [path.resolve('src/ui/sessionEventReducer.ts')], bundle: true, format: 'esm', platform: 'node', write: false });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

const baseProps = (over = {}) => ({
  agents: [{ id: 'claude', name: 'Claude Code', status: 'available' }],
  selectedAgentId: 'claude', models: [], selectedModelId: null, modes: [], selectedMode: 'ask',
  commands: [], isStreaming: false, onSend: () => {}, onStop: () => {}, onSelectAgent: () => {},
  onSelectModel: () => {}, onSelectMode: () => {}, onSearchFiles: async () => [], ...over,
});

test('reducer mirrors session/queue events (count, paused, previews) and drops empty/deleted queues (#99)', async () => {
  const { reduceEventBatch } = await loadReducerModule();
  const state = {
    sessions: [{ sessionId: 's1' }], activeSession: { sessionId: 's1' }, transcript: [], agentCaps: {}, sessionEffortMap: {},
    prefs: {}, workspace: { cwd: '/w' }, workspaceCwd: '/w', deferredWorkspaceCwd: null, ephemeralCwd: null,
    composerInsert: { seq: 0, text: '' }, drafts: {}, queues: {}, attention: {}, errorBanner: null, crashAgentId: null, agents: [], isStreaming: false,
  };
  const ev = (type, payload) => ({ type, payload });
  const r1 = reduceEventBatch(state, { events: [ev('session/queue', { sessionId: 's1', count: 2, paused: true, previews: ['a', 'b'] })] });
  assert.deepEqual(r1.state.queues, { s1: { count: 2, paused: true, previews: ['a', 'b'] } });
  assert.deepEqual(state.queues, {}, 'input state must not be mutated');
  const r2 = reduceEventBatch(r1.state, { events: [ev('session/queue', { sessionId: 's1', count: 1 })] });
  assert.deepEqual(r2.state.queues.s1, { count: 1, paused: false, previews: [] });
  const r3 = reduceEventBatch(r2.state, { events: [ev('session/queue', { sessionId: 's1', count: 0 })] });
  assert.deepEqual(r3.state.queues, {});
  const r4 = reduceEventBatch(r2.state, { events: [ev('session/deleted', { sessionId: 's1' })] });
  assert.deepEqual(r4.state.queues, {});
});

test('composer drafts are isolated per tab and flushed to the server on switch (#99)', async () => {
  const saves = [];
  const h = await mountComposerHarness(baseProps({
    sessionId: 'A',
    drafts: { B: { text: 'bee draft', files: ['b.ts'] } },
    onDraftChange: (sid, text, files) => saves.push({ sid, text, files }),
  }));
  const textarea = () => h.findOne((n) => n.type === 'textarea');
  try {
    assert.equal(textarea().props.value, '');
    textarea().props.onChange({ target: { value: 'alpha text' } });
    h.render();
    assert.equal(textarea().props.value, 'alpha text');

    // Switch A -> B: A's draft is flushed immediately; B shows only its own draft + attachments.
    h.render({ sessionId: 'B' });
    h.render();
    assert.deepEqual(saves.find((s) => s.sid === 'A'), { sid: 'A', text: 'alpha text', files: [] });
    assert.equal(textarea().props.value, 'bee draft');
    assert.ok(h.findAll((n) => n.props?.className === 'attached-chip').length === 1, 'B keeps its @file attachment');
    assert.ok(!saves.some((s) => s.sid === 'B'), 'restoring a draft must not echo a save');

    // A fresh tab starts empty; switching back restores A without server help.
    h.render({ sessionId: 'C' });
    h.render();
    assert.equal(textarea().props.value, '');
    assert.equal(h.findAll((n) => n.props?.className === 'attached-chip').length, 0);
    h.render({ sessionId: 'A' });
    h.render();
    assert.equal(textarea().props.value, 'alpha text');
  } finally { h.cleanup(); }
});

test('composer hydrates active tab draft when bootstrap arrives after mount (#99)', async () => {
  const saves = [];
  const h = await mountComposerHarness(baseProps({
    sessionId: null,
    drafts: {},
    onDraftChange: (sid, text, files) => saves.push({ sid, text, files }),
  }));
  const textarea = () => h.findOne((n) => n.type === 'textarea');
  try {
    assert.equal(textarea().props.value, '');
    // Pane reload: bootstrap resolves with both activeSession and persisted drafts in one render.
    h.render({ sessionId: 'A', drafts: { A: { text: 'restored on reload', files: ['a.ts'] } } });
    h.render();
    assert.equal(textarea().props.value, 'restored on reload');
    assert.equal(h.findAll((n) => n.props?.className === 'attached-chip').length, 1);
    assert.equal(saves.length, 0, 'hydrating persisted draft must not echo acp_draft_save');
  } finally { h.cleanup(); }
});

test('composer queue chip shows N queued with Clear, and Resume only when paused (#99)', async () => {
  const calls = [];
  const h = await mountComposerHarness(baseProps({
    sessionId: 'A', queue: { count: 2, paused: false, previews: ['x'] },
    onClearQueue: () => calls.push('clear'), onResumeQueue: () => calls.push('resume'),
  }));
  try {
    const chip = () => h.findOne((n) => n.props?.className === 'queue-chip');
    const buttons = () => h.findAll((n) => n.type === 'button' && n.props?.className === 'queue-chip-btn');
    assert.ok(chip());
    assert.equal(buttons().length, 1, 'only Clear while running normally');
    buttons()[0].props.onClick();
    h.render({ queue: { count: 1, paused: true, previews: ['x'] } });
    assert.equal(buttons().length, 2);
    buttons()[0].props.onClick();
    assert.deepEqual(calls, ['clear', 'resume']);
    h.render({ queue: null });
    assert.equal(chip(), null);
  } finally { h.cleanup(); }
});

test('queue chip styling is monochrome, motionless and 360px-safe; App wires bootstrap drafts/queues (#99)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const chip = css.match(/\.queue-chip \{[^}]*\}/)?.[0] || '';
  assert.ok(chip, '.queue-chip rule must exist');
  assert.match(chip, /flex-wrap: wrap/, 'must wrap instead of overflowing at 360px');
  assert.match(chip, /max-width: 100%/);
  const rules = css.match(/\.queue-chip[^{]*\{[^}]*\}/g) || [];
  assert.ok(rules.length >= 3);
  for (const rule of rules) {
    assert.doesNotMatch(rule, /--warning|--accent|--danger|animation|transition/, `queue chip must stay monochrome/motionless: ${rule}`);
  }
  const app = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  assert.match(app, /setDrafts\(data\.drafts \|\| \{\}\)/);
  assert.match(app, /setQueues\(data\.queues \|\| \{\}\)/);
  assert.match(app, /acp_draft_save/);
  assert.match(app, /acp_queue_resume/);
  assert.match(app, /acp_queue_clear/);
});

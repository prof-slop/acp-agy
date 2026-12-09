import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mountComposerHarness } from './helpers/composer-harness.mjs';

const baseProps = (over = {}) => ({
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

const QUEUE_ITEMS = [
  { queueId: 'q1', text: 'first prompt', files: ['a.ts', 'b.ts'], mode: 'plan', modelId: 'mock-opus', effort: 'high', queuedAt: 1 },
  { queueId: 'q2', text: 'second prompt', files: [], mode: 'ask', modelId: 'mock-sonnet', queuedAt: 2 },
];

test('queued-prompt editor edits, reorders and removes by queueId while keeping Resume/Clear (#151)', async () => {
  const calls = [];
  const h = await mountComposerHarness(
    baseProps({
      sessionId: 'A',
      queue: { count: 2, paused: true, previews: ['first prompt', 'second prompt'] },
      queueItems: QUEUE_ITEMS,
      onLoadQueue: () => calls.push('load'),
      onQueueUpdate: async (queueId, text) => {
        calls.push(['update', queueId, text]);
        return true;
      },
      onQueueMove: async (queueId, direction) => {
        calls.push(['move', queueId, direction]);
        return true;
      },
      onQueueRemove: async (queueId) => {
        calls.push(['remove', queueId]);
        return true;
      },
      onClearQueue: () => calls.push('clear'),
      onResumeQueue: () => calls.push('resume'),
    }),
  );
  const button = (label) => h.findOne((n) => n.type === 'button' && n.props?.['aria-label'] === label);
  const queuedTextareas = () =>
    h.findAll((n) => n.type === 'textarea' && String(n.props?.['aria-label'] || '').startsWith('Queued prompt'));
  try {
    assert.equal(h.findOne((n) => n.props?.className === 'queue-editor'), null, 'editor starts collapsed');

    const toggle = h.findOne((n) => n.props?.className === 'queue-chip-btn queue-chip-toggle');
    assert.ok(toggle, 'the existing queue chip gains an Edit toggle');
    assert.equal(toggle.props['aria-expanded'], false);
    assert.equal(toggle.props['aria-controls'], 'queued-prompt-editor');
    toggle.props.onClick();
    h.render();

    assert.ok(calls.includes('load'), 'opening the editor asks the server for full items');
    const editor = h.findOne((n) => n.props?.className === 'queue-editor');
    assert.ok(editor, 'editor renders when expanded');
    assert.equal(editor.props.role, 'region');
    assert.equal(editor.props['aria-label'], 'Queued prompts');
    assert.equal(
      h.findOne((n) => n.props?.className === 'queue-chip-btn queue-chip-toggle').props['aria-expanded'],
      true,
    );

    // Existing Resume/Clear semantics are untouched.
    const chipButtons = h.findAll((n) => n.type === 'button' && n.props?.className === 'queue-chip-btn');
    assert.deepEqual(
      chipButtons.map((n) => n.props.children),
      ['Resume', 'Clear'],
    );

    assert.equal(queuedTextareas().length, 2);
    assert.equal(queuedTextareas()[0].props.value, 'first prompt');
    assert.equal(queuedTextareas()[1].props.value, 'second prompt');

    // Metadata survives into the editor so the user can see what will run.
    const meta = JSON.stringify(h.findAll((n) => n.props?.className === 'queue-editor-meta'));
    assert.match(meta, /plan/);
    assert.match(meta, /mock-opus/);
    assert.match(meta, /mock-sonnet/);
    assert.match(meta, /high/);
    assert.match(meta, /attachment/);

    // Boundaries and unchanged text are disabled; editing enables Save.
    assert.equal(button('Move queued prompt 1 earlier').props.disabled, true);
    assert.equal(button('Move queued prompt 2 later').props.disabled, true);
    assert.equal(button('Save queued prompt 1').props.disabled, true);
    queuedTextareas()[0].props.onChange({ target: { value: 'first edited' } });
    h.render();
    assert.equal(queuedTextareas()[0].props.value, 'first edited');
    assert.equal(button('Save queued prompt 1').props.disabled, false);

    button('Save queued prompt 1').props.onClick();
    assert.deepEqual(calls.at(-1), ['update', 'q1', 'first edited']);

    button('Move queued prompt 2 earlier').props.onClick();
    assert.deepEqual(calls.at(-1), ['move', 'q2', 'earlier']);

    button('Remove queued prompt 1').props.onClick();
    assert.deepEqual(calls.at(-1), ['remove', 'q1']);

    // Blank text cannot be saved, even if the server would also reject it.
    queuedTextareas()[0].props.onChange({ target: { value: '   ' } });
    h.render();
    assert.equal(button('Save queued prompt 1').props.disabled, true);

    chipButtons[0].props.onClick();
    chipButtons[1].props.onClick();
    assert.deepEqual(calls.slice(-2), ['resume', 'clear']);
  } finally {
    h.cleanup();
  }
});

test('queued-prompt editor shows loading/empty states and closes on tab switch (#151)', async () => {
  const h = await mountComposerHarness(
    baseProps({
      sessionId: 'A',
      queue: { count: 1, paused: false, previews: ['x'] },
      queueItems: null,
      onLoadQueue: () => {},
    }),
  );
  try {
    h.findOne((n) => n.props?.className === 'queue-chip-btn queue-chip-toggle').props.onClick();
    h.render();
    assert.ok(h.findOne((n) => n.props?.className === 'queue-editor-empty'));

    h.render({ queueItems: [] });
    h.render();
    assert.match(
      String(h.findOne((n) => n.props?.className === 'queue-editor-empty').props.children),
      /starting/,
    );

    h.render({ sessionId: 'B' });
    h.render();
    assert.equal(h.findOne((n) => n.props?.className === 'queue-editor'), null, 'tab switch closes the editor');
  } finally {
    h.cleanup();
  }
});

test('App wires the queued-prompt editor tools and styles stay inside the composer (#151)', () => {
  const app = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  assert.match(app, /acp_queue_list/);
  assert.match(app, /acp_queue_update/);
  assert.match(app, /acp_queue_move/);
  assert.match(app, /acp_queue_remove/);
  assert.match(app, /queueItems=\{activeSession/);
  const composer = readFileSync(path.resolve('src/ui/components/Composer.tsx'), 'utf8');
  assert.match(composer, /aria-controls="queued-prompt-editor"/);
  assert.match(composer, /aria-label=\{`Queued prompt \$\{index \+ 1\} text`\}/);
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const editor = css.match(/\.queue-editor \{[^}]*\}/)?.[0] || '';
  assert.ok(editor, '.queue-editor rule must exist');
  assert.match(editor, /max-width: 100%/);
  assert.doesNotMatch(css.match(/\.queue-editor[^{]*\{[^}]*\}/g)?.join('\n') || '', /animation|transition/);
});

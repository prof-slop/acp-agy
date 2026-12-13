// #193: Agents space waiting count header, Hide done affordance,
// 2-line sidebar title clamping, and Light-mode active tab contrast.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { mountComponentHarness } from './helpers/component-harness.mjs';

const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
const hasClass = (node, cls) => String(node?.props?.className || '').split(/\s+/).includes(cls);
const textOf = (n) => (n == null || typeof n === 'boolean' ? '' : typeof n === 'string' || typeof n === 'number' ? String(n) : Array.isArray(n) ? n.map(textOf).join('') : textOf(n.props?.children));

const row = (id, status) => ({
  sessionId: id,
  agentId: 'claude',
  title: `Agent ${id}`,
  status,
  step: '',
  updatedAt: 100,
});

test('AgentList header includes waiting and running counts and omits 0-count parts (#193)', async () => {
  const h = await mountComponentHarness('components/GeminiSpace', 'AgentList', {
    rows: [],
    agents: [],
    selectedId: null,
    onSelect: () => {},
    onClearDone: () => {},
  });
  try {
    h.render({
      rows: [row('1', 'waiting'), row('2', 'running'), row('3', 'done')],
      agents: [],
      selectedId: '1',
      onSelect: () => {},
      onClearDone: () => {},
    });
    const headBoth = textOf(h.findAll((n) => hasClass(n, 'gs-list-head'))[0]);
    assert.match(headBoth, /3 agents · 1 waiting · 1 running/);
    const hideBtn = h.findAll((n) => hasClass(n, 'gs-clear'))[0];
    assert.equal(textOf(hideBtn).trim(), 'Hide done');
    assert.match(hideBtn.props.title, /without deleting them from History/);

    h.render({
      rows: [row('1', 'done')],
      agents: [],
      selectedId: '1',
      onSelect: () => {},
      onClearDone: () => {},
    });
    const headDoneOnly = textOf(h.findAll((n) => hasClass(n, 'gs-list-head'))[0]);
    assert.match(headDoneOnly, /^1 agent/);
    assert.equal(headDoneOnly.includes('waiting'), false);
    assert.equal(headDoneOnly.includes('running'), false);
  } finally {
    h.cleanup();
  }
});

test('CSS clamps .gs-row-title to 2 lines and strengthens .history-tab-btn.on Light-mode contrast (#193)', () => {
  assert.match(css, /\.gs-row-title\s*\{[^}]*-webkit-line-clamp:\s*2;/);
  assert.match(css, /\.history-tab-btn\.on\s*\{[^}]*light-dark\(/);
});

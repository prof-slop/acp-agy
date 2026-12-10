import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mountComposerHarness } from './helpers/composer-harness.mjs';

const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');

const baseProps = {
  agents: [
    { id: 'claude', name: 'Claude Code', status: 'available' },
    { id: 'my-custom', name: 'My Custom Agent', status: 'available' },
  ],
  selectedAgentId: 'claude',
  models: [{ id: 'm1', name: 'Sonnet (1M context)' }],
  selectedModelId: 'm1',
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
};

/** Body of every `@media (<query>) { ... }` block with the given query, brace-balanced. */
function mediaBlocks(query) {
  const out = [];
  const needle = `@media (${query})`;
  let from = 0;
  for (;;) {
    const at = css.indexOf(needle, from);
    if (at < 0) return out;
    const open = css.indexOf('{', at);
    let depth = 1;
    let i = open + 1;
    for (; i < css.length && depth > 0; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
    }
    out.push(css.slice(open + 1, i - 1));
    from = i;
  }
}

test('agent pill is marked icon-capable only for agents we ship an icon for (#145)', async () => {
  const h = await mountComposerHarness(baseProps);
  try {
    const agentPill = () =>
      h.findOne((n) => n.type === 'button' && /ctrl-pill--shrink\b/.test(String(n.props.className || '')));
    assert.match(agentPill().props.className, /\bctrl-pill--has-icon\b/, 'Claude has an icon');
    assert.equal(agentPill().props['aria-label'], 'Agent: Claude Code', 'name stays in the accessible label');
    assert.equal(agentPill().props.title, 'Claude Code', 'name stays in the tooltip');

    h.render({ selectedAgentId: 'my-custom' });
    assert.doesNotMatch(agentPill().props.className, /ctrl-pill--has-icon/, 'custom agents keep their name');
  } finally {
    h.cleanup();
  }
});

test('the 440px breakpoint that forced two rows is gone (#145)', () => {
  for (const block of mediaBlocks('max-width: 440px')) {
    assert.doesNotMatch(block, /\.composer-(bar|pills|agent-model)\b/, 'no ≤440px composer-bar layout rules');
  }
});

test('above 400px the bar stays on one row; only ≤400px may wrap (#145)', () => {
  const base = css.slice(css.indexOf('/* #49 single-row composer'));
  assert.match(base, /\.composer-pills\s*\{[^}]*flex-wrap:\s*nowrap/, 'one row by default');

  const narrow = mediaBlocks('max-width: 400px').join('\n');
  assert.match(narrow, /\.composer-pills\s*\{[^}]*flex-wrap:\s*wrap/, 'wrapping only kicks in at ≤400px');
  assert.match(narrow, /\.composer-bar\s*\{[^}]*align-items:\s*flex-end/, '± and send sit on the bottom row');
  assert.match(
    narrow,
    /\.ctrl-pill--shrink-first\s*\{[^}]*flex:\s*0 1 auto/,
    'when wrapping, effort/mode move down before the model name is cut',
  );

  for (const [query, blocks] of [['max-width: 440px', mediaBlocks('max-width: 440px')], ['max-width: 520px', mediaBlocks('max-width: 520px')]]) {
    for (const block of blocks) {
      assert.doesNotMatch(block, /\.composer-pills\s*\{[^}]*flex-wrap:\s*wrap/, `${query} must not wrap the bar`);
    }
  }
});

test('selector row has breathing room (#175)', () => {
  const base = css.slice(css.indexOf('/* #49 single-row composer'));
  assert.match(base, /\.composer-pills\s*\{[^}]*gap:\s*6px/, 'pills sit 6px apart, not the #49 3px squeeze');
  assert.match(
    base,
    /\.ctrl-pill\.ctrl-pill--quiet\s*\{[^}]*padding-inline:\s*8px/,
    'quiet pills pad like regular pills',
  );
  assert.match(css, /\.composer-bar\s*\{[^}]*gap:\s*10px/, 'the ±/send cluster clears the selector group');
  const narrow = mediaBlocks('max-width: 400px').join('\n');
  assert.match(narrow, /\.composer-pills\s*\{[^}]*row-gap:\s*6px/, 'wrapped rows also breathe');
  assert.match(
    narrow,
    /\.ctrl-pill\.ctrl-pill--quiet\s*\{[^}]*padding-inline:\s*5px/,
    '≤400px quiet pills keep a minimum pad',
  );
});

test('when space is tight, known agents collapse to their icon (#145)', () => {
  const tight = mediaBlocks('max-width: 520px').join('\n');
  assert.match(tight, /\.ctrl-pill--has-icon\s+\.ctrl-pill-label[^{]*\{[^}]*display:\s*none/);
});

test('quiet pill chevrons only show on hover, keyboard focus, or while open (#145)', () => {
  assert.match(css, /\.ctrl-pill--quiet\s+\.chevron\s*\{[^}]*display:\s*none/, 'hidden by default');
  for (const state of [':hover', ':focus-visible', "\\[aria-expanded='true'\\]"]) {
    const re = new RegExp(`\\.ctrl-pill--quiet${state}\\s+\\.chevron[^{]*\\{[^}]*display:\\s*inline`);
    assert.match(css, re, `visible on ${state}`);
  }
});

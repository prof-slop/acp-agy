import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mountTranscriptExportHarness } from './helpers/transcript-harness.mjs';

async function loadToolFormat() {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/toolFormat.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
  return mod;
}

test('toolGroupSummary names the running tool while a group is executing (#78)', async () => {
  const { toolGroupSummary } = await loadToolFormat();

  const editing = toolGroupSummary([
    { id: 't1', title: 'Read src/ui/App.tsx', status: 'completed', toolKind: 'read', files: ['src/ui/App.tsx'] },
    { id: 't2', title: 'Read src/ui/styles.css', status: 'completed', toolKind: 'read', files: ['src/ui/styles.css'] },
    { id: 't3', title: 'Edit src/ui/App.tsx', status: 'in_progress', toolKind: 'edit', files: ['src/ui/App.tsx'] },
    { id: 't4', title: 'Read src/ui/main.tsx', status: 'completed', toolKind: 'read', files: ['src/ui/main.tsx'] },
  ]);
  assert.equal(editing, '4 tools · Edit App.tsx', 'running edit tool must be named in the summary');

  const shelling = toolGroupSummary([
    { id: 't1', title: 'Read a.ts', status: 'completed', toolKind: 'read' },
    { id: 't2', title: 'Read b.ts', status: 'completed', toolKind: 'read' },
    { id: 't3', title: 'Bash npm test', status: 'running', toolKind: 'execute' },
  ]);
  assert.equal(shelling, '3 tools · Running: npm test', 'running shell command must be named in the summary');

  // `pending` counts as running too.
  const pending = toolGroupSummary([
    { id: 't1', title: 'Read a.ts', status: 'completed', toolKind: 'read' },
    { id: 't2', title: 'Write b.ts', status: 'pending', toolKind: 'edit', files: ['b.ts'] },
  ]);
  assert.equal(pending, '2 tools · Edit b.ts', 'pending tools must be reported as running');

  // A finished group falls back to the preview instead of naming a running tool.
  const done = toolGroupSummary([
    { id: 't1', title: 'Read src/ui/App.tsx', status: 'completed', toolKind: 'read', files: ['src/ui/App.tsx'] },
    { id: 't2', title: 'Edit src/ui/App.tsx', status: 'completed', toolKind: 'edit', files: ['src/ui/App.tsx'] },
  ]);
  assert.equal(done, '2 tools · App.tsx (×2)', 'idle groups preview the touched files');
});

test('toolGroupSummary previews touched files and tool labels when idle (#78)', async () => {
  const { toolGroupSummary } = await loadToolFormat();

  const files = toolGroupSummary([
    { id: 't1', title: 'Read src/ui/App.tsx', status: 'completed', toolKind: 'read', files: ['src/ui/App.tsx'] },
    { id: 't2', title: 'Edit src/ui/styles.css', status: 'completed', toolKind: 'edit', files: ['src/ui/styles.css'] },
    { id: 't3', title: 'Read src/ui/main.tsx', status: 'completed', toolKind: 'read', files: ['src/ui/main.tsx'] },
    { id: 't4', title: 'Read src/ui/App.tsx', status: 'completed', toolKind: 'read', files: ['src/ui/App.tsx'] },
  ]);
  assert.equal(files, '4 tools · App.tsx (×2), styles.css +1', 'idle preview shows two files and counts the rest');

  // Tools without a file target fall back to their label.
  const labels = toolGroupSummary([
    { id: 't1', title: 'Glob', status: 'completed', toolKind: 'search' },
    { id: 't2', title: 'WebFetch', status: 'completed', toolKind: 'fetch' },
  ]);
  assert.equal(labels, '2 tools · Glob, WebFetch', 'idle preview falls back to tool labels');

  // Single and empty groups stay readable.
  assert.equal(toolGroupSummary([{ id: 't1', title: 'Read a.ts', status: 'completed', toolKind: 'read', files: ['a.ts'] }]), '1 tool · a.ts');
  assert.equal(toolGroupSummary([]), '0 tools');
});

test('toolGroupSummary truncates long previews so the group stays on one line (#78)', async () => {
  const { toolGroupSummary } = await loadToolFormat();

  const long = toolGroupSummary([
    { id: 't1', title: 'Read src/ui/components/a-rather-long-component-name.tsx', status: 'completed', toolKind: 'read', files: ['src/ui/components/a-rather-long-component-name.tsx'] },
    { id: 't2', title: 'Read src/ui/components/another-long-component-name.tsx', status: 'completed', toolKind: 'read', files: ['src/ui/components/another-long-component-name.tsx'] },
    { id: 't3', title: 'Read src/ui/components/third-long-component-name.tsx', status: 'completed', toolKind: 'read', files: ['src/ui/components/third-long-component-name.tsx'] },
  ]);
  assert.ok(long.startsWith('3 tools · '), 'summary keeps the tool count prefix');
  assert.ok(long.length <= 80, `summary must stay compact, got ${long.length} chars: ${long}`);
  assert.ok(long.includes('…'), 'long chips must be ellipsized');
  assert.ok(long.includes('+1'), 'the remaining tool must be counted');

  // A single very long name must not blow up the summary either.
  const single = toolGroupSummary([
    { id: 't1', title: 'Read a-very-very-long-single-file-name-here.ts', status: 'completed', toolKind: 'read', files: ['a-very-very-long-single-file-name-here.ts'] },
  ]);
  assert.ok(single.length <= 80, `summary must stay compact, got ${single.length} chars: ${single}`);
  assert.ok(single.includes('…'), 'long single chip must be ellipsized');
});

test('ToolGroupBlock auto-expands while running and stays open once the tools settle (#78)', async () => {
  const harness = await mountTranscriptExportHarness('ToolGroupBlock');
  try {
    const running = [
      { id: 't1', kind: 'tool', title: 'Edit src/ui/App.tsx', status: 'in_progress', toolKind: 'edit', files: ['src/ui/App.tsx'] },
      { id: 't2', kind: 'tool', title: 'Read src/ui/main.tsx', status: 'completed', toolKind: 'read', files: ['src/ui/main.tsx'] },
    ];
    let tree = harness.render({ items: running, canOpenFiles: false, onOpenFile: () => {} });
    let toggle = harness.findAll(tree, (n) => String(n.props?.className || '').includes('tool-group-toggle'))[0];
    assert.ok(toggle, 'group must render .tool-group-toggle');
    assert.equal(toggle.props['aria-expanded'], true, 'a running group auto-expands');
    assert.ok(harness.findAll(tree, (n) => n.props?.className === 'tool-group-list').length, 'running group mounts its tool rows');

    // The running tool is named in the collapsed summary (#78).
    const label = harness.findAll(tree, (n) => n.props?.className === 'tool-group-label')[0];
    assert.ok(label, 'group must render .tool-group-label');
    assert.equal(harness.textOf(label), '2 tools · Edit App.tsx');

    // Once the running tool settles the summary previews completed tools.
    const settled = [
      { id: 't1', kind: 'tool', title: 'Edit src/ui/App.tsx', status: 'completed', toolKind: 'edit', files: ['src/ui/App.tsx'] },
      { id: 't2', kind: 'tool', title: 'Read src/ui/main.tsx', status: 'completed', toolKind: 'read', files: ['src/ui/main.tsx'] },
    ];
    tree = harness.render({ items: settled, canOpenFiles: false, onOpenFile: () => {} });
    toggle = harness.findAll(tree, (n) => String(n.props?.className || '').includes('tool-group-toggle'))[0];
    assert.equal(toggle.props['aria-expanded'], true, 'completion preserves the open rows');
    assert.equal(harness.findAll(tree, (n) => n.props?.className === 'tool-group-list').length, 1, 'expanded rows stay visible');
    const collapsedLabel = harness.findAll(tree, (n) => n.props?.className === 'tool-group-label')[0];
    assert.equal(harness.textOf(collapsedLabel), '2 tools · App.tsx, main.tsx', 'collapsed group previews the touched files');
  } finally {
    harness.cleanup();
  }
});

test('ToolGroupBlock keeps failed groups open and lets manual clicks win over auto-expand (#78)', async () => {
  // A failure keeps the group open once the running tool settles.
  const failHarness = await mountTranscriptExportHarness('ToolGroupBlock');
  try {
    const running = [
      { id: 't1', kind: 'tool', title: 'Run npm test', status: 'in_progress', toolKind: 'execute' },
      { id: 't2', kind: 'tool', title: 'Read a.ts', status: 'completed', toolKind: 'read', files: ['a.ts'] },
    ];
    let tree = failHarness.render({ items: running, canOpenFiles: false, onOpenFile: () => {} });
    let toggle = failHarness.findAll(tree, (n) => String(n.props?.className || '').includes('tool-group-toggle'))[0];
    assert.equal(toggle.props['aria-expanded'], true, 'running group auto-expands');

    const failed = [
      { id: 't1', kind: 'tool', title: 'Run npm test', status: 'failed', toolKind: 'execute' },
      { id: 't2', kind: 'tool', title: 'Read a.ts', status: 'completed', toolKind: 'read', files: ['a.ts'] },
    ];
    tree = failHarness.render({ items: failed, canOpenFiles: false, onOpenFile: () => {} });
    toggle = failHarness.findAll(tree, (n) => String(n.props?.className || '').includes('tool-group-toggle'))[0];
    assert.equal(toggle.props['aria-expanded'], true, 'a failed group stays open after the running tool stops');
  } finally {
    failHarness.cleanup();
  }

  // A manual collapse wins over the auto-expand while the tool is still running.
  const manualHarness = await mountTranscriptExportHarness('ToolGroupBlock');
  try {
    const running = [
      { id: 't1', kind: 'tool', title: 'Edit src/ui/App.tsx', status: 'in_progress', toolKind: 'edit', files: ['src/ui/App.tsx'] },
      { id: 't2', kind: 'tool', title: 'Read src/ui/main.tsx', status: 'completed', toolKind: 'read', files: ['src/ui/main.tsx'] },
    ];
    let tree = manualHarness.render({ items: running, canOpenFiles: false, onOpenFile: () => {} });
    let toggle = manualHarness.findAll(tree, (n) => String(n.props?.className || '').includes('tool-group-toggle'))[0];
    assert.equal(toggle.props['aria-expanded'], true, 'running group auto-expands');

    toggle.props.onClick();
    tree = manualHarness.render({ items: [...running], canOpenFiles: false, onOpenFile: () => {} });
    toggle = manualHarness.findAll(tree, (n) => String(n.props?.className || '').includes('tool-group-toggle'))[0];
    assert.equal(toggle.props['aria-expanded'], false, 'a manual collapse overrides the auto-expand');

    // Still collapsed while the tool keeps running.
    tree = manualHarness.render({ items: [...running], canOpenFiles: false, onOpenFile: () => {} });
    toggle = manualHarness.findAll(tree, (n) => String(n.props?.className || '').includes('tool-group-toggle'))[0];
    assert.equal(toggle.props['aria-expanded'], false, 'a manual collapse survives further updates');
  } finally {
    manualHarness.cleanup();
  }

  // A manual expand survives the auto-collapse once the tools settle.
  const manualOpenHarness = await mountTranscriptExportHarness('ToolGroupBlock');
  try {
    const settled = [
      { id: 't1', kind: 'tool', title: 'Edit src/ui/App.tsx', status: 'completed', toolKind: 'edit', files: ['src/ui/App.tsx'] },
      { id: 't2', kind: 'tool', title: 'Read src/ui/main.tsx', status: 'completed', toolKind: 'read', files: ['src/ui/main.tsx'] },
    ];
    let tree = manualOpenHarness.render({ items: settled, canOpenFiles: false, onOpenFile: () => {} });
    let toggle = manualOpenHarness.findAll(tree, (n) => String(n.props?.className || '').includes('tool-group-toggle'))[0];
    assert.equal(toggle.props['aria-expanded'], false, 'an idle group starts collapsed');

    toggle.props.onClick();
    tree = manualOpenHarness.render({ items: [...settled], canOpenFiles: false, onOpenFile: () => {} });
    toggle = manualOpenHarness.findAll(tree, (n) => String(n.props?.className || '').includes('tool-group-toggle'))[0];
    assert.equal(toggle.props['aria-expanded'], true, 'a manual expand is kept');
  } finally {
    manualOpenHarness.cleanup();
  }
});

test('styles.css truncates long tool group labels with an ellipsis (#78)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const rule = css.match(/\.tool-group-label \{[^}]*\}/)?.[0] || '';
  assert.ok(rule, '.tool-group-label rule must exist');
  assert.match(rule, /overflow:\s*hidden\s*;/);
  assert.match(rule, /text-overflow:\s*ellipsis\s*;/);
  assert.match(rule, /white-space:\s*nowrap\s*;/);
  assert.match(rule, /min-width:\s*0\s*;/);
});

test('toolGroupSummary reports failures so a failed group is not just a red mark (#93)', async () => {
  const { toolGroupSummary } = await loadToolFormat();

  const oneFailed = toolGroupSummary([
    { id: 't1', title: 'Read src/server/acp-hub.mjs', status: 'completed', toolKind: 'read', files: ['src/server/acp-hub.mjs'] },
    { id: 't2', title: 'Edit src/ui/App.tsx', status: 'failed', toolKind: 'edit', files: ['src/ui/App.tsx'] },
    { id: 't3', title: 'Read test/acp-hub.test.mjs', status: 'completed', toolKind: 'read', files: ['test/acp-hub.test.mjs'] },
  ]);
  assert.equal(oneFailed, '3 tools · 1 failed: Edit App.tsx · 1 file edited', 'a single failure is named, with the edited count folded in (#174)');

  const manyFailed = toolGroupSummary([
    { id: 't1', title: 'Edit a.ts', status: 'failed', toolKind: 'edit', files: ['a.ts'] },
    { id: 't2', title: 'Edit b.ts', status: 'failed', toolKind: 'edit', files: ['b.ts'] },
    { id: 't3', title: 'Read c.ts', status: 'completed', toolKind: 'read', files: ['c.ts'] },
  ]);
  assert.equal(manyFailed, '3 tools · 2 failed: Edit a.ts · 2 files edited', 'several failures show the count and the first failure');

  // A running tool still wins while the group is executing (#78).
  const running = toolGroupSummary([
    { id: 't1', title: 'Edit a.ts', status: 'failed', toolKind: 'edit', files: ['a.ts'] },
    { id: 't2', title: 'Read c.ts', status: 'in_progress', toolKind: 'read', files: ['c.ts'] },
  ]);
  assert.equal(running, '2 tools · Read c.ts');
});

test('pending reads share one row until the provider identifies a file (#131)', async () => {
  const h = await mountTranscriptExportHarness('ToolGroupBlock');
  try {
    const items = ['a', 'b', 'c'].map((id) => ({ id, kind: 'tool', title: 'read', status: 'pending' }));
    const props = { items, canOpenFiles: false, onOpenFile() {} };
    let tree = h.render(props);
    const toggle = h.findAll(tree, (n) => n.props?.className === 'tool-group-toggle')[0];
    assert.equal(toggle.props['aria-expanded'], false);
    assert.match(h.textOf(toggle), /3 pending reads/);
    toggle.props.onClick();
    tree = h.render({ ...props, items: [items[0], { ...items[1], files: ['src/example.ts'] }, items[2]] });
    assert.match(h.textOf(tree), /2 pending reads/);
    const label = h.findAll(tree, (n) => n.props?.className === 'tool-group-label')[0];
    assert.match(label.props.title, /src\/example.ts/);
    assert.match(h.textOf(label), /example.ts/);
  } finally {
    h.cleanup();
  }
});

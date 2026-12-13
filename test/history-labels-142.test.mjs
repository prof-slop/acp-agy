import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// #142: the History popover reused the 18-char tab label ("long output [long…") even
// though it has room for more, and showed raw agent ids ("mock") for agents outside
// the built-in Claude/Codex/OpenCode map.
async function loadToolFormat() {
  const { build } = await import('esbuild');
  const out = await build({ entryPoints: [path.resolve('src/ui/toolFormat.ts')], bundle: true, format: 'esm', platform: 'node', write: false });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

test('sessionMetaLabel uses registered agent display names (#142)', async () => {
  const { sessionMetaLabel } = await loadToolFormat();
  const names = { mock: 'Mock ACP', claude: 'Claude Code' };
  assert.equal(sessionMetaLabel({ agentId: 'mock', modelId: null }, names), 'Mock ACP');
  assert.equal(sessionMetaLabel({ agentId: 'mock', modelId: null }), 'mock', 'falls back to the id without names');
  // Built-in compact names still win so existing rows stay short.
  assert.equal(sessionMetaLabel({ agentId: 'claude', modelId: null }, names), 'Claude');
});

test('History rows show the full title and agent names (#142)', () => {
  const src = readFileSync(path.resolve('src/ui/components/TopBar.tsx'), 'utf8');
  // #186: rows render through renderHistoryRow(s, label); saved/agent callers
  // pass the full title expression, open tabs pass openTabTitle (same source).
  assert.match(src, /<span className="popover-item-title">\{label\}<\/span>/);
  assert.match(src, /renderHistoryRow\(s, meaningfulTabTitle\(s\) \|\| formatTabLabel\(s, sessions\)\)/);
  assert.match(src, /sessionMetaLabel\(s, agentNames\)/);
  const app = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  assert.match(app, /agentNames=\{agentNames\}/);
});

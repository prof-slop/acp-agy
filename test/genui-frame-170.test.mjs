import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createGenuiServer } from '../src/server/genui-mcp.mjs';
import { buildWidgetViewerHtml } from '../src/server/widget-store.mjs';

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

const { toolDisplayTitle, toolCallLabel, toolGroupSummary, runStatus } = await bundleCjs(
  "export { toolDisplayTitle, toolCallLabel, toolGroupSummary, runStatus } from './toolFormat'",
);

// What OpenCode reported for Ember's two wrapped calls.
const lookup = {
  kind: 'tool', title: 'execute', toolKind: 'other', status: 'completed',
  output: '{"items":[{"path":"tools[\\"acp-genui\\"].render_widget","description":"Render a fluid..."}]}',
};
const render = {
  kind: 'tool', title: 'execute', toolKind: 'other', status: 'completed',
  output: '{"id":"widget_e29df62a1ec25ed19c","mode":"inline","title":"Vector projection","libraries":[],"height":392}',
};

test('#170 render_widget tells agents the host draws the card', async (t) => {
  const server = createGenuiServer();
  const client = new Client({ name: 'genui-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  const inline = tools.find((tool) => tool.name === 'render_widget');
  assert.match(inline.description, /host already draws the card/);
  assert.match(inline.description, /do not add an outer border\/background\/shadow\/max-width wrapper/);
});

test('#170 viewer strips a lone wrapper frame before measuring height', () => {
  const page = buildWidgetViewerHtml({ id: 'widget_x', title: 'x', html: '<div>x</div>' });
  assert.match(page, /function neutralizeOuterFrame\(\)/);
  assert.match(page, /neutralizeOuterFrame\(\);\s*establishViewportFallback\(\);/);
  assert.match(page, /\^\(DIV\|SECTION\|MAIN\|ARTICLE\)\$/, 'a lone bordered canvas or table keeps its frame');
  for (const prop of ['border', 'box-shadow', 'border-radius', 'max-width']) {
    assert.match(page, new RegExp(`setProperty\\('${prop}'`));
  }
  assert.match(page, /background:var\(--card\)/, 'card-colored wrappers become transparent');
  assert.match(page, /ownBg === pageBg \|\| ownBg === cardBg/);
});

test('#170 wrapped execute calls are named for what they did', () => {
  assert.equal(toolDisplayTitle(render), 'Render widget · Vector projection');
  assert.equal(toolCallLabel(render), 'Render widget · Vector projection');
  assert.equal(toolDisplayTitle(lookup), 'Look up tools');
  assert.equal(toolDisplayTitle({ ...render, output: 'not json' }), 'execute');
  assert.equal(toolDisplayTitle({ ...render, title: 'Read' }), 'Read');
});

test('#170 a settled group never shows a running verb', () => {
  const summary = toolGroupSummary([lookup, render]);
  assert.doesNotMatch(summary, /Running/);
  assert.match(summary, /^2 tools · /);
  const settledCommands = toolGroupSummary([
    { title: 'execute', toolKind: 'execute', status: 'completed' },
    { title: 'execute', toolKind: 'execute', status: 'completed' },
  ]);
  assert.doesNotMatch(settledCommands, /Running/);
});

test('#170 run strip says Working until reply text streams', () => {
  const user = { kind: 'user', text: 'go' };
  assert.equal(runStatus([user], true).step, 'Working');
  assert.equal(runStatus([user, { ...render }], true).step, 'Working');
  assert.equal(runStatus([user, { kind: 'thought', text: 'hm', streaming: true }], true).step, 'Thinking');
  assert.equal(runStatus([user, { kind: 'assistant', text: 'Here' }], true).step, 'Writing reply');
});

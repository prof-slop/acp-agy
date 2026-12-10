import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createGenuiServer, GENUI_INSTRUCTIONS, WIDGET_GUIDE_TOPICS } from '../src/server/genui-mcp.mjs';

async function connect(t) {
  const server = createGenuiServer();
  const client = new Client({ name: 'genui-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

test('#173 core instructions steer agents to presets, the bridge and the guide', () => {
  for (const rule of [
    /never hand-draw math or charts in raw SVG/i,
    /JSXGraph for 2D math/,
    /Plotly for 3D/,
    /two columns/i,
    /updateModelContext\(text\) after every state change/,
    /askAgent/,
    /openExternalLink/,
    /openFileInSidePane/,
    /widget_guide/,
  ]) assert.match(GENUI_INSTRUCTIONS, rule);
  // Always sent to widget sessions, so it has to stay small.
  assert.ok(GENUI_INSTRUCTIONS.length < 3500, `core is ${GENUI_INSTRUCTIONS.length} chars`);
});

test('#173 widget_guide is listed with a topic enum', async (t) => {
  const client = await connect(t);
  const { tools } = await client.listTools();
  const guide = tools.find((tool) => tool.name === 'widget_guide');
  assert.ok(guide, 'widget_guide is advertised');
  assert.deepEqual(guide.inputSchema.properties.topic.enum, WIDGET_GUIDE_TOPICS);
  for (const topic of ['jsxgraph', 'plotly', 'three', 'chartjs', 'mermaid', 'd3', 'katex', 'layout', 'bridge']) {
    assert.ok(WIDGET_GUIDE_TOPICS.includes(topic), topic);
  }
});

test('#173 widget_guide returns CSP-safe recipes without touching the widget host', async (t) => {
  const prev = process.env.ACP_AGY_WIDGET_ENDPOINT;
  delete process.env.ACP_AGY_WIDGET_ENDPOINT;
  t.after(() => { if (prev !== undefined) process.env.ACP_AGY_WIDGET_ENDPOINT = prev; });
  const client = await connect(t);

  const jsx = await client.callTool({ name: 'widget_guide', arguments: { topic: 'jsxgraph' } });
  assert.ok(!jsx.isError);
  const text = jsx.content[0].text;
  assert.match(text, /JXG\.JSXGraph\.initBoard/);
  assert.match(text, /'curve'/);
  assert.match(text, /never.*functiongraph/i);
  assert.match(text, /suspendUpdate/);

  const plotly = (await client.callTool({ name: 'widget_guide', arguments: { topic: 'plotly' } })).content[0].text;
  assert.match(plotly, /Plotly\.react/);
  const three = (await client.callTool({ name: 'widget_guide', arguments: { topic: 'three' } })).content[0].text;
  assert.match(three, /__GENUI_CLEANUP__/);
  assert.match(three, /dispose\(\)/);

  // Every recipe obeys the CSP it preaches.
  for (const topic of WIDGET_GUIDE_TOPICS) {
    const body = (await client.callTool({ name: 'widget_guide', arguments: { topic } })).content[0].text;
    assert.ok(body.length > 80, `${topic} has content`);
    assert.doesNotMatch(body, /\beval\(|new Function\(|fetch\(/, `${topic} recipe stays CSP-safe`);
  }

  const all = (await client.callTool({ name: 'widget_guide', arguments: {} })).content[0].text;
  assert.match(all, /Topics:/);

  const bad = await client.callTool({ name: 'widget_guide', arguments: { topic: 'nope' } });
  assert.ok(bad.isError);
  assert.match(bad.content[0].text, /Unknown topic/);
});

test('#173 wrapped widget_guide calls are labelled in the timeline', async () => {
  const { createRequire } = await import('node:module');
  const path = await import('node:path');
  const { build } = await import('esbuild');
  const out = await build({
    stdin: { contents: "export { toolDisplayTitle } from './toolFormat'", resolveDir: path.resolve('src/ui'), loader: 'tsx' },
    bundle: true, format: 'cjs', platform: 'node', write: false,
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  const { toolDisplayTitle } = mod.exports;
  const guide = { kind: 'tool', title: 'execute', toolKind: 'other', status: 'completed', output: JSON.stringify({ jsxgraph: 'JSXGraph recipe' }) };
  assert.equal(toolDisplayTitle(guide), 'Read widget guide · jsxgraph');
  // Topics the UI knows must match the server's.
  assert.deepEqual([...WIDGET_GUIDE_TOPICS].sort(), ['bridge', 'chartjs', 'd3', 'jsxgraph', 'katex', 'layout', 'mermaid', 'plotly', 'three']);
  assert.equal(toolDisplayTitle({ ...guide, output: '{"other":"x"}' }), 'execute');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createGenuiServer } from '../src/server/genui-mcp.mjs';

test('#161 MCP advertises inline widget guidance and tool descriptions', async (t) => {
  const server = createGenuiServer();
  const client = new Client({ name: 'genui-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const text = client.getInstructions();
  for (const guidance of [
    /meaningful height/i,
    /avoid nested scrollers/i,
    /height:100%/,
    /100vh/,
    /h-screen/,
    /render_widget last/i,
    /JessieCode strings/i,
    /\[x,y\] for points, and existing points for arrow endpoints/i,
    /raw \$\.\.\.\$/i,
    /throwOnError:true inside try\/catch/i,
    /requestAnimationFrame/i,
    /mutate existing charts\/points in place/i,
    /semantic theme variables/i,
    /savePath only when the user explicitly requests/i,
    /window\.askAgent/,
    /window\.updateModelContext/,
  ]) assert.match(text, guidance);

  const { tools } = await client.listTools();
  const inline = tools.find((tool) => tool.name === 'render_widget');
  const dashboard = tools.find((tool) => tool.name === 'open_dashboard');
  assert.match(inline.description, /final tool call, then explain the result in prose/);
  assert.match(inline.description, /height:100%, 100vh, or h-screen/);
  assert.match(inline.inputSchema.properties.height.description, /Initial height hint in px/);
  assert.match(inline.inputSchema.properties.savePath.description, /only when the user explicitly requests a standalone file or visual snapshot/);
  assert.match(dashboard.description, /tall or multi-tab widget/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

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

const { render } = await bundleCjs(`
  import { createElement } from 'react';
  import { renderToStaticMarkup } from 'react-dom/server';
  import { Transcript } from './components/Transcript';
  export const render = (props) => renderToStaticMarkup(createElement(Transcript, props));
`);

const baseProps = {
  activeAgentName: 'Mock Agent',
  workspaceName: 'repo',
  canSendToHost: true,
  canAttachToHost: true,
  canOpenFiles: false,
  models: [{ id: 'm1', name: 'Mock Sonnet' }],
  activeModelId: 'm1',
  onSendToGemini: () => {},
  onAttachToGemini: () => {},
  onCopyText: () => {},
  onOpenFile: () => {},
  onOpenLink: () => {},
};

function assistantBlocks(html) {
  return html.split('<div class="assistant-block">').slice(1);
}

test('#117 multi-step completed turn renders hover-actions only on final output', () => {
  const html = render({
    ...baseProps,
    isStreaming: false,
    items: [
      { id: 'u1', turnId: 't1', kind: 'user', text: 'do something' },
      { id: 'th1', turnId: 't1', kind: 'thought', text: 'thinking' },
      { id: 'a1', turnId: 't1', kind: 'assistant', text: 'ASST_ONE', streaming: false },
      { id: 'tl1', turnId: 't1', kind: 'tool', title: 'Read a.ts', status: 'completed' },
      { id: 'a2', turnId: 't1', kind: 'assistant', text: 'ASST_TWO', streaming: false },
      { id: 'tl2', turnId: 't1', kind: 'tool', title: 'Edit a.ts', status: 'completed' },
      { id: 'a3', turnId: 't1', kind: 'assistant', text: 'ASST_THREE', streaming: false },
    ],
  });

  const blocks = assistantBlocks(html);
  assert.equal(blocks.length, 3);
  assert.match(blocks[0], /ASST_ONE/);
  assert.doesNotMatch(blocks[0], /class="hover-actions"/);
  assert.match(blocks[1], /ASST_TWO/);
  assert.doesNotMatch(blocks[1], /class="hover-actions"/);
  assert.match(blocks[2], /ASST_THREE/);
  assert.match(blocks[2], /class="hover-actions"/);
  assert.match(blocks[2], /Send to Gemini/);
  assert.match(blocks[2], /\+ Attach/);
  assert.match(blocks[2], /Copy/);
});

test('#117 active streaming turn hides hover-actions on already-finished mid-turn assistant row', () => {
  const html = render({
    ...baseProps,
    isStreaming: true,
    items: [
      { id: 'u1', turnId: 't1', kind: 'user', text: 'run' },
      { id: 'a1', turnId: 't1', kind: 'assistant', text: 'ASST_MID', streaming: false },
      { id: 'tl1', turnId: 't1', kind: 'tool', title: 'Run test', status: 'in_progress' },
    ],
  });

  const blocks = assistantBlocks(html);
  assert.equal(blocks.length, 1);
  assert.match(blocks[0], /ASST_MID/);
  assert.doesNotMatch(blocks[0], /class="hover-actions"/);
});

test('#117 multi-turn session keeps hover-actions on completed Turn 1 while Turn 2 streams, then only on each turn final output', () => {
  const whileStreamingHtml = render({
    ...baseProps,
    isStreaming: true,
    items: [
      { id: 'u1', turnId: 't1', kind: 'user', text: 'first' },
      { id: 'a1', turnId: 't1', kind: 'assistant', text: 'T1_MID', streaming: false },
      { id: 'tl1', turnId: 't1', kind: 'tool', title: 'Read f1', status: 'completed' },
      { id: 'a2', turnId: 't1', kind: 'assistant', text: 'T1_FINAL', streaming: false },
      { id: 'u2', turnId: 't2', kind: 'user', text: 'second' },
      { id: 'a3', turnId: 't2', kind: 'assistant', text: 'T2_MID', streaming: false },
      { id: 'tl2', turnId: 't2', kind: 'tool', title: 'Read f2', status: 'in_progress' },
    ],
  });

  const streamingBlocks = assistantBlocks(whileStreamingHtml);
  assert.equal(streamingBlocks.length, 3);
  assert.doesNotMatch(streamingBlocks[0], /class="hover-actions"/, 'T1_MID has no hover-actions');
  assert.match(streamingBlocks[1], /class="hover-actions"/, 'T1_FINAL keeps hover-actions while T2 streams');
  assert.doesNotMatch(streamingBlocks[2], /class="hover-actions"/, 'T2_MID has no hover-actions while T2 streams');

  const completedHtml = render({
    ...baseProps,
    isStreaming: false,
    items: [
      { id: 'u1', turnId: 't1', kind: 'user', text: 'first' },
      { id: 'a1', turnId: 't1', kind: 'assistant', text: 'T1_MID', streaming: false },
      { id: 'tl1', turnId: 't1', kind: 'tool', title: 'Read f1', status: 'completed' },
      { id: 'a2', turnId: 't1', kind: 'assistant', text: 'T1_FINAL', streaming: false },
      { id: 'u2', turnId: 't2', kind: 'user', text: 'second' },
      { id: 'a3', turnId: 't2', kind: 'assistant', text: 'T2_MID', streaming: false },
      { id: 'tl2', turnId: 't2', kind: 'tool', title: 'Read f2', status: 'completed' },
      { id: 'a4', turnId: 't2', kind: 'assistant', text: 'T2_FINAL', streaming: false },
    ],
  });

  const completedBlocks = assistantBlocks(completedHtml);
  assert.equal(completedBlocks.length, 4);
  assert.doesNotMatch(completedBlocks[0], /class="hover-actions"/);
  assert.match(completedBlocks[1], /class="hover-actions"/);
  assert.doesNotMatch(completedBlocks[2], /class="hover-actions"/);
  assert.match(completedBlocks[3], /class="hover-actions"/);
});

test('#117 interrupted or tool-ending completed turn hides hover-actions on pre-tool commentary', () => {
  const toolEndHtml = render({
    ...baseProps,
    isStreaming: false,
    items: [
      { id: 'u1', turnId: 't1', kind: 'user', text: 'check' },
      { id: 'a1', turnId: 't1', kind: 'assistant', text: 'PRE_TOOL', streaming: false },
      { id: 'tl1', turnId: 't1', kind: 'tool', title: 'Read x', status: 'cancelled' },
    ],
  });
  const toolEndBlocks = assistantBlocks(toolEndHtml);
  assert.equal(toolEndBlocks.length, 1);
  assert.doesNotMatch(toolEndBlocks[0], /class="hover-actions"/);

  const thoughtEndHtml = render({
    ...baseProps,
    isStreaming: false,
    items: [
      { id: 'u1', turnId: 't1', kind: 'user', text: 'check' },
      { id: 'a1', turnId: 't1', kind: 'assistant', text: 'PRE_THOUGHT', streaming: false },
      { id: 'th1', turnId: 't1', kind: 'thought', text: 'cancelled thought' },
    ],
  });
  const thoughtEndBlocks = assistantBlocks(thoughtEndHtml);
  assert.equal(thoughtEndBlocks.length, 1);
  assert.doesNotMatch(thoughtEndBlocks[0], /class="hover-actions"/);
});

test('#117 legacy turnId-less items delimited by user rows show hover-actions only on turn final output', () => {
  const html = render({
    ...baseProps,
    isStreaming: false,
    items: [
      { id: 'u1', kind: 'user', text: 'turn 1' },
      { id: 'a1', kind: 'assistant', text: 'LEGACY_T1_MID', streaming: false },
      { id: 'tl1', kind: 'tool', title: 'Read f', status: 'completed' },
      { id: 'a2', kind: 'assistant', text: 'LEGACY_T1_FINAL', streaming: false },
      { id: 'u2', kind: 'user', text: 'turn 2' },
      { id: 'a3', kind: 'assistant', text: 'LEGACY_T2_MID', streaming: false },
      { id: 'tl2', kind: 'tool', title: 'Edit f', status: 'completed' },
      { id: 'a4', kind: 'assistant', text: 'LEGACY_T2_FINAL', streaming: false },
    ],
  });

  const blocks = assistantBlocks(html);
  assert.equal(blocks.length, 4);
  assert.doesNotMatch(blocks[0], /class="hover-actions"/);
  assert.match(blocks[1], /class="hover-actions"/);
  assert.doesNotMatch(blocks[2], /class="hover-actions"/);
  assert.match(blocks[3], /class="hover-actions"/);
});

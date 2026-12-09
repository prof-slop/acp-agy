import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// #137: an agent crash showed the raw protocol text "ACP connection closed".
// The pane now says the agent stopped, in plain words, and keeps the raw text
// as a tooltip for debugging. Other errors are shown unchanged.
async function loadAgentErrors() {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/agentErrors.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

test('agent disconnects read as the agent stopping (#137)', async () => {
  const { friendlyTurnError } = await loadAgentErrors();
  for (const raw of ['ACP connection closed', 'ACP connection closed.', 'write EPIPE', 'Agent process exited (code 1)']) {
    const out = friendlyTurnError(raw, 'Mock ACP');
    assert.equal(out.text, 'Mock ACP stopped unexpectedly. Retry, or restart the agent if it keeps happening.', raw);
    assert.equal(out.detail, raw, 'raw text stays available for debugging');
  }
});

test('other turn errors are shown unchanged (#137)', async () => {
  const { friendlyTurnError } = await loadAgentErrors();
  const raw = 'Error: command exited with code 1 (Edit src/ui/App.tsx)';
  assert.deepEqual(friendlyTurnError(raw, 'Mock ACP'), { text: raw, detail: null });
  assert.equal(friendlyTurnError('ACP connection closed', '').text.startsWith('The agent stopped unexpectedly.'), true);
});

test('ErrorRow renders the friendly text with the raw error as its tooltip (#137)', () => {
  const src = readFileSync(path.resolve('src/ui/components/Transcript.tsx'), 'utf8');
  assert.match(src, /friendlyTurnError\(item\.text \|\| '', agentName\)/);
  assert.match(src, /title=\{friendly\.detail \|\| undefined\}/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

async function loadToolFormat() {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/toolFormat.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

const read = (p) => readFileSync(path.resolve(p), 'utf8');
const css = read('src/ui/styles.css');
const topBarSrc = read('src/ui/components/TopBar.tsx');
const composerSrc = read('src/ui/components/Composer.tsx');
const runsInboxSrc = read('src/ui/components/RunsInbox.tsx');
const appSrc = read('src/ui/App.tsx');
const menuHookSrc = read('src/ui/hooks/useMenuKeyboard.ts');
const transcriptSrc = read('src/ui/components/Transcript.tsx');

test('runStatus says waiting for approval while a permission is pending (#174)', async () => {
  const { runStatus } = await loadToolFormat();
  const items = [{ kind: 'user', text: 'Run it' }];
  assert.equal(runStatus(items, true, true).step, 'Waiting for your approval');
  assert.equal(runStatus(items, true).step, 'Working', 'default behavior is unchanged');
  assert.equal(runStatus(items, false, true), null, 'no strip once the turn ends');
  assert.match(appSrc, /const awaitingApproval =[\s\S]*?pendingPermissions\.some\(/,
    'App derives the pending-permission state');
  assert.match(appSrc, /pendingElicitations\.some\(/,
    'pending agent questions (#156) also count as waiting on the user');
  assert.match(appSrc, /runStatus\(transcript, isStreaming, awaitingApproval\)/,
    'App feeds it into runStatus');
});

test('tab strip fades sliced pills at overflowing edges (#174)', () => {
  assert.match(topBarSrc, /has-overflow-left/, 'TopBar tags the left-overflow state');
  assert.match(topBarSrc, /has-overflow-right/, 'TopBar tags the right-overflow state');
  assert.match(css, /\.tab-strip\.has-overflow-left\s*\{[^}]*mask-image:\s*linear-gradient\(to right/);
  assert.match(css, /\.tab-strip\.has-overflow-right\s*\{[^}]*mask-image:\s*linear-gradient\(to left/);
  assert.match(css, /\.tab-strip\.has-overflow-left\.has-overflow-right\s*\{[^}]*calc\(100% - 18px\)/);
});

test('transcript bottom padding clears the jump pill footprint (#174)', () => {
  assert.match(css, /\.transcript\s*\{[^}]*padding:\s*14px 14px 44px/,
    'last row sits below the ~36px pill zone even without a footer under it');
});

test('live thought viewport fade is gentler (#174)', () => {
  assert.match(css, /\.thought-scroll\.live\s*\{[^}]*mask-image:\s*linear-gradient\(to bottom, transparent 0%, black 10%/);
});

test('quiet composer pills look like buttons at rest (#174)', () => {
  assert.match(css, /\.ctrl-pill\.ctrl-pill--quiet\s*\{[^}]*background:\s*color-mix\(in srgb, var\(--bg-3\) 45%, transparent\)/);
  assert.match(css, /\.ctrl-pill\.ctrl-pill--quiet\s*\{[^}]*border-color:\s*var\(--border-2\)/);
  assert.match(css, /@media \(max-width: 400px\)[\s\S]*?\.composer-agent-model\s*\{\s*display:\s*flex;\s*flex-basis:\s*100%;/,
    'Agent+Model take row one at <=400px so Effort+Mode share row two');
});

test('workspace menu drops the duplicated path display (#174)', () => {
  assert.doesNotMatch(topBarSrc, /ws-path-full/, 'full path no longer printed above the pin input');
  assert.match(topBarSrc, /className="ws-input"/, 'the pin input still shows the path');
  assert.match(menuHookSrc, /kind === 'dialog' \? firstInput/,
    'form dialogs start focus in their input, not the first toggle row');
});

test('empty Runs section collapses in History (#174)', () => {
  assert.match(runsInboxSrc, /if \(!needle && visibleRuns\.length === 0 && visibleRunSets\.length === 0\) return null;/);
});

test('run strip is an inset chip aligned with the composer (#174)', () => {
  assert.match(css, /\.run-strip\s*\{[^}]*width:\s*calc\(100% - 20px\)/,
    'inset matches .composer-wrap side padding, not edge to edge');
  assert.match(css, /\.run-strip\s*\{[^}]*border-radius:\s*999px/);
  assert.match(css, /\.run-strip\.is-waiting > \.dot\s*\{[^}]*background:\s*var\(--warning\)/,
    'waiting state gets an amber dot');
  assert.match(appSrc, /waiting=\{awaitingApproval\}/, 'App passes the waiting state into RunStrip');
});

test('the detached turn footer is gone (#174)', () => {
  assert.doesNotMatch(transcriptSrc, /turn-footer/, 'no footer block renders under the reply');
  assert.doesNotMatch(css, /\.turn-footer\s*\{/, 'no orphan footer styling remains');
});

test('queue chip shows the first queued prompt (#174)', () => {
  assert.match(composerSrc, /queue-chip-preview/, 'Composer renders the first queued preview inline');
  assert.match(css, /\.queue-chip-preview\s*\{[^}]*text-overflow:\s*ellipsis/);
});

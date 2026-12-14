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

test('run strip is a crown docked onto the composer card (#174 redesign)', () => {
  const runStripCss = css.slice(css.indexOf('.run-strip {'));
  // Docked, not floating: Composer renders the strip inside .composer-wrap
  // directly above .composer-card, so `.composer-wrap > *` sizing aligns the
  // crown with the card (reading column / narrow pane) with no pill gap.
  // #199: the strip element is memoized so Composer can skip streamed batches.
  assert.match(appSrc, /showRunStrip = Boolean\(status && activeRun\)[\s\S]*?showRunStrip\s*\?\s*<RunStrip/);
  assert.match(appSrc, /runStrip=\{runStrip\}/,
    'App hands the strip to Composer instead of rendering it standalone above it');
  assert.match(composerSrc, /\{runStrip\}\s*<div className="composer-card">/,
    'Composer renders the crown immediately above the card');
  assert.match(css, /\.composer-wrap > \*\s*\{[^}]*max-width:\s*var\(--reading-max-width\)/,
    'crown and card share the reading-column width');
  assert.match(runStripCss, /\.run-strip\s*\{[^}]*width:\s*100%/);
  assert.match(runStripCss, /\.run-strip\s*\{[^}]*border-radius:\s*13px 13px 0 0/,
    'crown rounds the top like the card, square at the seam — no stretched pill');
  assert.doesNotMatch(runStripCss, /\.run-strip\s*\{[^}]*border-radius:\s*999px/);
  assert.match(runStripCss, /\.composer-wrap:has\(> \.run-strip\) > \.composer-card\s*\{[^}]*border-radius:\s*0 0 13px 13px/,
    'the card squares its top off while crowned so crown+card read as one unit');
  assert.match(appSrc, /waiting=\{awaitingApproval\}/, 'App passes the waiting state into RunStrip');
});

test('run strip crown: spinner/pause icon, tabular meta, jump hint, waiting tint', () => {
  const runStripCss = css.slice(css.indexOf('.run-strip {'));
  assert.match(appSrc, /className="run-strip-spinner"/, 'running state shows the arc spinner');
  assert.match(appSrc, /className="run-strip-pause"/, 'waiting state swaps to a pause icon (not color alone)');
  assert.match(runStripCss, /\.run-strip-spinner\s*\{[^}]*animation:\s*run-strip-spin/);
  assert.match(runStripCss, /@keyframes run-strip-spin/);
  assert.match(runStripCss, /\.run-strip-pause\s*\{[^}]*color:\s*var\(--warning\)/);
  assert.match(runStripCss, /\.run-strip::before\s*\{[^}]*animation:\s*run-strip-shimmer/,
    'running state has the top-seam shimmer hairline');
  assert.match(runStripCss, /@media \(prefers-reduced-motion: reduce\) \{[^}]*\.run-strip-spinner\s*\{[^}]*animation:\s*none/,
    'motion settles under prefers-reduced-motion');
  assert.match(runStripCss, /\.run-strip-step\s*\{[^}]*flex:\s*1 1 auto[^}]*min-width:\s*0[^}]*text-overflow:\s*ellipsis/,
    'the step label truncates to give the meta room');
  assert.match(runStripCss, /\.run-strip-meta\s*\{[^}]*font-family:\s*var\(--font-mono\)[^}]*font-variant-numeric:\s*tabular-nums/,
    'step count + elapsed are tabular mono');
  assert.match(appSrc, /steps > 0 &&/, 'step count is hidden until the first step lands');
  assert.match(appSrc, /totalSeconds < 60/, 'elapsed switches format at a minute');
  assert.match(appSrc, /\$\{minutes\}m \$\{String\(secs\)\.padStart\(2, '0'\)\}s/, 'elapsed reads Xm YYs at 60s+');
  assert.match(appSrc, /className="run-strip-jump"/, 'a jump-to-work chevron hints the click');
  assert.match(runStripCss, /\.run-strip:hover \.run-strip-jump[^{]*\{[^}]*color:\s*var\(--fg\)[^}]*opacity:\s*1/,
    'the chevron brightens on hover');
  assert.match(runStripCss, /\.run-strip\.is-waiting\s*\{[^}]*background:\s*var\(--warning-bg\)[^}]*border-color:\s*var\(--warning-border\)/,
    'waiting gets the warm amber surface + border');
  assert.match(runStripCss, /\.run-strip\.is-waiting \.run-strip-step\s*\{[^}]*color:\s*var\(--warning\)/,
    'waiting step text/icon carry the warning color');
  assert.match(appSrc, /\.work-step\.is-running/, 'click still scrolls to the running work step');
  assert.match(appSrc, /\.work-run/, 'falling back to the work run when nothing is marked running');
});

test('the detached turn footer is gone (#174)', () => {
  assert.doesNotMatch(transcriptSrc, /turn-footer/, 'no footer block renders under the reply');
  assert.doesNotMatch(css, /\.turn-footer\s*\{/, 'no orphan footer styling remains');
});

test('queue chip shows the first queued prompt (#174)', () => {
  assert.match(composerSrc, /queue-chip-preview/, 'Composer renders the first queued preview inline');
  assert.match(css, /\.queue-chip-preview\s*\{[^}]*text-overflow:\s*ellipsis/);
});

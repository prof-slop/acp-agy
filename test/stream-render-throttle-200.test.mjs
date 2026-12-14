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

/** Manual clock: timers only fire when the test advances time. */
function fakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    pending: () => timers.size,
    advance(ms) {
      now += ms;
      for (const [id, t] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at <= now && timers.has(id)) {
          timers.delete(id);
          t.fn();
        }
      }
    },
  };
}

const loadThrottle = () => bundleCjs("export { createTrailingThrottle, STREAM_RENDER_INTERVAL_MS } from './streamThrottle';");

test('#200: a burst of streaming deltas renders once up front and once at the end of the window', async () => {
  const { createTrailingThrottle } = await loadThrottle();
  const clock = fakeClock();
  let flushes = 0;
  const throttle = createTrailingThrottle(100, () => { flushes += 1; }, clock);

  // First delta after a quiet period renders immediately.
  throttle.request();
  assert.equal(flushes, 1);

  // Deltas arriving every 40ms (the server's coalescing window) inside the
  // throttle window collapse into a single trailing render.
  clock.advance(40);
  throttle.request();
  clock.advance(40);
  throttle.request();
  assert.equal(flushes, 1, 'no extra render inside the window');
  assert.equal(clock.pending(), 1, 'one trailing render is scheduled');

  clock.advance(20);
  assert.equal(flushes, 2, 'trailing render fires when the window ends');
  assert.equal(clock.pending(), 0);
});

test('#200: 25 deltas per second stay at or below 10 markdown renders per second', async () => {
  const { createTrailingThrottle, STREAM_RENDER_INTERVAL_MS } = await loadThrottle();
  assert.ok(STREAM_RENDER_INTERVAL_MS >= 50 && STREAM_RENDER_INTERVAL_MS <= 150);
  const clock = fakeClock();
  let flushes = 0;
  const throttle = createTrailingThrottle(STREAM_RENDER_INTERVAL_MS, () => { flushes += 1; }, clock);
  for (let i = 0; i < 25; i += 1) {
    throttle.request();
    clock.advance(40);
  }
  clock.advance(STREAM_RENDER_INTERVAL_MS);
  assert.ok(flushes <= Math.ceil(1000 / STREAM_RENDER_INTERVAL_MS) + 1, `rendered ${flushes} times`);
  assert.ok(flushes >= 5, 'still renders progressively while streaming');
});

test('#200: cancel drops a pending trailing render (stream ended or row unmounted)', async () => {
  const { createTrailingThrottle } = await loadThrottle();
  const clock = fakeClock();
  let flushes = 0;
  const throttle = createTrailingThrottle(100, () => { flushes += 1; }, clock);
  throttle.request();
  clock.advance(10);
  throttle.request();
  throttle.cancel();
  clock.advance(500);
  assert.equal(flushes, 1);
  assert.equal(clock.pending(), 0);
});

test('#200: a streaming reply still paints its full current text on first render', async () => {
  const { render } = await bundleCjs(
    `import { createElement } from 'react';
     import { renderToStaticMarkup } from 'react-dom/server';
     import { Transcript } from './components/Transcript';
     export const render = (items) => renderToStaticMarkup(createElement(Transcript, { items, activeAgentName: 'Mock Agent', isStreaming: true }));`,
  );
  const html = render([
    { id: 'u1', turnId: 't1', kind: 'user', text: 'hi' },
    { id: 'a1', turnId: 't1', kind: 'assistant', text: 'Hello **world** and more', streaming: true },
  ]);
  assert.match(html, /Hello <strong>world<\/strong> and more/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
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

const { render, formatTimeAgo } = await bundleCjs(`
  import { createElement } from 'react';
  import { renderToStaticMarkup } from 'react-dom/server';
  import { Transcript } from './components/Transcript';
  export { formatTimeAgo } from './toolFormat';
  export const render = (props) => renderToStaticMarkup(createElement(Transcript, props));
`);

const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');

const baseProps = {
  activeAgentName: 'Mock Agent',
  workspaceName: 'repo',
  canSendToHost: true,
  canAttachToHost: true,
  canOpenFiles: false,
  models: [],
  activeModelId: null,
  onSendToGemini: () => {},
  onAttachToGemini: () => {},
  onCopyText: () => {},
  onOpenFile: () => {},
  onOpenLink: () => {},
};

function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  return m ? m[1] : '';
}

test('formatTimeAgo reads naturally from seconds to weeks (#147)', () => {
  const now = Date.UTC(2026, 11, 9, 12, 0, 0);
  assert.equal(formatTimeAgo(now - 5_000, now), 'just now');
  assert.equal(formatTimeAgo(now + 5_000, now), 'just now', 'clock skew never shows a negative time');
  assert.equal(formatTimeAgo(now - 50_000, now), '1m ago');
  assert.equal(formatTimeAgo(now - 12 * 60_000, now), '12m ago');
  assert.equal(formatTimeAgo(now - 3 * 3_600_000, now), '3h ago');
  assert.equal(formatTimeAgo(now - 2 * 86_400_000, now), '2d ago');
  assert.doesNotMatch(formatTimeAgo(now - 30 * 86_400_000, now), /ago/, 'older prompts show a date');
});

test('your prompts get a time-since-sent and a Copy button (#147)', () => {
  const ts = Date.now() - 5 * 60_000;
  const html = render({
    ...baseProps,
    items: [{ id: 'u1', turnId: 't1', kind: 'user', text: 'Fix the composer', ts }],
  });
  const row = html.split('<div class="user-row">')[1];
  assert.match(row, /class="hover-actions hover-actions--user"/);
  assert.match(row, /<time class="action-time" datetime="[^"]+" title="[^"]+">5m ago<\/time>/i);
  assert.match(row, /class="action-chip"[^>]*>.*Copy<\/button>/);
});

test('a prompt without a timestamp still gets Copy, just no time (#147)', () => {
  const html = render({ ...baseProps, items: [{ id: 'u1', turnId: 't1', kind: 'user', text: 'Old prompt' }] });
  assert.doesNotMatch(html, /<time/);
  assert.match(html, />Copy<\/button>/);
});

test('prompt actions show on hover and reserve room so they never cover the next row (#147)', () => {
  assert.match(css, /\.user-row:hover \.hover-actions,\s*\n\.user-row:focus-within \.hover-actions\s*\{[^}]*opacity:\s*1/);
  assert.match(rule('.user-row:has(.hover-actions):has(+ *)'), /margin-bottom:\s*24px/);
  // thought rows have 14px of blank space above their text inside the 32px hit area.
  const mb = Number(rule('.user-row:has(.hover-actions):has(+ .thought-card)').match(/margin-bottom:\s*(\d+)px/)?.[1]);
  assert.ok(7 + mb + 14 >= 4 + 22 + 4, `thought text needs a gutter below the chips (mb=${mb})`);
});

test('hidden hover chips do not swallow clicks on the row below (#147)', () => {
  assert.match(rule('.hover-actions'), /pointer-events:\s*none/);
  assert.match(css, /\.assistant-block:focus-within \.hover-actions\s*\{[^}]*pointer-events:\s*auto/);
  assert.match(css, /\.user-row:focus-within \.hover-actions\s*\{[^}]*pointer-events:\s*auto/);
});

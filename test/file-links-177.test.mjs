import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

/** Bundle `src/ui/markdown.ts` the same way `test/markdown-latex.test.mjs` does. */
async function loadMarkdown() {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/markdown.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

test('#177 fileLinkTarget recognizes file links and strips line suffixes', async () => {
  const { fileLinkTarget } = await loadMarkdown();
  assert.equal(fileLinkTarget('src/ui/App.tsx'), 'src/ui/App.tsx');
  assert.equal(fileLinkTarget('src/ui/App.tsx:42'), 'src/ui/App.tsx');
  assert.equal(fileLinkTarget('src/ui/App.tsx:42:7'), 'src/ui/App.tsx');
  assert.equal(fileLinkTarget('src/ui/App.tsx#L42'), 'src/ui/App.tsx');
  assert.equal(fileLinkTarget('./out.png'), './out.png');
  assert.equal(fileLinkTarget('../docs/notes'), '../docs/notes');
  assert.equal(fileLinkTarget('.playwright-mcp/page.yml'), '.playwright-mcp/page.yml');
  assert.equal(fileLinkTarget('/workspace/acp-agy/README.md'), '/workspace/acp-agy/README.md');
  assert.equal(fileLinkTarget('file:///workspace/acp-agy/My%20File.md'), '/workspace/acp-agy/My File.md');
  assert.equal(fileLinkTarget('README.md'), 'README.md');
});

test('#177 fileLinkTarget leaves web, site-relative and anchor links alone', async () => {
  const { fileLinkTarget } = await loadMarkdown();
  for (const href of [
    'https://example.com/a.html',
    'http://example.com',
    '/console/billing#invoiced-billing',
    '/compaction',
    '/models',
    '#section',
    'mailto:someone@example.com',
    'javascript:alert(1)',
    'data:text/html,<b>x</b>',
    '',
  ]) {
    assert.equal(fileLinkTarget(href), null, href);
  }
});

test('#177 file links render as clickable file anchors, web links unchanged', async () => {
  const { renderSafeMarkdown } = await loadMarkdown();
  const fileHtml = renderSafeMarkdown('[App](src/ui/App.tsx:42)');
  assert.match(fileHtml, /data-file-link="src\/ui\/App\.tsx"/);
  assert.doesNotMatch(fileHtml, /data-external-link/);

  const webHtml = renderSafeMarkdown('[site](https://example.com)');
  assert.match(webHtml, /data-external-link="https:\/\/example\.com"/);
  assert.doesNotMatch(webHtml, /data-file-link/);

  const relHtml = renderSafeMarkdown('[billing](/console/billing)');
  assert.doesNotMatch(relHtml, /data-file-link|data-external-link="\/console/);

  // Attribute values stay escaped.
  const quoted = renderSafeMarkdown('[x](<./a"b.md>)');
  assert.doesNotMatch(quoted, /data-file-link="\.\/a"b/);
});

test('#177 transcript routes file-link clicks to the file opener', () => {
  const transcript = readFileSync('src/ui/components/Transcript.tsx', 'utf8');
  assert.match(transcript, /closest<HTMLAnchorElement>\('\[data-file-link\]'\)/);
  assert.match(transcript, /onOpenFileLink\(/);

  const app = readFileSync('src/ui/App.tsx', 'utf8');
  // Global view has no side pane: copy the path instead of failing silently.
  assert.match(app, /handleOpenFileLink/);
  assert.match(app, /if \(!canOpenFiles\)/);
});

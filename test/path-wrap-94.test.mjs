import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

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

test('long unbroken paths get soft break points after separators (#94)', async () => {
  const { renderSafeMarkdown } = await loadMarkdown();
  const p = 'agy/src/ui/components/very/deeply/nested/directory/structure/file.tsx';
  const html = renderSafeMarkdown(`Open ${p} now`);
  assert.ok(html.includes('structure/<wbr>file.tsx'), `expected <wbr> after "/", got: ${html}`);
  assert.ok(html.includes('directory/<wbr>structure'), 'every separator in a long word is a break point');
  // Visible text is unchanged once the soft breaks are removed.
  assert.equal(html.replace(/<wbr>/g, ''), renderSafeMarkdown(`Open ${p} now`).replace(/<wbr>/g, ''));
  assert.ok(html.replace(/<[^>]+>/g, '').includes(p), 'text content must be unchanged');
});

test('soft breaks apply inside inline code but never inside code blocks, attributes, or short words (#94)', async () => {
  const { renderSafeMarkdown } = await loadMarkdown();
  const p = 'src/ui/components/very/deeply/nested/directory/file.tsx';

  const inline = renderSafeMarkdown(`see \`${p}\``);
  assert.ok(inline.includes('<code>') && inline.includes('/<wbr>'), 'inline code paths wrap at separators');

  const block = renderSafeMarkdown('```\n' + p + '\n```');
  assert.ok(!block.includes('<wbr>'), 'fenced code keeps exact text and scrolls instead');

  const link = renderSafeMarkdown(`[docs](https://example.com/${p})`);
  assert.ok(/href="https:\/\/example\.com\/src\/ui\/components\/very\/deeply\/nested\/directory\/file\.tsx"/.test(link), 'href must not be altered');

  const short = renderSafeMarkdown('a/b and src/ui/App.tsx');
  assert.ok(!short.includes('<wbr>'), 'short words are left alone');
});

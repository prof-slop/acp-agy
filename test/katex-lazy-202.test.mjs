import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * #202: bundle `src/ui/markdown.ts` with `katex` replaced by a stub whose
 * module body records that it ran. This proves when KaTeX is *evaluated*,
 * independent of how markdown.ts imports it.
 */
async function loadMarkdownWithKatexProbe(tag) {
  const { build } = await import('esbuild');
  const probe = {
    name: 'katex-probe',
    setup(b) {
      b.onResolve({ filter: /^katex$/ }, () => ({ path: 'katex', namespace: 'katex-probe' }));
      b.onLoad({ filter: /.*/, namespace: 'katex-probe' }, () => ({
        loader: 'js',
        contents: `
          globalThis.__katexProbe = globalThis.__katexProbe || {};
          globalThis.__katexProbe[${JSON.stringify(tag)}] = true;
          export default {
            renderToString(expr, opts) {
              return '<span class="katex">' + (opts && opts.displayMode ? 'D:' : 'I:') + expr + '</span>';
            },
          };
        `,
      }));
    },
  };
  const out = await build({
    entryPoints: [path.resolve('src/ui/markdown.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    plugins: [probe],
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

const evaluated = (tag) => Boolean(globalThis.__katexProbe?.[tag]);

test('#202: KaTeX is not evaluated at startup or for math-free markdown', async () => {
  const mod = await loadMarkdownWithKatexProbe('startup');
  assert.equal(evaluated('startup'), false, 'importing markdown.ts must not evaluate KaTeX');
  assert.equal(mod.isKatexLoaded(), false);

  const html = mod.renderSafeMarkdownCached('# Title\n\n**bold** text, `code` and $5 to $10.');
  assert.match(html, /<strong>bold<\/strong>/);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(evaluated('startup'), false, 'math-free markdown must not load KaTeX');
  assert.equal(mod.isKatexLoaded(), false);
});

test('#202: first math loads KaTeX, shows a safe placeholder, then re-renders typeset math', async () => {
  const mod = await loadMarkdownWithKatexProbe('first-math');
  let notified = 0;
  const unsubscribe = mod.subscribeKatex(() => {
    notified += 1;
  });

  const source = 'Euler: $e^{i\\pi}<1$ done';
  const pending = mod.renderSafeMarkdownCached(source);
  assert.match(pending, /class="math-pending"/, 'math renders as a placeholder until KaTeX is ready');
  assert.ok(pending.includes('e^{i\\pi}&lt;1'), 'placeholder source must be HTML-escaped');
  assert.ok(!pending.includes('class="katex"'));

  await mod.loadKatex();
  assert.equal(evaluated('first-math'), true, 'math must trigger KaTeX evaluation');
  assert.equal(mod.isKatexLoaded(), true);
  assert.equal(notified, 1, 'subscribers are told once KaTeX is ready');

  // The placeholder render must not be served from the cache afterwards.
  const ready = mod.renderSafeMarkdownCached(source);
  assert.match(ready, /<span class="katex">I:e\^\{i\\pi\}<1<\/span>/);
  assert.ok(!ready.includes('math-pending'));

  // Display math works too once ready.
  assert.match(mod.renderSafeMarkdown('$$\nx^2\n$$'), /<div class="math-display"><span class="katex">D:x\^2/);
  unsubscribe();
});

test('#202: markdown.ts and AssistantRow wire the lazy KaTeX signal', () => {
  const md = readFileSync(path.resolve('src/ui/markdown.ts'), 'utf8');
  assert.doesNotMatch(md, /^import\s+katex\s+from\s+['"]katex['"]/m, 'katex must not be imported statically');
  assert.match(md, /import\(['"]katex['"]\)/, 'katex must be loaded with a dynamic import');
  const transcript = readFileSync(path.resolve('src/ui/components/Transcript.tsx'), 'utf8');
  assert.match(transcript, /subscribeKatex\(\(\) => setKatexReady\(true\)\)/, 'AssistantRow must re-render when KaTeX loads');
  assert.match(transcript, /\[renderText, streaming, katexReady\]/, 'the markdown memo must depend on KaTeX readiness');
});

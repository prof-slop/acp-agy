import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { APP_URI, createAcpServer } from '../src/server/mcp-server.mjs';

/** Bundle `src/ui/markdown.ts` the same way `test/ui-build.test.mjs` does. */
async function loadMarkdown() {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/markdown.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
  // #202: KaTeX loads lazily on first math; these tests check the typeset output.
  await mod.loadKatex();
  return mod;
}

/**
 * Extract every `<span class="katex...">` subtree with balanced tags so a
 * `<wbr>` can be searched for inside the KaTeX markup.
 */
function katexSubtrees(html) {
  const subtrees = [];
  const opener = /<span[^>]*class="katex[^"]*"[^>]*>/gi;
  let match;
  while ((match = opener.exec(html))) {
    let depth = 1;
    let index = opener.lastIndex;
    const tag = /<(\/?)span[^>]*>/gi;
    tag.lastIndex = index;
    let inner;
    while ((inner = tag.exec(html))) {
      depth += inner[1] ? -1 : 1;
      if (depth === 0) {
        subtrees.push(html.slice(match.index, inner.index + inner[0].length));
        index = inner.index + inner[0].length;
        break;
      }
    }
    opener.lastIndex = index;
  }
  return subtrees;
}

test('#157: renders inline $...$, \\(...\\), display $$...$$ and \\[...\\] with KaTeX', async () => {
  const { renderSafeMarkdown } = await loadMarkdown();

  const inline = renderSafeMarkdown('Euler: $e^{i\\pi}+1=0$ and \\(\\mathbf{w}^T\\mathbf{x}\\)');
  assert.equal((inline.match(/class="katex"/g) || []).length, 2, 'both inline formulas must render');
  assert.ok(!inline.includes('$e^{i\\pi}+1=0$'), 'the raw inline formula must be gone');
  assert.ok(inline.includes('Euler: '), 'the surrounding prose must survive');

  const display = renderSafeMarkdown('$$\n\\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}\n$$');
  assert.match(display, /<div class="math-display">/, 'display math must be wrapped in .math-display');
  assert.match(display, /class="katex-display"/, 'display math must use KaTeX display mode');
  // KaTeX keeps the raw TeX in the MathML annotation, but the `$$` delimiters
  // must be gone and the equation must be typeset.
  assert.ok(!display.includes('$$'), 'the raw formula must be gone');
  assert.match(display, /<annotation encoding="application\/x-tex">/, 'KaTeX must render the equation');

  const bracket = renderSafeMarkdown('\\[\\underbrace{a + b}_{\\text{sum}}\\]');
  assert.match(bracket, /class="katex-display"/, '\\[...\\] must render as display math');
  assert.match(bracket, /<div class="math-display">/);
});

test('#157: display math right after prose (no blank line) and single-line $$ mid-paragraph', async () => {
  const { renderSafeMarkdown } = await loadMarkdown();

  // Prose on the previous line, then a $$ block: the paragraph must end
  // cleanly and the matrix must render as display math.
  const afterProse = renderSafeMarkdown(
    'Here is the matrix:\n$$\n\\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}\n$$',
  );
  assert.ok(afterProse.includes('Here is the matrix:'), 'preceding prose must survive');
  assert.match(afterProse, /<div class="math-display">/, '$$ block after prose must render as display math');
  assert.match(afterProse, /class="katex-display"/);
  assert.ok(!afterProse.includes('$$\n'), 'the raw $$ delimiters must be gone');
  assert.ok(
    afterProse.indexOf('Here is the matrix:') < afterProse.indexOf('math-display'),
    'prose must come before the display math',
  );

  // Same for \[...\] right after prose.
  const bracketAfterProse = renderSafeMarkdown('The sum is:\n\\[a + b\\]');
  assert.ok(bracketAfterProse.includes('The sum is:'));
  assert.match(bracketAfterProse, /<div class="math-display">/, '\\[ block after prose must render as display math');
  assert.match(bracketAfterProse, /class="katex-display"/);
  assert.ok(!bracketAfterProse.includes('\\[a + b\\]'), 'the raw \\[ \\] delimiters must be gone');

  // Single-line $$...$$ mid-paragraph renders in display mode.
  const mid = renderSafeMarkdown('Here is $$E=mc^2$$.');
  assert.ok(mid.includes('Here is '), 'surrounding prose must survive');
  assert.match(mid, /class="katex-display"/, 'single-line $$ mid-paragraph must render in display mode');
  assert.ok(!mid.includes('$$E=mc^2$$'), 'the raw formula must be gone');

  // Escaped dollars (each $ escaped) must not start a mid-paragraph display span.
  const escaped = renderSafeMarkdown('Not math \\$\\$E=mc^2\\$\\$ here');
  assert.ok(!escaped.includes('class="katex'), 'escaped $$ must stay literal');
  assert.ok(escaped.includes('$$E=mc^2$$'), 'escaped dollars stay as literal text');

  // An unclosed streaming $$ mid-paragraph stays literal.
  const streaming = renderSafeMarkdown('Here is $$E=mc^2 and then');
  assert.ok(!streaming.includes('class="katex'), 'unclosed $$ must not render as a formula');
  assert.ok(streaming.includes('$$E=mc^2'), 'unclosed $$ text must survive');

  // Code spans never start math, even with $$ inside.
  const codeSpan = renderSafeMarkdown('Use `$$x$$` literally');
  assert.ok(codeSpan.includes('<code>$$x$$</code>'), 'code span must stay code');
  assert.ok(!codeSpan.includes('class="katex'), 'code span $$ must not render');
});

test('#157: escaped/grouped closers inside block math do not terminate it early', async () => {
  const { renderSafeMarkdown } = await loadMarkdown();
  const stripAnnotation = (html) => html.replace(/<annotation[^>]*>[\s\S]*?<\/annotation>/g, '');

  // KaTeX itself rejects a literal \] inside \text{...}, so the correct
  // tokenization surfaces as one math-display block holding the whole
  // expression (a katex-error span) with nothing trailing after it.
  const bracket = renderSafeMarkdown('\\[\\text{\\]} + x\\]');
  assert.match(bracket, /<div class="math-display">/, 'bracket block with grouped \\] must be one display block');
  assert.ok(bracket.includes('\\text{\\]} + x'), 'content after the grouped closer must stay inside the block');
  assert.ok(!/<\/div>\s*<p>/.test(bracket), 'grouped \\] must not leak as trailing prose');

  const dollars = renderSafeMarkdown('$$\\text{\\$\\$} + x$$');
  assert.match(dollars, /class="katex-display"/, 'dollar block with escaped $ must render as display math');
  assert.ok(!stripAnnotation(dollars).includes('}$$'), 'escaped closer must not leak as trailing text');

  const escapedDollar = renderSafeMarkdown('$$a\\$$b$$');
  assert.match(escapedDollar, /<div class="math-display">/, 'escaped $$ closer must not terminate early');
  assert.ok(escapedDollar.includes('a\\$$b'), 'content after the escaped closer must stay in the block');
  assert.ok(!/<\/div>\s*<p>/.test(escapedDollar), 'escaped $$ must not leak as trailing prose');
});

test('#157: ignores currency, escaped dollars, inline code and fenced code blocks', async () => {
  const { renderSafeMarkdown } = await loadMarkdown();

  const html = renderSafeMarkdown(
    'Costs $5 to $10 or $100, escaped \\$x\\$, code `$x+y$` and:\n```bash\necho $HOME $$PID\n```',
  );
  assert.ok(!html.includes('class="katex"'), 'no formula may be rendered');
  assert.ok(!html.includes('class="katex-display"'), 'no display formula may be rendered');
  assert.ok(html.includes('$5 to $10'), 'currency must stay literal');
  assert.ok(html.includes('$100'), 'currency must stay literal');
  assert.ok(html.includes('<code>$x+y$</code>'), 'inline code must stay code');
  assert.ok(html.includes('$HOME $$PID'), 'fenced code must stay untouched');
  assert.ok(html.includes('escaped $x$'), 'escaped dollars must stay literal');
});

test('#157: handles unclosed streaming math and invalid LaTeX gracefully', async () => {
  const { renderSafeMarkdown } = await loadMarkdown();

  const streaming = renderSafeMarkdown('Streaming $$ \\begin{bmatrix} 1 & 2');
  assert.ok(streaming.length > 0, 'streaming math must not throw');
  assert.ok(streaming.includes('Streaming'), 'the leading text must survive');
  assert.ok(streaming.includes('bmatrix'), 'the trailing text must survive');
  assert.ok(streaming.includes('1 &amp; 2'), 'the trailing text must survive');
  assert.ok(!streaming.includes('class="katex'), 'unclosed math must not render as a formula');

  const invalid = renderSafeMarkdown('$\\notarealmacro{x}$');
  assert.ok(invalid.length > 0, 'invalid LaTeX must not throw');
  assert.ok(invalid.includes('class="katex'), 'invalid LaTeX still renders through KaTeX');
});

test('#157: softWrapLongWords never inserts <wbr> inside KaTeX subtrees', async () => {
  const { renderSafeMarkdown, softWrapLongWords } = await loadMarkdown();

  const display = renderSafeMarkdown('$$\\mathrm{very\\_long\\_math\\_identifier\\_without\\_spaces}$$');
  const subtrees = katexSubtrees(display);
  assert.ok(subtrees.length > 0, 'the formula must render as a KaTeX subtree');
  for (const subtree of subtrees) {
    assert.ok(!subtree.includes('<wbr>'), 'no <wbr> may be inserted inside KaTeX markup');
  }

  const prose = renderSafeMarkdown(
    'See docs/guides/getting-started/installation/troubleshooting.md for details',
  );
  assert.ok(prose.includes('<wbr>'), 'normal prose long paths still get soft break points');

  // The raw helper keeps the same promise for hand-written KaTeX markup.
  const manual = softWrapLongWords(
    '<span class="katex"><span class="mord">a_very_long_identifier_without_spaces</span></span>tail_here_is_a_much_longer_identifier',
  );
  assert.ok(!manual.includes('a_very_long<wbr>'), 'no <wbr> inside a KaTeX subtree');
  assert.ok(
    manual.slice(manual.indexOf('tail_')).includes('<wbr>'),
    'text after the KaTeX subtree still wraps',
  );
});

test('#157: mcp-server resource metadata declares cdn.jsdelivr.net in resourceDomains', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-latex-'));
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(repo, 'hello.ts'), 'export const x = 1;\n');
  const htmlPath = path.join(dir, 'app.html');
  writeFileSync(htmlPath, '<!DOCTYPE html><html><body>ACP</body></html>', 'utf8');

  const prefsStore = createPrefsStore(dir);
  const workspaceStore = createWorkspaceStore(dir, prefsStore, repo);
  const sessionStore = createSessionStore(dir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir: dir });
  const eventBus = createEventBus();
  const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus });
  const server = createAcpServer({ hub, workspaceStore, eventBus, appHtmlPath: htmlPath });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'latex-test-client', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const { resources } = await client.listResources();
    const app = resources.find((resource) => resource.uri === APP_URI);
    assert.ok(app, 'the app resource must be listed');
    assert.ok(
      app._meta?.ui?.csp?.resourceDomains?.includes('https://cdn.jsdelivr.net'),
      `resourceDomains must allow the KaTeX font CDN, got ${JSON.stringify(app._meta)}`,
    );

    const read = await client.readResource({ uri: APP_URI });
    assert.ok(
      read.contents[0]._meta?.ui?.csp?.resourceDomains?.includes('https://cdn.jsdelivr.net'),
      `ReadResource must allow the KaTeX font CDN, got ${JSON.stringify(read.contents[0]._meta)}`,
    );
  } finally {
    await client.close();
    hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#157: build inlines the KaTeX stylesheet with CDN font URLs and the math CSS', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  assert.match(
    css,
    /\.assistant-prose \.math-display \{[^}]*overflow-x: auto;[^}]*max-width: 100%;[^}]*margin: 8px 0;[^}]*padding: 2px 0;/,
    'display math must scroll inside the prose column',
  );
  assert.match(
    css,
    /\.assistant-prose \.katex \{[^}]*font-size: 1\.02em;[^}]*color: inherit;/,
    'inline math must inherit the prose font size and color',
  );

  execFileSync(process.execPath, [path.resolve('build.mjs')], { stdio: 'pipe' });
  const html = readFileSync(path.resolve('dist/app.html'), 'utf8');
  const katexVersion = JSON.parse(readFileSync(path.resolve('node_modules/katex/package.json'), 'utf8')).version;
  assert.ok(
    html.includes(`https://cdn.jsdelivr.net/npm/katex@${katexVersion}/dist/fonts/`),
    'KaTeX fonts must be loaded from the jsDelivr CDN',
  );
  assert.ok(html.includes('.katex-display'), 'the KaTeX stylesheet must be inlined');
  assert.ok(!/<script[^>]+src=/i.test(html), 'the bundle must stay self-contained');
  assert.ok(!/<link[^>]+href=["']https?:/i.test(html), 'the bundle must stay self-contained');
});

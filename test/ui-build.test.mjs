import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

// Keep in sync with the UI bundle limit in AGENTS.md and build.mjs.
const SIZE_BUDGET = 1024 * 1024;

test('build.mjs produces a CSP-clean self-contained dist/app.html of at most 1 MiB', () => {
  execFileSync(process.execPath, [path.resolve('build.mjs')], { stdio: 'pipe' });
  const htmlPath = path.resolve('dist/app.html');
  const size = statSync(htmlPath).size;
  assert.ok(size > 5_000 && size <= SIZE_BUDGET, `Expected more than 5,000 and at most ${SIZE_BUDGET} bytes, got ${size}`);
  const html = readFileSync(htmlPath, 'utf8');
  assert.match(html, /<!DOCTYPE html>/i);
  assert.match(html, /--color-background-primary/);
  assert.doesNotMatch(html, /<script[^>]+src=/i);
  assert.doesNotMatch(html, /<link[^>]+href=["']https?:/i);
  // Non-English zod locale strings must be stripped (#14).
  assert.ok(!html.includes('Eingabe: erwartet'), 'German zod locale must be stripped');
  assert.ok(!/Ung(\\xFC|\u00fc)ltige/.test(html), 'German zod locale must be stripped');
  assert.ok(html.includes('Invalid input'), 'English zod locale must remain');
});

test('build prints size + budget headroom and --analyze prints a package/module breakdown (#97)', () => {
  const plain = execFileSync(process.execPath, [path.resolve('build.mjs')], { encoding: 'utf8' });
  const size = statSync(path.resolve('dist/app.html')).size;
  assert.match(plain, new RegExp(`Built dist/app\\.html \\(${size} bytes\\)`));
  assert.match(plain, /JS [\d,]+ B · CSS [\d,]+ B · shell [\d,]+ B/);
  const budget = plain.match(/Budget ([\d,]+) B · headroom ([\d,]+) B/);
  assert.ok(budget, `expected budget/headroom line, got:\n${plain}`);
  assert.equal(Number(budget[1].replace(/,/g, '')), SIZE_BUDGET, 'build.mjs and test SIZE_BUDGET must match');
  assert.equal(Number(budget[2].replace(/,/g, '')), SIZE_BUDGET - size);
  assert.doesNotMatch(plain, /Bundle breakdown/, 'breakdown only with --analyze');

  const analyzed = execFileSync(process.execPath, [path.resolve('build.mjs'), '--analyze'], { encoding: 'utf8' });
  assert.match(analyzed, /Bundle breakdown by package\/layer/);
  assert.match(analyzed, /Top 15 modules/);
  for (const layer of ['zod', 'src/ui', 'marked', 'preact', '@modelcontextprotocol/ext-apps']) {
    assert.ok(analyzed.includes(layer), `analyze output must list ${layer}`);
  }
});

test('dead server-only zod shims and react-dom are not bundled (#97)', () => {
  execFileSync(process.execPath, [path.resolve('build.mjs')], { stdio: 'pipe' });
  const html = readFileSync(path.resolve('dist/app.html'), 'utf8');
  // Stubbed modules keep their export names but throw if ever called.
  assert.ok(html.includes('is not bundled in the browser UI (#97)'), 'stubs must be present');
  for (const marker of ['z.compile does not support', 'BigInt cannot be represented in JSON Schema', 'Symbols cannot be represented in JSON Schema']) {
    assert.ok(!html.includes(marker), `server-only zod code must be stripped: ${marker}`);
  }
  // react-dom's scheduler/dev error decoder and React internals must be replaced by preact/compat.
  assert.ok(!html.includes('react.transitional.element'), 'react should be aliased to preact/compat');
  assert.ok(!html.includes('__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED'), 'react-dom must not be bundled');
  // MCP App runtime parsing and English zod messages must still work.
  assert.ok(html.includes('Invalid input'), 'English zod locale must remain');
  assert.ok(html.includes('ui/initialize'), 'ext-apps request schemas must remain');
});

test('App.tsx gates acp_poll on bootstrap completion and handles session/updated, session/meta, and open_acp tool results', () => {
  // #80: the per-event if/else chain moved into the pure sessionEventReducer;
  // these source assertions cover App.tsx plus the reducer that now owns the
  // event-batch state mutations.
  const appSrc =
    readFileSync(path.resolve('src/ui/App.tsx'), 'utf8') +
    '\n' +
    readFileSync(path.resolve('src/ui/sessionEventReducer.ts'), 'utf8');
  assert.match(appSrc, /bootstrapped/);
  assert.match(appSrc, /session\/updated/);
  assert.match(appSrc, /session\/meta/);
  assert.match(appSrc, /activeSessionRef\.current\s*=\s*target/);
  assert.match(appSrc, /ephemeralCwd/);
  assert.match(appSrc, /res\.truncated/);
  assert.match(appSrc, /onSwitchWorkspaceNow=\{stableSwitchWorkspaceNow\}/);
  assert.match(appSrc, /stableSwitchWorkspaceNow = useStableCallback\(\(\) => refreshBootstrap\(null\)\)/);
  assert.match(appSrc, /opened\.agentError[\s\S]*setErrorBanner\(opened\.agentError\)/);
  assert.match(appSrc, /acp_session_delete[\s\S]*warning/);
  const topBarSrc = readFileSync(path.resolve('src/ui/components/TopBar.tsx'), 'utf8');
  assert.match(topBarSrc, /confirmDeleteId/);
  const pkg = JSON.parse(readFileSync(path.resolve('package.json'), 'utf8'));
  assert.ok(pkg.dependencies?.zod, 'zod must be declared explicitly in package.json dependencies (#5)');
});

test('memoized transcript rows and cached markdown helper (#12)', async () => {
  const src = readFileSync(path.resolve('src/ui/components/Transcript.tsx'), 'utf8');
  for (const name of ['ToolRow', 'UserRow', 'ThoughtRow', 'ErrorRow', 'AssistantRow', 'PlanRow']) {
    assert.match(src, new RegExp(`const ${name} = memo\\(`), `${name} must be wrapped in React.memo`);
  }
  assert.match(src, /useMemo\(\s*\(\) => renderSafeMarkdownCached/);
  assert.match(src, /useMemo\(\(\) => \(isOpen && tool\.diff \? parseDiffLines/);
  const appSrc = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  assert.match(appSrc, /onOpenFile=\{stableOpenFile\}/);

  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/markdown.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
  const a = mod.renderSafeMarkdownCached('**hello** world');
  assert.match(a, /<strong>hello<\/strong>/);
  assert.equal(mod.renderSafeMarkdownCached('**hello** world'), a);
  assert.equal(a, mod.renderSafeMarkdown('**hello** world'));

  // Streaming partials must not populate the shared cache (#12 follow-up):
  // each intermediate text is unique and would evict finished messages.
  const before = mod.markdownCacheSize();
  for (let i = 0; i < 50; i += 1) {
    const html = mod.renderSafeMarkdownCached(`partial ${'x'.repeat(i)}`, { cache: false });
    assert.match(html, /partial/);
  }
  assert.equal(mod.markdownCacheSize(), before, 'uncached renders must not grow the cache');
  // #200: streaming text is throttled before rendering; partials still skip the cache.
  assert.match(src, /const streaming = Boolean\(item\.streaming\)/);
  assert.match(src, /useThrottledWhile\(item\.text \|\| '', streaming\)/);
  assert.match(src, /renderSafeMarkdownCached\(renderText, \{ cache: !streaming \}\)/);
});

test('Transcript tracks stickiness via onScroll, scrolls via requestAnimationFrame, and shows Jump to latest pill (#17)', () => {
  const src = readFileSync(path.resolve('src/ui/components/Transcript.tsx'), 'utf8');
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  assert.doesNotMatch(src, /<\s*140/, 'must not use post-render < 140 distance heuristic');
  assert.match(src, /onScroll=\{handleScroll\}/);
  assert.match(src, /requestAnimationFrame/);
  assert.match(src, /Jump to latest ↓/);
  assert.match(css, /\.jump-latest-pill/);
});

test('ToolRow shows live status, colored glyphs, and auto-opens failures once (#18)', () => {
  const src = readFileSync(path.resolve('src/ui/components/Transcript.tsx'), 'utf8');
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  assert.match(src, /tool-spinner/);
  assert.match(src, /status-glyph/);
  assert.match(src, /status === 'failed'[\s\S]*\.open\s*=\s*true/, 'failed tools must open via ref, not a controlled open prop');
  assert.doesNotMatch(src, /<details className="tool-item"[^>]*\bopen=\{/, 'tool details must stay uncontrolled');
  assert.match(src, /running/);
  assert.match(css, /\.tool-spinner/);
  assert.match(css, /@keyframes tool-spin/);
  assert.match(css, /prefers-reduced-motion[\s\S]*\.tool-spinner/);
  assert.match(css, /\.status-glyph\.failed/);
});

test('large diffs and tool output are capped and details mount lazily (#19)', async () => {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/truncate.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
  assert.equal(mod.MAX_DIFF_LINES, 200);
  assert.equal(mod.MAX_OUTPUT_CHARS, 20_000);

  const lines = Array.from({ length: 500 }, (_, i) => i);
  const capped = mod.capLines(lines, 200);
  assert.equal(capped.shown.length, 200);
  assert.equal(capped.hidden, 300);
  const small = mod.capLines([1, 2, 3], 200);
  assert.deepEqual(small.shown, [1, 2, 3]);
  assert.equal(small.hidden, 0);

  const text = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n');
  const t = mod.capText(text, 20_000);
  assert.ok(t.shown.length <= 20_000);
  assert.ok(t.hiddenLines > 0);
  assert.ok(text.startsWith(t.shown));
  assert.match(text.slice(t.shown.length), /^\n/, 'must cut on a line boundary');
  assert.equal(t.shown.split('\n').length + t.hiddenLines, text.split('\n').length);
  const short = mod.capText('hello', 20_000);
  assert.equal(short.shown, 'hello');
  assert.equal(short.hiddenLines, 0);
  // single huge line with no newline still gets capped
  const huge = mod.capText('x'.repeat(50_000), 20_000);
  assert.equal(huge.shown.length, 20_000);
  assert.ok(huge.hiddenLines >= 0 && huge.truncated);

  const src = readFileSync(path.resolve('src/ui/components/Transcript.tsx'), 'utf8');
  assert.match(src, /onToggle=/, 'ToolRow must track open state');
  assert.match(src, /isOpen && \(/, 'detail content must mount only when open');
  assert.match(src, /Show \$\{moreLines\(/);
  assert.match(src, /Show full output/);
  assert.match(src, /useMemo\(\(\) => \(isOpen && tool\.diff \? parseDiffLines/);
});

test('session switch resets transcript scroll and focuses composer (#23)', () => {
  const t = readFileSync(path.resolve('src/ui/components/Transcript.tsx'), 'utf8');
  const c = readFileSync(path.resolve('src/ui/components/Composer.tsx'), 'utf8');
  const a = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  assert.match(t, /sessionKey/);
  assert.match(t, /stickyRef\.current = true[\s\S]{0,400}\[sessionKey\]/, 'sessionKey effect must reset sticky flag');
  assert.match(a, /sessionKey=\{activeSession\?\.sessionId/);

  // Composer focus must follow only user-initiated switches, never poll-driven
  // session changes (Gemini delegation, workspace sync) or first mount, which
  // would steal keyboard focus from Antigravity's own chat (#23 follow-up).
  assert.doesNotMatch(a, /focusKey=\{activeSession/, 'composer focus must not track activeSession directly');
  assert.match(a, /focusSeq=\{composerFocusSeq\}/);
  for (const handler of ['handleSelectSession', 'handleNewSession', 'handleSelectAgent']) {
    const body = a.slice(a.indexOf(`const ${handler} = async`), a.indexOf(`const ${handler} = async`) + 2000);
    assert.match(body, /requestComposerFocus\(\)/, `${handler} must request composer focus`);
  }
  assert.match(c, /if \(!focusSeq\) return;\s*textareaRef\.current\?\.focus\(\);\s*\}, \[focusSeq\]\)/, 'no focus on mount (focusSeq 0)');
});

test('top bar density, ws-chip state, reduced motion and light contrast (#47)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const src = readFileSync(path.resolve('src/ui/components/TopBar.tsx'), 'utf8');
  assert.match(css, /\.topbar \{\s*flex: 0 0 36px/);
  assert.match(css, /\.dot\.manual/);
  assert.match(src, /Following Antigravity workspace/);
  assert.match(src, /Pinned manually/);
  assert.match(src, /Manual workspace/);
  assert.match(src, /title=\{`\$\{wsStateLabel\}: \$\{workspace\.cwd\}`\}/);
  assert.match(css, /#47 top bar \+ a11y[\s\S]*prefers-reduced-motion[\s\S]*\.dot\.busy \{ animation: none/);
  assert.match(css, /--fg-3: light-dark\(#5b6472,/);
});

test('light-mode shadow polish and white-on-white surface separation (#51)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');

  // Semantic tokens keep surfaces separated even when the Light host sends pure
  // white for both primary and secondary backgrounds with faint borders.
  assert.ok(css.includes('--surface-subtle: light-dark(color-mix(in srgb, var(--bg-2) 96.5%, var(--fg) 3.5%), var(--bg-2));'));
  assert.ok(css.includes('--border-subtle: light-dark(color-mix(in srgb, var(--fg) 10%, var(--bg)), var(--border-2));'));
  assert.ok(css.includes('--border-card: light-dark(color-mix(in srgb, var(--fg) 14%, var(--bg)), var(--border));'));

  assert.match(css, /\.tab-pill\.active \{[^}]*background: var\(--surface-subtle\);[^}]*border-color: var\(--border-card\);[^}]*\}/);
  for (const selector of ['user-bubble', 'tool-group', 'code-block']) {
    const rule = css.match(new RegExp(`\\.${selector} \\{[^}]*\\}`))?.[0] || '';
    assert.ok(rule.includes('background: var(--surface-subtle);'), `.${selector} must use the subtle surface token`);
    assert.ok(rule.includes('border: 1px solid var(--border-subtle);'), `.${selector} must use the subtle border token`);
  }

  // light-dark() only accepts colors, so it must appear only in the shadow color slot.
  assert.match(css, /\.composer-card \{[^}]*border: 1px solid var\(--border-card\);[^}]*box-shadow: 0 2px 10px light-dark\(rgba\(15, 23, 42, 0\.06\), rgba\(0, 0, 0, 0\.22\)\);[^}]*\}/);
  assert.match(css, /\.jump-latest-pill \{[^}]*border: 1px solid var\(--border-card\);[^}]*box-shadow: 0 2px 10px light-dark\(rgba\(15, 23, 42, 0\.08\), rgba\(0, 0, 0, 0\.24\)\);[^}]*\}/);
  assert.match(css, /\.popover \{[^}]*border: 1px solid var\(--border-card\);[^}]*box-shadow: 0 8px 24px light-dark\(rgba\(15, 23, 42, 0\.1\), rgba\(0, 0, 0, 0\.3\)\);[^}]*\}/);
  assert.match(css, /\.ac-popover \{[^}]*border: 1px solid var\(--border-card\);[^}]*box-shadow: 0 8px 22px light-dark\(rgba\(15, 23, 42, 0\.1\), rgba\(0, 0, 0, 0\.3\)\);[^}]*\}/);
  assert.doesNotMatch(css, /box-shadow: light-dark\(/, 'light-dark() must not wrap shadow offsets');
});

test('markdown tables use native table layout inside a .table-wrap scroll container (#61, #64)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');

  const wrapRule = css.match(/\.assistant-prose \.table-wrap \{[^}]*\}/)?.[0] || '';
  assert.ok(wrapRule, '.assistant-prose .table-wrap rule must exist');
  assert.match(wrapRule, /overflow-x: auto/, 'wide tables must scroll inside the wrapper');
  assert.match(wrapRule, /max-width: 100%/);
  assert.match(wrapRule, /border: 1px solid var\(--border-2\)/);
  assert.match(wrapRule, /border-radius: 8px/);

  const tableRule = css.match(/\.assistant-prose table \{[^}]*\}/)?.[0] || '';
  assert.ok(tableRule, '.assistant-prose table rule must exist');
  assert.match(tableRule, /border-collapse: collapse/, 'cells must share collapsed borders');
  assert.doesNotMatch(tableRule, /display: block/, 'block tables crush column min-widths and slice words mid-token (#64)');
  assert.match(tableRule, /width: 100%/);

  const cellRule = css.match(/\.assistant-prose th, \.assistant-prose td \{[^}]*\}/)?.[0] || '';
  assert.ok(cellRule, '.assistant-prose th/td rule must exist');
  assert.match(cellRule, /padding: 6px 10px/, 'cells need breathing room');
  assert.match(cellRule, /border-bottom: 1px solid var\(--border-2\)/, 'cells need hairline borders');
  assert.match(cellRule, /border-right: 1px solid var\(--border-2\)/);
  assert.match(cellRule, /word-break: normal/, 'cells must restore native min-width computation (#64)');
  assert.match(cellRule, /overflow-wrap: normal/);

  assert.match(
    css,
    /\.assistant-prose tr:last-child td \{[^}]*border-bottom: none/,
    'outer duplicate borders must be removed inside the rounded wrapper',
  );
  assert.match(
    css,
    /\.assistant-prose th:last-child, \.assistant-prose td:last-child \{[^}]*border-right: none/,
  );

  const headerRule = css.match(/\.assistant-prose th \{[^}]*\}/)?.[0] || '';
  assert.ok(headerRule, '.assistant-prose th rule must exist');
  assert.match(headerRule, /background: var\(--surface-subtle\)/, 'header must use the subtle surface token');
  assert.match(headerRule, /font-weight: 600/);
  assert.match(headerRule, /white-space: nowrap/, 'header labels must never wrap mid-token');

  assert.match(css, /\.assistant-prose td code \{[^}]*white-space: nowrap/, 'inline code identifiers must never split mid-token (#64)');
  const tdRule = css.match(/\.assistant-prose td \{[^}]*\}/)?.[0] || '';
  assert.ok(!tdRule || !/white-space: nowrap/.test(tdRule), 'prose cells must still wrap at spaces');
});

test('assistant markdown blockquotes are styled as quotes (#88)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');

  const quoteRule = css.match(/\.assistant-prose blockquote \{[^}]*\}/)?.[0] || '';
  assert.ok(quoteRule, '.assistant-prose blockquote rule must exist');
  assert.match(quoteRule, /margin: 8px 0/, 'blockquotes need the same vertical rhythm as code/tables');
  assert.match(quoteRule, /border-left: 3px solid var\(--border-2\)/, 'blockquotes need a visible quote bar');
  assert.match(quoteRule, /padding: 2px 0 2px 10px/, 'quote text must clear the bar');
  assert.match(quoteRule, /color: var\(--fg-2\)/, 'quote text must be muted');

  assert.match(
    css,
    /\.assistant-prose blockquote p:last-child \{[^}]*margin-bottom: 0/,
    'a multi-paragraph quote must not add trailing space before its bar',
  );
});

test('assistant markdown images scale to the prose column instead of overflowing (#89)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');

  const imgRule = css.match(/\.assistant-prose img \{[^}]*\}/)?.[0] || '';
  assert.ok(imgRule, '.assistant-prose img rule must exist');
  assert.match(imgRule, /max-width: 100%/, 'wide images must never exceed the pane width');
  assert.match(imgRule, /height: auto/, 'scaled images must keep their aspect ratio');
});

test('renderSafeMarkdown wraps GFM tables in .table-wrap preserving alignment and escaping (#64)', async () => {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/markdown.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);

  const html = mod.renderSafeMarkdown(
    '| Left | Right |\n| --- | ---: |\n| `var(--fg-inv)` | <b>bold</b> |\n| more | cells |',
  );

  assert.match(html, /class="table-navigation" hidden/);
  assert.match(html, /aria-label="Scroll columns left"/);
  assert.match(html, /aria-label="Scroll columns right"/);
  const wrap = html.match(/<div class="table-wrap"><table>[\s\S]*?<\/table>\s*<\/div>/)?.[0] || '';
  assert.ok(wrap, 'table must be wrapped in <div class="table-wrap"><table>…</table></div>');
  assert.match(wrap, /<th[^>]* align="right"[^>]*>Right<\/th>/, 'GFM alignment must be preserved');
  assert.match(wrap, /<th[^>]*>Left<\/th>/);
  assert.match(wrap, /<code>var\(--fg-inv\)<\/code>/, 'inline code in cells must survive');
  assert.ok(wrap.includes('&lt;b&gt;bold&lt;/b&gt;'), 'raw HTML inside cells must be escaped');
  assert.match(wrap, /<td>more<\/td>/, 'body rows must be preserved');
});

test('permission banner uses neutral monochrome tokens instead of amber/blue (#63)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');

  // Neutral tokens used by the restyled banner must exist in :root.
  for (const token of ['--surface-subtle', '--border-card', '--fg', '--fg-2', '--fg-3', '--fg-inv', '--bg', '--bg-3', '--danger']) {
    assert.ok(css.includes(`${token}:`), `${token} must be declared in :root`);
  }

  const cardRule = css.match(/\.perm-card \{[^}]*\}/)?.[0] || '';
  assert.ok(cardRule, '.perm-card rule must exist');
  assert.match(cardRule, /background: var\(--surface-subtle\);/, 'card must use the neutral elevated surface');
  assert.match(cardRule, /border: 1px solid var\(--border-card\);/, 'card must use the neutral card border');
  assert.match(
    cardRule,
    /box-shadow: 0 2px 10px light-dark\(rgba\(15, 23, 42, 0\.06\), rgba\(0, 0, 0, 0\.22\)\);/,
    'card must use the theme-aware composer/popover shadow',
  );

  const headRule = css.match(/\.perm-head \{[^}]*\}/)?.[0] || '';
  assert.ok(headRule, '.perm-head rule must exist');
  assert.match(headRule, /color: var\(--fg\);/, 'head must use crisp neutral ink');

  const primaryRule = css.match(/\.perm-btn\.primary \{[^}]*\}/)?.[0] || '';
  assert.ok(primaryRule, '.perm-btn.primary rule must exist');
  assert.match(primaryRule, /background: var\(--fg\);/, 'primary button must be a neutral monochrome fill');
  assert.match(primaryRule, /color: var\(--fg-inv\);/, 'primary button must use inverse ink');
  assert.match(primaryRule, /border-color: transparent;/, 'primary button must not draw a bright border');

  const agentRule = css.match(/\.perm-agent \{[^}]*\}/)?.[0] || '';
  assert.ok(agentRule, '.perm-agent rule must exist');
  assert.match(agentRule, /color: var\(--fg-3\);/, 'agent name must stay muted');

  const btnRule = css.match(/\.perm-btn \{[^}]*\}/)?.[0] || '';
  assert.ok(btnRule, '.perm-btn rule must exist');
  assert.match(btnRule, /background: var\(--bg\);/, 'button must use the neutral surface');
  assert.match(btnRule, /border: 1px solid var\(--border-card\);/, 'button must use the neutral card border');
  assert.match(btnRule, /color: var\(--fg\);/, 'button must use neutral ink');

  const hoverRule = css.match(/\.perm-btn:hover \{[^}]*\}/)?.[0] || '';
  assert.match(hoverRule, /background: var\(--bg-3\);/, 'button hover must use the neutral hover surface');

  // No permission rule may reach for the amber warning tokens or the bright blue accent.
  const permRules = css.match(/\.perm-[^{]*\{[^}]*\}/g) || [];
  assert.ok(permRules.length >= 8, 'permission banner rules must exist');
  for (const rule of permRules) {
    for (const banned of ['--warning-bg', '--warning-border', '--warning', '--accent']) {
      assert.ok(!rule.includes(`var(${banned})`), `permission rule must not use ${banned}: ${rule}`);
    }
  }
});

test('App.tsx wires session/draft events and staged drafts into the composer insert (#66)', () => {
  // #80: session/draft handling lives in the pure reducer; App keeps the staged
  // draft ref hydration and the composer insert application.
  const appSrc =
    readFileSync(path.resolve('src/ui/App.tsx'), 'utf8') +
    '\n' +
    readFileSync(path.resolve('src/ui/sessionEventReducer.ts'), 'utf8');
  // Live drop-off event fills the active tab's composer.
  assert.match(appSrc, /session\/draft/);
  assert.match(appSrc, /stagedDraftsRef/);
  assert.match(appSrc, /st\.composerInsert = \{ seq: st\.composerInsert\.seq \+ 1, text: draftText \}/);
  // Drafts for other tabs are remembered until the user switches to them.
  assert.match(appSrc, /\[draftSessionId\]: draftText/);
  // Bootstrap/session-open rehydrate a staged draft.
  assert.match(appSrc, /applyStagedDraft\(nextActive\?\.sessionId \|\| null, data\.stagedDraft \|\| null\)/);
  assert.match(appSrc, /applyStagedDraft\(sessionId, opened\.stagedDraft/);
});

test('App.tsx disables ext-apps autoResize so dragging the pane does not reset the transcript scroll (#70)', () => {
  const appSrc = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  // The host sizes the iframe itself and ignores size-changed reports, so the
  // ext-apps autoResize ResizeObserver (which rewrites documentElement.height
  // to "max-content") must stay off.
  assert.match(
    appSrc,
    /useApp\(\{[\s\S]{0,600}?autoResize:\s*false/,
    'useApp() must disable ext-apps autoResize',
  );
  assert.match(appSrc, /#70/, 'App.tsx must reference issue #70');
  assert.doesNotMatch(appSrc, /autoResize:\s*true/, 'autoResize must never be enabled');
});

test('inactive session tabs draw a visible border, not a transparent one (#90)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const base = css.match(/\n\.tab-pill-wrap \{[^}]*\}/);
  assert.ok(base, 'base .tab-pill-wrap rule must exist');
  assert.doesNotMatch(base[0], /border:\s*1px solid transparent/, 'inactive tabs must not have a transparent border');
  assert.match(base[0], /border:\s*1px solid var\(--border-subtle\)/);
  const hover = css.match(/\n\.tab-pill-wrap:hover \{[^}]*\}/);
  assert.ok(hover, '.tab-pill-wrap:hover rule must exist');
  assert.match(hover[0], /border-color:\s*var\(--border-card\)/);
});

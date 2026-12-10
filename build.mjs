import { build, transform } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Keep in sync with the UI bundle limit in AGENTS.md and test/ui-build.test.mjs.
const SIZE_BUDGET = 1024 * 1024;

const analyze = process.argv.includes('--analyze');

// zod v4 ships ~40 locale bundles (~265KB). The UI only needs English, which zod
// registers itself via `../locales/en.js`, so replace the locales index with an en-only stub.
const zodLocalesStubPlugin = {
  name: 'zod-locales-en-only',
  setup(b) {
    b.onLoad({ filter: /zod[\\/]v4[\\/]locales[\\/]index\.js$/ }, (args) => ({
      contents: 'export { default as en } from "./en.js";',
      resolveDir: path.dirname(args.path),
      loader: 'js',
    }));
  },
};

// #97: The browser UI only *parses* MCP App messages with zod v4 schemas. It never
// converts schemas to/from JSON Schema, never compiles JIT validators, and never
// touches zod v3. @modelcontextprotocol/sdk (`zod-compat`, `zod-json-schema-compat`)
// and zod's own classic/mini entry points still reference those modules statically,
// so replace them with tiny stubs that keep the same named exports (and throw if
// ever called) instead of bundling ~100 KB of dead code.
const DEAD_ZOD_SHIMS = [
  // zod v4 JSON-schema generation / import and JIT compiler (server-only)
  /zod[\\/]v4[\\/]core[\\/]to-json-schema\.js$/,
  /zod[\\/]v4[\\/]core[\\/]json-schema-processors\.js$/,
  /zod[\\/]v4[\\/]core[\\/]json-schema-generator\.js$/,
  /zod[\\/]v4[\\/]classic[\\/]from-json-schema\.js$/,
  /zod[\\/]v4[\\/]core[\\/]compile\.js$/,
];
const DEAD_PACKAGE_STUBS = [
  // zod v3 runtime is only used by the SDK's v3 branch (never hit with v4 schemas)
  { filter: /^zod\/v3$/, contents: 'export const object = () => { throw new Error("zod/v3 is not bundled in the browser UI (#97)"); };' },
  // JSON-schema conversion for v3 schemas (server tool registration only)
  { filter: /^zod-to-json-schema$/, contents: 'export const zodToJsonSchema = () => { throw new Error("zod-to-json-schema is not bundled in the browser UI (#97)"); };' },
];

function stubSourceFor(source, file) {
  const names = new Set();
  for (const m of source.matchAll(/^export\s+(?:async\s+)?(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  for (const m of source.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop();
      if (name) names.add(name);
    }
  }
  const label = path.basename(file);
  const body = [...names].map((n) =>
    // Factories such as createToJSONSchemaMethod() run at schema construction time, so they
    // must return a function; every stubbed *method* throws only when actually invoked.
    n === 'default'
      ? ''
      : `export const ${n} = (..._a) => { const f = () => { throw new Error("${label}#${n} is not bundled in the browser UI (#97)"); }; return f; };`,
  );
  return body.join('\n');
}

const zodDeadShimsPlugin = {
  name: 'zod-dead-shims',
  setup(b) {
    for (const { filter, contents } of DEAD_PACKAGE_STUBS) {
      b.onResolve({ filter }, (args) => ({ path: args.path, namespace: 'dead-zod-stub' }));
      b.onLoad({ filter, namespace: 'dead-zod-stub' }, () => ({ contents, loader: 'js' }));
    }
    b.onLoad({ filter: /zod[\\/]v4[\\/](core|classic)[\\/][^\\/]+\.js$/ }, (args) => {
      if (!DEAD_ZOD_SHIMS.some((re) => re.test(args.path))) return undefined;
      return { contents: stubSourceFor(readFileSync(args.path, 'utf8'), args.path), loader: 'js' };
    });
  },
};

const result = await build({
  plugins: [zodLocalesStubPlugin, zodDeadShimsPlugin],
  entryPoints: [path.join(__dirname, 'src', 'ui', 'main.tsx')],
  bundle: true,
  minify: true,
  legalComments: 'none',
  format: 'iife',
  jsx: 'automatic',
  platform: 'browser',
  target: ['es2020'],
  write: false,
  metafile: true,
  // #97: ship preact/compat instead of react + react-dom (~195 KB). Source stays React TSX.
  alias: {
    react: 'preact/compat',
    'react-dom': 'preact/compat',
    'react-dom/client': 'preact/compat/client',
    'react/jsx-runtime': 'preact/jsx-runtime',
    'react/jsx-dev-runtime': 'preact/jsx-runtime',
  },
  define: {
    'process.env.NODE_ENV': '"production"',
  },
});

const js = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const rawCss = readFileSync(path.join(__dirname, 'src', 'ui', 'styles.css'), 'utf8');
const minifiedCss = await transform(rawCss, { loader: 'css', minify: true });

// #157: KaTeX ships a stylesheet that points at its own `fonts/` folder. The
// bundle must stay self-contained, so the fonts are loaded from the jsDelivr
// CDN instead (the app iframe allows that origin through its CSP).
const katexPkg = JSON.parse(readFileSync(path.join(__dirname, 'node_modules', 'katex', 'package.json'), 'utf8'));
const katexCss = readFileSync(path.join(__dirname, 'node_modules', 'katex', 'dist', 'katex.min.css'), 'utf8');
const katexFontBase = `https://cdn.jsdelivr.net/npm/katex@${katexPkg.version}/dist/fonts/`;
const katexCssWithCdnFonts = katexCss.replace(/url\(fonts\//g, `url(${katexFontBase}`);
const minifiedKatexCss = await transform(katexCssWithCdnFonts, { loader: 'css', minify: true });

const css = `${minifiedCss.code}\n${minifiedKatexCss.code}`.replace(/<\/style/gi, '<\\/style');

// Keep the shell on one line: whitespace between tags is the only remaining slack (#79).
const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>ACP</title><style>${css}</style></head><body><div id="root"></div><script>${js}</script></body></html>`;

mkdirSync(path.join(__dirname, 'dist'), { recursive: true });
writeFileSync(path.join(__dirname, 'dist', 'app.html'), html, 'utf8');

const fmt = (n) => n.toLocaleString('en-US');
const htmlBytes = Buffer.byteLength(html);
const jsBytes = Buffer.byteLength(js);
const cssBytes = Buffer.byteLength(css);
const shellBytes = htmlBytes - jsBytes - cssBytes;
console.log(`Built dist/app.html (${htmlBytes} bytes)`);
console.log(`  JS ${fmt(jsBytes)} B · CSS ${fmt(cssBytes)} B · shell ${fmt(shellBytes)} B`);
const headroom = SIZE_BUDGET - htmlBytes;
console.log(`  Budget ${fmt(SIZE_BUDGET)} B · ${headroom >= 0 ? 'headroom' : 'OVER BUDGET by'} ${fmt(Math.abs(headroom))} B`);

if (analyze) {
  const inputs = Object.values(result.metafile.outputs)[0].inputs;
  const layerOf = (file) => {
    const m = file.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//);
    if (m) return m[1];
    if (file.startsWith('src/ui/')) return 'src/ui';
    return file.split(':')[0] || '(other)';
  };
  const layers = new Map();
  const modules = [];
  for (const [file, info] of Object.entries(inputs)) {
    const bytes = info.bytesInOutput;
    if (!bytes) continue;
    layers.set(layerOf(file), (layers.get(layerOf(file)) || 0) + bytes);
    modules.push([file, bytes]);
  }
  layers.set('src/ui/styles.css (minified)', cssBytes);
  const totalJs = [...layers.entries()].filter(([k]) => !k.includes('styles.css')).reduce((s, [, v]) => s + v, 0);
  const pct = (n) => `${((n / htmlBytes) * 100).toFixed(1).padStart(5)}%`;
  console.log(`\nBundle breakdown by package/layer (JS bytes in output, total HTML ${fmt(htmlBytes)} B; JS ${fmt(totalJs)} B)`);
  for (const [name, bytes] of [...layers.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
    console.log(`  ${fmt(bytes).padStart(9)} B ${pct(bytes)}  ${name}`);
  }
  console.log('\nTop 15 modules');
  for (const [file, bytes] of modules.sort((a, b) => b[1] - a[1]).slice(0, 15)) {
    console.log(`  ${fmt(bytes).padStart(9)} B ${pct(bytes)}  ${file}`);
  }
}

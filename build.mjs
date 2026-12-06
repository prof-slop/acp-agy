import { build, transform } from 'esbuild';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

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

const result = await build({
  plugins: [zodLocalesStubPlugin],
  entryPoints: [path.join(__dirname, 'src', 'ui', 'main.tsx')],
  bundle: true,
  minify: true,
  legalComments: 'none',
  format: 'iife',
  jsx: 'automatic',
  platform: 'browser',
  target: ['es2020'],
  write: false,
  define: {
    'process.env.NODE_ENV': '"production"',
  },
});

const js = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const rawCss = readFileSync(path.join(__dirname, 'src', 'ui', 'styles.css'), 'utf8');
const minifiedCss = await transform(rawCss, { loader: 'css', minify: true });
const css = minifiedCss.code.replace(/<\/style/gi, '<\\/style');

// Keep the shell on one line: whitespace between tags is the only remaining slack (#79).
const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>ACP</title><style>${css}</style></head><body><div id="root"></div><script>${js}</script></body></html>`;

mkdirSync(path.join(__dirname, 'dist'), { recursive: true });
writeFileSync(path.join(__dirname, 'dist', 'app.html'), html, 'utf8');
console.log(`Built dist/app.html (${html.length} bytes)`);

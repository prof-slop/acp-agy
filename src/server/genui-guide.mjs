// #173: on-request widget recipes for `acp-genui`'s widget_guide tool. These
// stay out of the always-sent instructions so sessions that never draw a
// widget don't carry them. Every recipe must obey the viewer's strict CSP
// (no eval, new Function, network calls, workers or nested iframes).

const GUIDE = {
  jsxgraph: `JSXGraph (libraries: ["jsxgraph"]): 2D vectors, projections, geometry, calculus, draggable points.
<div id="box" style="width:100%;height:320px"></div>
const board = JXG.JSXGraph.initBoard('box', {
  boundingbox: [-5, 5, 5, -5], axis: true, keepaspectratio: true,
  showCopyright: false, showNavigation: false, pan: { enabled: false }, zoom: { enabled: false },
});
const color = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const O = board.create('point', [0, 0], { fixed: true, name: 'O' });
const A = board.create('point', [3, 1], { name: 'a', color: color('--chart-1') });   // draggable
const B = board.create('point', [1, 3], { name: 'b', color: color('--chart-2') });
board.create('arrow', [O, A], { strokeColor: color('--chart-1'), strokeWidth: 3 });
// Derived points take functions, so they follow drags with no extra code:
const P = board.create('point', [
  () => { const t = (A.X()*B.X() + A.Y()*B.Y()) / (A.X()**2 + A.Y()**2); return t * A.X(); },
  () => { const t = (A.X()*B.X() + A.Y()*B.Y()) / (A.X()**2 + A.Y()**2); return t * A.Y(); },
], { visible: false });
board.create('segment', [B, P], { dash: 2 });
board.on('update', () => window.updateModelContext?.(\`a=(\${A.X().toFixed(2)}, \${A.Y().toFixed(2)})\`));
Rules:
- Curves: board.create('curve', [(t) => t, (t) => f(t), xMin, xMax]) or [xs, ys] arrays. Never use 'functiongraph' or string expressions like 'sin(x)': both compile code, which the CSP blocks, and render nothing.
- Arrows and segments take existing points or [x, y] arrays.
- Moving points from a slider: board.suspendUpdate(); p.setPosition(JXG.COORDS_BY_USER, [x, y]); board.unsuspendUpdate();
- Keep a fixed height; on resize call board.resizeContainer(box.clientWidth, 320) (debounced), never with a measured height.
- Cleanup: window.__GENUI_CLEANUP__ = () => JXG.JSXGraph.freeBoard(board);`,

  plotly: `Plotly (libraries: ["plotly"], add "jstat" for distributions): 3D surfaces/vectors, scientific and statistical plots.
const fg = getComputedStyle(document.documentElement).getPropertyValue('--foreground').trim();
const layout = { height: 340, margin: { t: 20, r: 10, l: 40, b: 36 },
  paper_bgcolor: 'transparent', plot_bgcolor: 'transparent', font: { color: fg, size: 11 } };
Plotly.newPlot('plot', traces, layout, { responsive: true, displayModeBar: false });
// On slider input: mutate traces, then
Plotly.react('plot', traces, layout);   // never Plotly.newPlot again while dragging
- 3D: type 'scatter3d' for vectors/points, 'surface' or 'mesh3d' for planes.
- Inline all data in the script; there is no network access.
- Re-read colors and Plotly.relayout on themechange.
- Cleanup: window.__GENUI_CLEANUP__ = () => Plotly.purge('plot');`,

  three: `Three.js (libraries: ["three"]): custom 3D scenes, shaders, particles.
let renderer, rafId = 0, visible = true;
try { renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true }); }
catch { box.textContent = 'WebGL is unavailable here.'; return; }
renderer.setSize(box.clientWidth, 340); box.appendChild(renderer.domElement);
new IntersectionObserver(([e]) => { visible = e.isIntersecting; }, { threshold: 0.05 }).observe(box);
function frame() { rafId = requestAnimationFrame(frame); if (visible) renderer.render(scene, camera); }
frame();
window.__GENUI_CLEANUP__ = () => { cancelAnimationFrame(rafId); renderer.dispose(); };
- Use alpha: true so the card background shows through.
- Pre-compute simulations on load (1,500-3,500 steps) so the first frame already shows the full shape.
- No blob: workers; do heavy work in small chunks across animation frames.`,

  chartjs: `Chart.js (libraries: ["chartjs"], add "jstat" for distributions): 2D charts, PDFs/CDFs, statistics dashboards.
const css = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const chart = new Chart(canvas, {
  type: 'line', data: { labels, datasets: [{ data, borderColor: css('--chart-1'), pointRadius: 0 }] },
  options: { animation: false, responsive: true, maintainAspectRatio: false,
    plugins: { legend: { labels: { color: css('--foreground') } } } },
});
// Wrap the canvas in a div with a fixed height (e.g. 280px) because maintainAspectRatio is false.
// On input: mutate, then update without animation; never destroy and recreate:
chart.data.datasets[0].data = next; chart.update('none');
- jStat: const JS = window.jStat || window.jstat; JS.normal.pdf(x, mu, sigma).
- On themechange, update colors in options and call chart.update('none').
- Cleanup: window.__GENUI_CLEANUP__ = () => chart.destroy();`,

  mermaid: `Mermaid (libraries: ["mermaid"]): flowcharts, state machines, sequence diagrams.
<div class="mermaid">graph LR; A[Input] --> B{Check}; B -->|yes| C[Done]</div>
<style>.mermaid svg { max-width: 100% !important; max-height: 360px !important; }</style>
const dark = document.documentElement.classList.contains('dark');
mermaid.initialize({ startOnLoad: false, theme: dark ? 'dark' : 'neutral' });
mermaid.run();
- Keep diagrams small enough to read inline; use open_dashboard for large ones.
- To re-theme, restore the original source text into the .mermaid div and run again.`,

  d3: `D3 (libraries: ["d3"]): force graphs, trees, custom data-driven SVG.
const svg = d3.select('#chart').append('svg')
  .attr('viewBox', '0 0 800 360').attr('preserveAspectRatio', 'xMidYMid meet')
  .style('width', '100%').style('height', 'auto');
- Draw in viewBox units so the drawing scales with the card width.
- Colors: use 'currentColor' or var(--chart-1..6) via style(), not hard-coded hex.
- Stop simulations in cleanup: window.__GENUI_CLEANUP__ = () => simulation.stop();
- For math plots with axes and dragging, JSXGraph or Plotly is usually less code.`,

  katex: `KaTeX (libraries: ["katex"]): equations.
function tex(el, latex) {
  try { katex.render(latex, el, { throwOnError: true }); }
  catch { el.textContent = latex; }   // readable fallback, no console noise
}
tex(document.getElementById('eq'), '\\\\operatorname{proj}_{\\\\mathbf b}\\\\mathbf a = \\\\frac{\\\\mathbf a\\\\cdot\\\\mathbf b}{\\\\mathbf b\\\\cdot\\\\mathbf b}\\\\,\\\\mathbf b');
- Never leave raw $...$ in HTML; it shows up as literal dollar signs.
- Static labels can use plain HTML instead: <i>x</i><sub>1</sub>, <b>v</b>, θ.
- Don't put \\\\begin{bmatrix} or \\\\begin{array} inside \\\\underbrace/\\\\overbrace; use \\\\Vert instead of \\\\|.
- Re-render on drag only through requestAnimationFrame.`,

  layout: `Layout for inline widgets (render_widget):
- The host draws the card, border, background and padding. Start with a plain full-width div: no outer border, shadow, max-width or background.
- Stay under 430px tall: put the plot and the controls side by side,
  .wrap { display: grid; grid-template-columns: 1fr 260px; gap: 12px; }
  @media (max-width: 560px) { .wrap { grid-template-columns: 1fr; } }
- Give plots a fixed pixel height (280-340px). Never height:100%, 100vh or h-screen, and no scrollable inner panels.
- Set the height hint to the real content height.
- Use font: inherit and the theme variables: --background, --card, --foreground, --muted-foreground, --border, --primary, --primary-foreground, --accent, --success, --warning, --error, --chart-1..6.
- Canvas drawings: redraw on window 'themechange' (event.detail.isDark).
- Batch input with requestAnimationFrame and update in place; never rebuild a chart on every input event.
- Taller views, tabs or wide tables: use open_dashboard instead.`,

  bridge: `Bridge between the widget and the chat:
- window.updateModelContext(text): share the current state (values, selection). Call it after every change, debounced, so the user can ask about what they see. It replaces the previous context.
- window.askAgent(prompt): send a follow-up as the user. Add a button for the obvious next question, e.g. "Why is the projection the closest point?".
- window.openExternalLink(url): open an http(s) link in the browser.
- window.openFileInSidePane(uri): open a workspace file (file:// URI) beside the chat.
- window.__GENUI_CLEANUP__ = () => { ... }: stop timers, animation frames, listeners and WebGL before the widget is replaced.
Example:
let t = 0;
function share() { clearTimeout(t); t = setTimeout(() => window.updateModelContext?.(\`u=(\${u.x}, \${u.y}), dot=\${dot.toFixed(2)}\`), 250); }
askBtn.onclick = () => window.askAgent?.('Why does the projection flip when the dot product is negative?');`,
};

export const WIDGET_GUIDE_TOPICS = Object.keys(GUIDE);

/** Recipe text for one topic, or the index when no topic is given. */
export function widgetGuide(topic) {
  if (!topic) {
    return `Topics: ${WIDGET_GUIDE_TOPICS.join(', ')}. Call widget_guide with one topic for its recipe.\n\n${GUIDE.layout}\n\n${GUIDE.bridge}`;
  }
  return GUIDE[topic] ?? null;
}

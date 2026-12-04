import { build } from 'esbuild';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const result = await build({
  entryPoints: [path.join(__dirname, 'client.ts')],
  bundle: true,
  minify: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  write: false,
});

const js = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');

const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Codex</title>
  <style>
    :root {
      --bg: var(--color-background-primary, #ffffff);
      --bg-2: var(--color-background-secondary, #f8fafc);
      --bg-3: var(--color-background-tertiary, rgba(148, 163, 184, 0.14));
      --border: var(--color-border-primary, rgba(148, 163, 184, 0.28));
      --border-2: var(--color-border-secondary, rgba(148, 163, 184, 0.18));
      --fg: var(--color-text-primary, #0f172a);
      --fg-2: var(--color-text-secondary, #475569);
      --fg-3: var(--color-text-tertiary, #64748b);
      --accent: var(--color-ring-primary, #2563eb);
      --accent-fg: var(--color-text-inverse, #ffffff);
      --danger: var(--color-text-danger, #dc2626);
      --danger-bg: var(--color-background-danger, rgba(220, 38, 38, 0.12));
      --danger-border: var(--color-border-danger, rgba(220, 38, 38, 0.4));
      --success: var(--color-text-success, #16a34a);
      --success-bg: var(--color-background-success, rgba(22, 163, 74, 0.12));
      --warning: var(--color-text-warning, #d97706);
      --warning-bg: var(--color-background-warning, rgba(217, 119, 6, 0.14));
      --warning-border: var(--color-border-warning, rgba(217, 119, 6, 0.45));
      --info: var(--color-text-info, #2563eb);
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: var(--bg);
      color: var(--fg);
      font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
      font-size: 13px;
      line-height: 1.48;
      -webkit-font-smoothing: antialiased;
    }
    #shell {
      height: 100%;
      display: flex;
      flex-direction: column;
      background: var(--bg);
    }
    header {
      flex: 0 0 auto;
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 8px 10px;
      background: var(--bg-2);
      border-bottom: 1px solid var(--border);
    }
    .bar-row {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .status-dot {
      width: 8px;
      height: 8px;
      border-radius: 999px;
      background: var(--fg-3);
      flex: 0 0 auto;
    }
    .status-dot.ready { background: var(--success); }
    .status-dot.busy { background: var(--accent); animation: pulse 1.1s ease-in-out infinite; }
    .status-dot.error { background: var(--danger); }
    @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }

    select, input[type="text"], button {
      font-family: inherit;
      font-size: 12px;
      color: var(--fg);
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 4px 7px;
      outline: none;
    }
    select:focus, input[type="text"]:focus, textarea:focus {
      border-color: var(--accent);
    }
    button {
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      white-space: nowrap;
      transition: background 0.12s ease, opacity 0.12s ease;
    }
    button:hover:not(:disabled) { background: var(--bg-3); }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    button.primary {
      background: var(--accent);
      color: var(--accent-fg);
      border-color: transparent;
      font-weight: 500;
    }
    button.primary:hover:not(:disabled) { opacity: 0.9; background: var(--accent); }
    button.danger {
      background: var(--danger-bg);
      color: var(--danger);
      border-color: var(--danger-border);
    }
    button.ghost {
      border-color: transparent;
      background: transparent;
      color: var(--fg-2);
      padding: 3px 6px;
      font-size: 11px;
    }
    button.ghost:hover:not(:disabled) { background: var(--bg-3); color: var(--fg); }

    #thread-select { flex: 1 1 140px; min-width: 110px; max-width: 100%; }
    #model-select { flex: 1 1 115px; min-width: 100px; }
    #effort-select { flex: 0 1 88px; }
    #sandbox-select { flex: 0 1 118px; }
    #approval-select { flex: 0 1 100px; }

    .pill {
      font-size: 11px;
      padding: 2px 7px;
      border-radius: 999px;
      background: var(--bg-3);
      color: var(--fg-2);
      border: 1px solid var(--border-2);
      white-space: nowrap;
    }
    .cwd-row {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .cwd-label {
      font-size: 11px;
      color: var(--fg-3);
      font-family: var(--mono);
    }
    #cwd-input {
      flex: 1 1 auto;
      font-family: var(--mono);
      font-size: 11px;
      padding: 3px 7px;
    }

    #error-banner {
      display: none;
      margin: 6px 10px 0;
      padding: 7px 10px;
      border-radius: 6px;
      border: 1px solid var(--danger-border);
      background: var(--danger-bg);
      color: var(--danger);
      font-size: 12px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    #error-banner.visible { display: block; }

    #transcript {
      flex: 1 1 auto;
      overflow-y: auto;
      padding: 12px 12px 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .empty-state {
      margin: auto;
      max-width: 340px;
      text-align: center;
      color: var(--fg-2);
      padding: 24px 12px;
    }
    .empty-state h2 {
      margin: 0 0 6px;
      font-size: 15px;
      color: var(--fg);
      font-weight: 600;
    }
    .empty-state p { margin: 4px 0; font-size: 12px; color: var(--fg-3); }

    .msg {
      display: flex;
      flex-direction: column;
      gap: 4px;
      max-width: 100%;
    }
    .msg-role {
      font-size: 11px;
      font-weight: 600;
      color: var(--fg-3);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .msg.user .msg-body {
      background: var(--bg-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 8px 11px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .msg.assistant .msg-body {
      padding: 2px 2px 4px;
      word-break: break-word;
    }
    .msg-body p { margin: 0 0 8px; }
    .msg-body p:last-child { margin-bottom: 0; }
    .msg-body ul, .msg-body ol { margin: 4px 0 8px; padding-left: 18px; }
    .msg-body li { margin: 2px 0; }
    .msg-body code {
      font-family: var(--mono);
      font-size: 12px;
      background: var(--bg-3);
      padding: 1px 4px;
      border-radius: 4px;
    }
    .msg-body pre {
      margin: 6px 0;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--bg-2);
      border: 1px solid var(--border);
      overflow-x: auto;
    }
    .msg-body pre code {
      background: transparent;
      padding: 0;
      font-size: 11.5px;
      line-height: 1.45;
      white-space: pre;
    }
    .msg-actions {
      display: flex;
      align-items: center;
      gap: 4px;
      margin-top: 2px;
    }

    details.activity {
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--bg-2);
      overflow: hidden;
    }
    details.activity summary {
      cursor: pointer;
      list-style: none;
      padding: 6px 9px;
      font-size: 11.5px;
      color: var(--fg-2);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      user-select: none;
    }
    details.activity summary::-webkit-details-marker { display: none; }
    .activity-title {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-family: var(--mono);
    }
    .activity-body {
      border-top: 1px solid var(--border-2);
      padding: 7px 9px;
      font-family: var(--mono);
      font-size: 11px;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 240px;
      overflow-y: auto;
      color: var(--fg-2);
    }
    .file-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
      padding: 6px 9px;
      border-top: 1px solid var(--border-2);
    }
    .file-chip {
      font-family: var(--mono);
      font-size: 11px;
      padding: 2px 7px;
      border-radius: 6px;
      background: var(--bg);
      border: 1px solid var(--border);
      color: var(--info);
      cursor: pointer;
    }
    .file-chip:hover { background: var(--bg-3); }

    #approvals {
      flex: 0 0 auto;
      display: none;
      flex-direction: column;
      gap: 6px;
      padding: 8px 10px;
      background: var(--warning-bg);
      border-top: 1px solid var(--warning-border);
    }
    #approvals.visible { display: flex; }
    .approval-card {
      display: flex;
      flex-direction: column;
      gap: 6px;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--bg);
      border: 1px solid var(--warning-border);
    }
    .approval-head {
      font-size: 12px;
      font-weight: 600;
      color: var(--warning);
    }
    .approval-detail {
      font-family: var(--mono);
      font-size: 11.5px;
      color: var(--fg);
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 90px;
      overflow-y: auto;
    }
    .approval-actions {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }

    footer {
      flex: 0 0 auto;
      padding: 8px 10px 10px;
      border-top: 1px solid var(--border);
      background: var(--bg-2);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .composer-row {
      display: flex;
      align-items: flex-end;
      gap: 6px;
    }
    #prompt-input {
      flex: 1 1 auto;
      min-height: 36px;
      max-height: 150px;
      resize: none;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--fg);
      font-family: inherit;
      font-size: 13px;
      line-height: 1.4;
      outline: none;
    }
    .composer-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 11px;
      color: var(--fg-3);
    }
    #toast {
      position: fixed;
      bottom: 66px;
      right: 14px;
      background: var(--fg);
      color: var(--bg);
      padding: 5px 10px;
      border-radius: 6px;
      font-size: 11.5px;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.18s ease;
    }
    #toast.visible { opacity: 0.92; }
  </style>
</head>
<body>
  <div id="shell">
    <header>
      <div class="bar-row">
        <span id="status-dot" class="status-dot" title="Connecting..."></span>
        <select id="thread-select" aria-label="Codex thread"></select>
        <button id="new-thread-btn" type="button" title="Start a new Codex thread">+ New</button>
        <button id="refresh-btn" type="button" title="Refresh threads, models, and usage">↻</button>
        <span id="usage-pill" class="pill" title="Codex usage">…</span>
      </div>
      <div class="bar-row">
        <select id="model-select" aria-label="Model"></select>
        <select id="effort-select" aria-label="Reasoning effort"></select>
        <select id="sandbox-select" aria-label="Sandbox mode">
          <option value="read-only">read-only</option>
          <option value="workspace-write" selected>workspace-write</option>
          <option value="danger-full-access">full-access</option>
        </select>
        <select id="approval-select" aria-label="Approval policy">
          <option value="on-request" selected>ask approvals</option>
          <option value="never">auto-approve</option>
          <option value="untrusted">untrusted only</option>
        </select>
      </div>
      <div class="cwd-row">
        <span class="cwd-label">cwd:</span>
        <input id="cwd-input" type="text" placeholder="/path/to/workspace" aria-label="Working directory" />
      </div>
    </header>

    <div id="error-banner" role="alert"></div>
    <main id="transcript"></main>
    <section id="approvals" aria-label="Pending approvals"></section>

    <footer>
      <div class="composer-row">
        <textarea id="prompt-input" rows="1" placeholder="Message Codex… (Enter to send, Shift+Enter for newline)"></textarea>
        <button id="send-btn" class="primary" type="button">Send</button>
        <button id="stop-btn" class="danger" type="button" hidden>Stop</button>
      </div>
      <div class="composer-meta">
        <span id="turn-status">Ready</span>
        <span id="account-label"></span>
      </div>
    </footer>
  </div>
  <div id="toast"></div>
  <script>${js}</script>
</body>
</html>`;

mkdirSync(path.join(__dirname, 'dist'), { recursive: true });
writeFileSync(path.join(__dirname, 'dist', 'app.html'), html, 'utf8');
console.log(`Built dist/app.html (${html.length} bytes)`);

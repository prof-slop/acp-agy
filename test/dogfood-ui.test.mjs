import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCliArgs, startDogfoodHost } from '../scripts/dogfood-ui.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DOGFOOD_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'dogfood-ui.mjs');

function isUnder(child, parent) {
  const a = realpathSync(child);
  const b = realpathSync(parent);
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

function makeAppBundle(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  const appHtmlPath = path.join(dir, 'app.html');
  writeFileSync(appHtmlPath, '<!DOCTYPE html><html><body><div id="root">hello</div></body></html>', 'utf8');
  return { dir, appHtmlPath };
}

async function callTool(host, name, args = {}) {
  const res = await fetch(`${host.url}/api/tools/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, arguments: args }),
  });
  assert.equal(res.status, 200, `tool call ${name} should succeed`);
  const data = await res.json();
  assert.notEqual(data.isError, true, `tool call ${name} should not error: ${JSON.stringify(data)}`);
  return data;
}

async function waitFor(predicate, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return predicate();
}

test('dogfood UI host serves host shell, app HTML with CSP, and proxies MCP tools/call', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-dogfood-test-'));
  const htmlPath = path.join(dir, 'app.html');
  writeFileSync(htmlPath, '<!DOCTYPE html><html><body><div id="root">hello</div></body></html>', 'utf8');

  const host = await startDogfoodHost({
    port: 0,
    cwd: dir,
    includeMock: true,
    enableSse: true,
    appHtmlPath: htmlPath,
  });

  try {
    const shellRes = await fetch(`${host.url}/`);
    assert.equal(shellRes.status, 200);
    const shellHtml = await shellRes.text();
    assert.match(shellHtml, /ACP-AGY Dogfood Host/);
    assert.match(shellHtml, /window\.__dogfoodHost/);

    const appRes = await fetch(`${host.url}/app.html`);
    assert.equal(appRes.status, 200);
    const csp = appRes.headers.get('content-security-policy') || '';
    assert.match(csp, /default-src 'none'/);
    assert.ok(host.sseOrigin && csp.includes(host.sseOrigin), 'CSP should allow SSE loopback origin');
    assert.ok(
      host.sseOrigin && csp.includes(`frame-src ${host.sseOrigin}`),
      'CSP should allow widget iframes from the SSE loopback origin',
    );
    const appHtml = await appRes.text();
    assert.match(appHtml, /<div id="root">hello<\/div>/);

    // #144: browsers request /favicon.ico; answer quietly instead of logging a 404.
    const faviconRes = await fetch(`${host.url}/favicon.ico`);
    assert.equal(faviconRes.status, 204);

    const healthRes = await fetch(`${host.url}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.ok(health.agents.some((a) => a.id === 'mock' && a.status === 'available'));

    const bootRes = await fetch(`${host.url}/api/tools/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'acp_bootstrap', arguments: {} }),
    });
    assert.equal(bootRes.status, 200);
    const boot = await bootRes.json();
    assert.equal(boot.structuredContent.prefs.agent, 'mock');
    assert.ok(boot.structuredContent.sse?.url?.startsWith(host.sseOrigin));

    // #157: the dogfood host wires the widget store into the SSE server, so
    // POST /widgets persists a widget and serves its sandboxed viewer.
    const sseToken = boot.structuredContent.sse.token;
    const widgetRes = await fetch(`${host.sseOrigin}/widgets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-ACP-Token': sseToken },
      body: JSON.stringify({ title: 'Dogfood widget', html: '<div>dogfood</div>' }),
    });
    assert.equal(widgetRes.status, 200, 'dogfood widget host must accept POST /widgets');
    const dogfoodWidgetId = (await widgetRes.json()).widget.id;
    assert.ok(dogfoodWidgetId);
    const viewerRes = await fetch(`${host.sseOrigin}/widget/${dogfoodWidgetId}?token=${sseToken}`);
    assert.equal(viewerRes.status, 200, 'dogfood widget host must serve the widget viewer');
    assert.match(viewerRes.headers.get('content-security-policy') || '', /frame-src 'none'/);
  } finally {
    const tempDataDir = host.dataDir;
    await host.close();
    assert.equal(existsSync(tempDataDir), false, 'ephemeral dogfood data dir should be cleaned up on close');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dogfood host emits live Antigravity light tokens, flush frame, and wrapping toolbar (#50)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-dogfood-theme-'));
  const htmlPath = path.join(dir, 'app.html');
  writeFileSync(htmlPath, '<!DOCTYPE html><html><body></body></html>', 'utf8');

  const host = await startDogfoodHost({
    port: 0,
    cwd: dir,
    includeMock: true,
    enableSse: false,
    appHtmlPath: htmlPath,
  });

  try {
    const shellRes = await fetch(`${host.url}/`);
    assert.equal(shellRes.status, 200);
    const shellHtml = await shellRes.text();

    // Antigravity Light sends pure white for both primary and secondary surfaces,
    // with much softer border tokens than the old hand-rolled palette.
    assert.match(shellHtml, /"--color-background-secondary":"#ffffff"/);
    assert.match(shellHtml, /"--color-border-primary":"rgba\(0, 0, 0, 0\.08\)"/);
    assert.match(shellHtml, /"--color-border-secondary":"rgba\(0, 0, 0, 0\.06\)"/);

    // The preview pane should mimic Antigravity's flush side pane, not a floating card.
    assert.match(shellHtml, /\.pane-frame-wrap \{[^}]*border-radius: 0;[^}]*box-shadow: none;[^}]*\}/);
    assert.match(shellHtml, /\.toolbar \{[^}]*flex-wrap: wrap;[^}]*\}/);
    assert.match(shellHtml, /\.toolbar-group \{[^}]*flex-wrap: wrap;[^}]*\}/);
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dogfood host seeds active-workspace.json so bootstrap is auto-synced to a conversation (#50)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-dogfood-workspace-'));
  const htmlPath = path.join(dir, 'app.html');
  writeFileSync(htmlPath, '<!DOCTYPE html><html><body></body></html>', 'utf8');

  const host = await startDogfoodHost({
    port: 0,
    cwd: dir,
    includeMock: true,
    enableSse: false,
    appHtmlPath: htmlPath,
  });

  try {
    const seededPath = path.join(host.dataDir, 'active-workspace.json');
    assert.equal(existsSync(seededPath), true, 'dogfood host should seed active-workspace.json');

    const bootRes = await fetch(`${host.url}/api/tools/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'acp_bootstrap', arguments: {} }),
    });
    assert.equal(bootRes.status, 200);
    const boot = await bootRes.json();
    assert.equal(boot.structuredContent.workspace.autoSynced, true);
    assert.equal(boot.structuredContent.workspace.conversationId, 'dogfood-conv-1');
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dogfood host defaults to an isolated temp workspace instead of the repo working tree (#72)', async () => {
  const app = makeAppBundle('acp-dogfood-iso-app-');
  const repoRelativeProbe = 'dogfood-isolation-probe.txt';
  const repoProbePath = path.join(process.cwd(), repoRelativeProbe);

  // No `cwd` option at all: the host must NOT fall back to process.cwd().
  const host = await startDogfoodHost({
    port: 0,
    includeMock: true,
    enableSse: false,
    appHtmlPath: app.appHtmlPath,
  });

  const workspace = host.cwd;
  try {
    assert.notEqual(workspace, process.cwd(), 'default workspace must not be the real repo working tree');
    assert.ok(
      isUnder(workspace, os.tmpdir()),
      `default workspace should live under ${os.tmpdir()}, got ${workspace}`,
    );
    assert.equal(existsSync(workspace), true, 'isolated temp workspace should exist while the host runs');

    // The host advertises the isolated workspace as its active workspace.
    const health = await (await fetch(`${host.url}/api/health`)).json();
    assert.equal(health.cwd, workspace);
    const seeded = JSON.parse(readFileSync(path.join(host.dataDir, 'active-workspace.json'), 'utf8'));
    assert.equal(seeded.cwd, workspace);
    assert.deepEqual(seeded.workspacePaths, [workspace]);

    // Writes inside the workspace land in the isolated temp dir, never in the repo.
    const created = await callTool(host, 'acp_session_create', { agentId: 'mock', cwd: workspace });
    const sessionId = created.structuredContent.session.sessionId;
    const target = path.join(workspace, 'src', 'demo.txt');
    await callTool(host, 'acp_prompt_send', { sessionId, text: `[write:${target}]` });
    const written = await waitFor(() => existsSync(target));
    assert.equal(written, true, 'write inside the isolated workspace should succeed');
    assert.equal(readFileSync(target, 'utf8'), 'written by mock agent\n');
    assert.equal(existsSync(repoProbePath), false, 'the real repo working tree must stay untouched');

    // A relative write (the [write:src/demo.txt] case from the issue) resolves against the
    // server process cwd, so it must be rejected instead of landing in the repo.
    await callTool(host, 'acp_prompt_send', { sessionId, text: `[write:${repoRelativeProbe}]` });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.equal(
      existsSync(repoProbePath),
      false,
      'relative writes must not mutate the real repo working tree',
    );
    await callTool(host, 'acp_prompt_cancel', { sessionId }).catch(() => {});
  } finally {
    await host.close();
    rmSync(repoProbePath, { force: true });
    rmSync(app.dir, { recursive: true, force: true });
  }

  assert.equal(existsSync(workspace), false, 'isolated temp workspace should be removed on close()');
});

test('dogfood host honors an explicit cwd and leaves it intact on close (#72)', async () => {
  const app = makeAppBundle('acp-dogfood-explicit-app-');
  const explicitDir = mkdtempSync(path.join(os.tmpdir(), 'acp-dogfood-explicit-'));

  const host = await startDogfoodHost({
    port: 0,
    cwd: explicitDir,
    includeMock: true,
    enableSse: false,
    appHtmlPath: app.appHtmlPath,
  });

  try {
    assert.equal(host.cwd, path.resolve(explicitDir), 'explicit cwd should be used as the workspace');
    assert.equal(existsSync(host.cwd), true);
  } finally {
    await host.close();
    rmSync(app.dir, { recursive: true, force: true });
  }

  assert.equal(existsSync(explicitDir), true, 'an explicit workspace must not be deleted on close()');
  rmSync(explicitDir, { recursive: true, force: true });
});

test('dogfood CLI leaves cwd unset unless --cwd is passed, and --help documents the temp default (#72)', () => {
  assert.equal(parseCliArgs([]).cwd, null, 'CLI must not default cwd to process.cwd()');
  assert.equal(parseCliArgs(['--port', '0', '--no-sse']).cwd, null);
  assert.equal(parseCliArgs(['--cwd', '/tmp/explicit-ws']).cwd, '/tmp/explicit-ws');

  const help = spawnSync(process.execPath, [DOGFOOD_SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, `--help should exit cleanly: ${help.stderr}`);
  assert.match(help.stdout, /--cwd <path>/);
  assert.match(help.stdout, /os\.tmpdir\(\)/, '--help should document the isolated temp workspace default');
  assert.doesNotMatch(help.stdout, /--cwd <path>\s+Initial workspace directory \(default: current directory\)/);
});

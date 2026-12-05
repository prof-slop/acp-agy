import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDogfoodHost } from '../scripts/dogfood-ui.mjs';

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
    const appHtml = await appRes.text();
    assert.match(appHtml, /<div id="root">hello<\/div>/);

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
  } finally {
    const tempDataDir = host.dataDir;
    await host.close();
    assert.equal(existsSync(tempDataDir), false, 'ephemeral dogfood data dir should be cleaned up on close');
    rmSync(dir, { recursive: true, force: true });
  }
});

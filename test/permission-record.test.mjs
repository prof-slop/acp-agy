import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';

// Minimal wired env: real stores + hub (which installs the #77 permission recorder on the bus).
function makeEnv() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'perm-record-'));
  const repo = path.join(dataDir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-a', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connectionFactory: () => {
      throw new Error('connections are not exercised by permission-record tests');
    },
  });
  const session = sessionStore.create({ cwd: repo, title: 'perm record test' });
  return { dataDir, eventBus, sessionStore, hub, sessionId: session.sessionId };
}

function collectEvents(bus, afterSeq) {
  return bus.poll(afterSeq, 50, 'perm-record-test').then((res) => res.events);
}

async function resolvedEvents(bus) {
  const res = await bus.poll(0, 50, 'perm-record-test');
  return res.events.filter((e) => e.type === 'permission/resolved').map((e) => e.payload);
}

function sessionItemEvents(bus) {
  return bus.poll(0, 50, 'perm-record-test').then((res) =>
    res.events.filter((e) => e.type === 'session/item' && e.payload?.item?.kind === 'permission').map((e) => e.payload),
  );
}

test('allow-once resolution records an inline permission transcript item (#77)', async () => {
  const env = makeEnv();
  try {
    const { permissionId } = env.eventBus.enqueuePermission({
      sessionId: env.sessionId,
      agentId: 'mock-a',
      title: 'Run npm test',
      kind: 'execute',
      options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
    });
    const before = env.eventBus.getSeq();
    const res = env.eventBus.respondPermission(permissionId, { outcome: 'selected', optionId: 'allow_once' });
    assert.equal(res.ok, true);

    // Backward-compatible permission/resolved shape is preserved, plus #77 metadata.
    const resolved = await resolvedEvents(env.eventBus);
    assert.equal(resolved.length, 1);
    assert.deepEqual(
      { permissionId: resolved[0].permissionId, sessionId: resolved[0].sessionId, outcome: resolved[0].outcome },
      { permissionId, sessionId: env.sessionId, outcome: { outcome: 'selected', optionId: 'allow_once' } },
    );
    assert.equal(resolved[0].title, 'Run npm test');
    assert.equal(resolved[0].kind, 'execute');
    assert.equal(resolved[0].decision, 'allowed');
    assert.equal(resolved[0].optionName, 'Allow once');
    assert.equal(resolved[0].optionKind, 'allow_once');

    // Live session/item emission and durable transcript persistence.
    const items = await sessionItemEvents(env.eventBus);
    assert.equal(items.length, 1);
    assert.equal(items[0].sessionId, env.sessionId);
    const item = items[0].item;
    assert.match(item.id, /^permrec_/);
    assert.equal(item.kind, 'permission');
    assert.equal(item.title, 'Run npm test');
    assert.equal(item.decision, 'allowed');
    assert.equal(item.optionName, 'Allow once');
    assert.equal(item.optionKind, 'allow_once');
    assert.equal(typeof item.ts, 'number');

    const transcript = env.sessionStore.readTranscript(env.sessionId).filter((i) => i.kind === 'permission');
    assert.equal(transcript.length, 1);
    assert.deepEqual(
      { ...transcript[0], ts: 0 },
      { ...item, ts: 0 },
    );

    const after = await collectEvents(env.eventBus, before);
    assert.ok(after.some((e) => e.type === 'session/item'));
  } finally {
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('allow-always, deny, and cancelled resolutions each record their decision (#77)', async () => {
  const env = makeEnv();
  try {
    const sid = env.sessionId;

    const always = env.eventBus.enqueuePermission({
      sessionId: sid,
      agentId: 'mock-a',
      title: 'Write .env',
      kind: 'edit',
      options: [{ optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' }],
    });
    env.eventBus.respondPermission(always.permissionId, { outcome: 'selected', optionId: 'allow_always' });

    const deny = env.eventBus.enqueuePermission({
      sessionId: sid,
      agentId: 'mock-a',
      title: 'rm -rf build',
      kind: 'execute',
      options: [{ optionId: 'reject_once', name: 'Deny', kind: 'reject_once' }],
    });
    env.eventBus.respondPermission(deny.permissionId, { outcome: 'selected', optionId: 'reject_once' });

    const cancel = env.eventBus.enqueuePermission({
      sessionId: sid,
      agentId: 'mock-a',
      title: 'Run deploy',
      kind: 'execute',
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    });
    env.eventBus.respondPermission(cancel.permissionId, { outcome: 'cancelled' });

    const wipe = env.eventBus.enqueuePermission({
      sessionId: sid,
      agentId: 'mock-a',
      title: 'Run tests after crash',
      kind: 'execute',
      options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    });
    env.eventBus.cancelSessionPermissions(sid, 'agent exited');

    const transcript = env.sessionStore.readTranscript(sid).filter((i) => i.kind === 'permission');
    assert.deepEqual(
      transcript.map((i) => [i.title, i.decision, i.optionKind]),
      [
        ['Write .env', 'allowed', 'allow_always'],
        ['rm -rf build', 'denied', 'reject_once'],
        ['Run deploy', 'cancelled', null],
        ['Run tests after crash', 'cancelled', null],
      ],
    );
    for (const item of transcript) assert.match(item.id, /^permrec_/);
    const cancelled = transcript.find((i) => i.title === 'Run deploy');
    assert.equal(cancelled.optionName, null);
    assert.ok(await wipe.promise.then((o) => o.outcome === 'cancelled'));

    const items = await sessionItemEvents(env.eventBus);
    assert.equal(items.length, 4);
    assert.deepEqual(
      items.map((p) => p.item.decision),
      ['allowed', 'denied', 'cancelled', 'cancelled'],
    );
  } finally {
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('recording is disabled when no hub wires a recorder (bus-only callers unaffected) (#77)', async () => {
  const bus = createEventBus({ maxEvents: 50 });
  const { permissionId } = bus.enqueuePermission({
    sessionId: 's1',
    agentId: 'claude',
    title: 'Run test',
    options: [{ optionId: 'allow_once', name: 'Allow' }],
  });
  bus.respondPermission(permissionId, { outcome: 'selected', optionId: 'allow_once' });
  const items = await sessionItemEvents(bus);
  assert.equal(items.length, 0);
  const resolved = await resolvedEvents(bus);
  // Metadata is still carried on the event; only the store persistence is hub-wired.
  assert.equal(resolved[0].decision, 'allowed');
});

async function bundleCjs(contents) {
  const { build } = await import('esbuild');
  const out = await build({
    stdin: { contents, resolveDir: path.resolve('src/ui'), loader: 'tsx' },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    write: false,
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  return mod.exports;
}

async function makeTranscriptRenderer() {
  const { render } = await bundleCjs(
    `import { createElement } from 'react';
     import { renderToStaticMarkup } from 'react-dom/server';
     import { Transcript } from './components/Transcript';
     export const render = (items) => renderToStaticMarkup(createElement(Transcript, { items, activeAgentName: 'Mock Agent' }));`,
  );
  return render;
}

test('Transcript renders compact one-line permission records (#77)', async () => {
  const render = await makeTranscriptRenderer();
  const items = [
    { id: 'u1', kind: 'user', text: 'go' },
    {
      id: 'permrec_1',
      kind: 'permission',
      title: 'Run npm test',
      decision: 'allowed',
      optionName: 'Allow once',
      optionKind: 'allow_once',
      ts: 1,
    },
    {
      id: 'permrec_2',
      kind: 'permission',
      title: 'Write .env',
      decision: 'allowed',
      optionName: 'Always allow',
      optionKind: 'allow_always',
      ts: 2,
    },
    {
      id: 'permrec_3',
      kind: 'permission',
      title: 'rm -rf build',
      decision: 'denied',
      optionName: 'Deny',
      optionKind: 'reject_once',
      ts: 3,
    },
    { id: 'permrec_4', kind: 'permission', title: 'Run deploy', decision: 'cancelled', ts: 4 },
  ];
  const html = render(items);
  assert.match(html, /class="perm-record allowed"[^>]*>/);
  assert.match(html, /class="perm-record-glyph"[^>]*>✓<\/span><span class="perm-record-text">Allowed once: Run npm test</);
  assert.match(html, />Allowed always: Write \.env</);
  assert.match(html, /class="perm-record"[^>]*>/);
  assert.match(html, />✗<\/span><span class="perm-record-text">Denied: rm -rf build</);
  assert.match(html, />✗<\/span><span class="perm-record-text">Cancelled: Run deploy</);
});

test('permission record CSS stays neutral monochrome and compact (#77)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const recordRule = css.match(/\.perm-record \{[^}]*\}/)?.[0] || '';
  assert.ok(recordRule, '.perm-record rule must exist');
  assert.match(recordRule, /var\(--surface-subtle\)/);
  assert.match(recordRule, /var\(--border-subtle\)/);
  assert.match(recordRule, /var\(--fg-2\)/);
  const glyphRule = css.match(/\.perm-record-glyph \{[^}]*\}/)?.[0] || '';
  assert.match(glyphRule, /var\(--danger\)/);
  const allowedRule = css.match(/\.perm-record\.allowed \.perm-record-glyph \{[^}]*\}/)?.[0] || '';
  assert.match(allowedRule, /var\(--success\)/);

  // CRITICAL: no amber warning tokens or bright blue accent in any .perm-* rule.
  const permRules = css.match(/\.perm-[^{]*\{[^}]*\}/g) || [];
  for (const rule of permRules) {
    for (const banned of ['var(--warning)', 'var(--warning-bg)', 'var(--warning-border)', 'var(--accent)']) {
      assert.ok(!rule.includes(banned), `permission rule must not use ${banned}: ${rule}`);
    }
  }
});

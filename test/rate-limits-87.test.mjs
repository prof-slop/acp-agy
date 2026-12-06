import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeClaudeRateLimit,
  normalizeCodexRateLimit,
  readCodexRateLimits,
  sanitizeRateLimits,
} from '../src/server/rate-limits.mjs';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';

test('#87 normalizeClaudeRateLimit parses unifiedWindows and top-level fallbacks', () => {
  const livePayload = {
    status: 'allowed',
    resetsAt: 1796572800,
    rateLimitType: 'five_hour',
    overageStatus: 'rejected',
    isUsingOverage: false,
    unifiedWindows: {
      seven_day: { utilization: 0.2, resetsAt: 1796857200, status: 'allowed' },
      five_hour: { utilization: 0.26, resetsAt: 1796572800, status: 'allowed' },
    },
  };
  const parsed = normalizeClaudeRateLimit(livePayload, { now: () => 123456 });
  assert.deepEqual(parsed, {
    source: 'claude',
    status: 'allowed',
    primaryId: 'five_hour',
    planType: null,
    updatedAt: 123456,
    windows: [
      { id: 'five_hour', label: '5-hour', percent: 26, resetsAt: 1796572800, status: 'allowed' },
      { id: 'seven_day', label: '7-day', percent: 20, resetsAt: 1796857200, status: 'allowed' },
    ],
  });

  // Fallback when unifiedWindows is absent but top-level utilization or rejected status exists.
  const fallback = normalizeClaudeRateLimit(
    { status: 'allowed_warning', rateLimitType: 'seven_day_sonnet', utilization: 0.88, resetsAt: 1796900000 },
    { now: () => 999 },
  );
  assert.deepEqual(fallback, {
    source: 'claude',
    status: 'allowed_warning',
    primaryId: 'seven_day_sonnet',
    planType: null,
    updatedAt: 999,
    windows: [
      { id: 'seven_day_sonnet', label: '7-day · Sonnet', percent: 88, resetsAt: 1796900000, status: 'allowed_warning' },
    ],
  });

  const rejected = normalizeClaudeRateLimit(
    { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1796572800 },
    { now: () => 555 },
  );
  assert.equal(rejected.windows[0].percent, 100);
  assert.equal(rejected.status, 'rejected');

  assert.equal(normalizeClaudeRateLimit(null), null);
  assert.equal(normalizeClaudeRateLimit({ status: 'allowed' }), null);
});

test('#87 normalizeCodexRateLimit and readCodexRateLimits extract primary/secondary windows from rollout JSONL', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'codex-rl-87-'));
  try {
    const dir = path.join(tmp, 'sessions', '2026', '12', '06');
    mkdirSync(dir, { recursive: true });
    const sessionFile = path.join(dir, 'rollout-2026-12-06T12-00-00-thread-abc.jsonl');
    writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'thread-abc' } }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'token_count',
            rate_limits: {
              limit_id: 'codex',
              primary: { used_percent: 34.4, window_minutes: 300, resets_at: 1796600000 },
              secondary: { used_percent: 82.6, window_minutes: 10080, resets_at: 1797000000 },
              plan_type: 'plus',
            },
          },
        }),
      ].join('\n') + '\n',
    );

    const read = readCodexRateLimits({ codexHome: tmp, acpSessionId: 'thread-abc', now: () => 42 });
    assert.deepEqual(read, {
      source: 'codex',
      status: 'allowed_warning',
      primaryId: 'primary',
      planType: 'plus',
      updatedAt: 42,
      windows: [
        { id: 'primary', label: '5-hour', percent: 34, resetsAt: 1796600000, status: 'allowed' },
        { id: 'secondary', label: '7-day', percent: 83, resetsAt: 1797000000, status: 'allowed_warning' },
      ],
    });

    // Empty / missing dir returns null cleanly.
    assert.equal(readCodexRateLimits({ codexHome: path.join(tmp, 'missing') }), null);
    assert.equal(normalizeCodexRateLimit({}), null);
    assert.deepEqual(sanitizeRateLimits(read), read);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('#87 hub preserves Claude _claude/rateLimit across subsequent usage_updates and hydrates Codex rollout limits', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'hub-rl-87-'));
  const codexHome = mkdtempSync(path.join(os.tmpdir(), 'hub-codex-87-'));
  const workDir = mkdtempSync(path.join(os.tmpdir(), 'hub-cwd-87-'));
  const emitters = new Map();
  let nextAcp = 1;

  try {
    // Seed a Codex rollout file with live rate limits.
    const codexDay = path.join(codexHome, 'sessions', '2026', '12', '06');
    mkdirSync(codexDay, { recursive: true });
    writeFileSync(
      path.join(codexDay, 'rollout-2026-12-06T12-00-00-acp-codex-1.jsonl'),
      JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: {
            primary: { used_percent: 15, window_minutes: 43200, resets_at: 1798204067 },
            secondary: null,
            plan_type: 'free',
          },
        },
      }) + '\n',
    );

    const prefsStore = createPrefsStore(dataDir);
    const workspaceStore = createWorkspaceStore(dataDir, prefsStore, workDir);
    const sessionStore = createSessionStore(dataDir);
    const eventBus = createEventBus();
    const agentRegistry = createAgentRegistry({ pluginRoot: process.cwd(), dataDir });

    const hub = createAcpHub({
      prefsStore,
      workspaceStore,
      sessionStore,
      agentRegistry,
      eventBus,
      dataDir,
      codexHome,
      connectionFactory: ({ agent, onSessionUpdate }) => ({
        agent,
        getStatus() { return { state: 'ready' }; },
        async createSession({ localSessionId }) {
          const acpSessionId = `acp-${agent.id}-${nextAcp++}`;
          emitters.set(acpSessionId, (update) => onSessionUpdate?.({ localSessionId, agentId: agent.id, update }));
          return { acpSessionId, models: [], modes: [], configOptions: [], currentModeId: 'auto', currentModelId: null };
        },
        async loadSession({ acpSessionId, localSessionId }) {
          emitters.set(acpSessionId, (update) => onSessionUpdate?.({ localSessionId, agentId: agent.id, update }));
          return { acpSessionId, models: [], modes: [], configOptions: [], currentModeId: 'auto', currentModelId: null };
        },
        async setSessionMode() {},
        async setSessionModel() {},
        async setSessionConfigOption() { return { configOptions: [] }; },
        async prompt() { return { stopReason: 'end_turn' }; },
        async cancel() {},
        async closeSession() {},
        async close() {},
      }),
    });

    try {
      // 1. Claude session receives rateLimit on first usage_update, then cost-only usage_update without rateLimit.
      const claudeSess = await hub.createSession({ agentId: 'claude', cwd: workDir });
      const emitClaude = emitters.get(claudeSess.session.acpSessionId);
      assert.ok(emitClaude);

      emitClaude({
        sessionUpdate: 'usage_update',
        used: 22902,
        size: 1000000,
        _meta: {
          '_claude/rateLimit': {
            status: 'allowed',
            rateLimitType: 'five_hour',
            resetsAt: 1796572800,
            unifiedWindows: {
              five_hour: { utilization: 0.26, resetsAt: 1796572800, status: 'allowed' },
              seven_day: { utilization: 0.2, resetsAt: 1796857200, status: 'allowed' },
            },
          },
        },
      });

      // Second usage_update at turn result omits _claude/rateLimit (real Claude ACP behavior).
      emitClaude({
        sessionUpdate: 'usage_update',
        used: 22902,
        size: 1000000,
        cost: { amount: 0.0023, currency: 'USD' },
        _meta: { '_claude/origin': { kind: 'human' } },
      });

      const savedClaude = sessionStore.get(claudeSess.session.sessionId);
      assert.equal(savedClaude.usage.used, 22902);
      assert.equal(savedClaude.usage.costAmount, 0.0023);
      assert.equal(savedClaude.usage.rateLimits.source, 'claude');
      assert.equal(savedClaude.usage.rateLimits.windows[0].percent, 26);
      assert.equal(savedClaude.usage.rateLimits.windows[1].percent, 20);

      // #104: rate-limit-only usage_update (no used/size/cost) with snake_case fields is captured
      // and preserves existing context/cost.
      emitClaude({
        sessionUpdate: 'usage_update',
        _meta: {
          '_claude/rateLimit': {
            status: 'allowed_warning',
            rate_limit_type: 'five_hour',
            resets_at: 1796572999,
            unified_windows: {
              five_hour: { utilization: 0.84, resets_at: 1796572999, status: 'allowed_warning' },
              seven_day: { utilization: 0.31, resets_at: 1796857200, status: 'allowed' },
            },
          },
        },
      });
      const afterRateLimitOnly = sessionStore.get(claudeSess.session.sessionId);
      assert.equal(afterRateLimitOnly.usage.used, 22902);
      assert.equal(afterRateLimitOnly.usage.size, 1000000);
      assert.equal(afterRateLimitOnly.usage.costAmount, 0.0023);
      assert.equal(afterRateLimitOnly.usage.costCurrency, 'USD');
      assert.equal(afterRateLimitOnly.usage.rateLimits.status, 'allowed_warning');
      assert.equal(afterRateLimitOnly.usage.rateLimits.windows[0].percent, 84);
      assert.equal(afterRateLimitOnly.usage.rateLimits.windows[1].percent, 31);

      // Subsequent context/cost-only usage_update preserves the updated Claude rateLimits.
      emitClaude({
        sessionUpdate: 'usage_update',
        used: 30000,
        size: 1000000,
        cost: { amount: 0.0051, currency: 'USD' },
      });
      const afterContextOnly = sessionStore.get(claudeSess.session.sessionId);
      assert.equal(afterContextOnly.usage.used, 30000);
      assert.equal(afterContextOnly.usage.costAmount, 0.0051);
      assert.equal(afterContextOnly.usage.rateLimits.windows[0].percent, 84);

      // 2. Codex session hydrates rateLimits from local rollout logs on bootstrap and usage_update.
      const codexSess = await hub.createSession({ agentId: 'codex', cwd: workDir });
      const boot = hub.bootstrap({ cwd: workDir });
      const bootCodex = boot.sessions.find((s) => s.sessionId === codexSess.session.sessionId);
      assert.equal(bootCodex.usage?.rateLimits?.source, 'codex');
      assert.equal(bootCodex.usage?.rateLimits?.windows[0].percent, 15);
      assert.equal(bootCodex.usage?.rateLimits?.windows[0].label, '30-day');
      assert.equal(bootCodex.usage?.rateLimits?.planType, 'free');

      // Codex usage_update preserves/refreshes rateLimits alongside context tokens.
      const emitCodex = emitters.get(codexSess.session.acpSessionId);
      emitCodex({ sessionUpdate: 'usage_update', used: 16439, size: 258400 });
      const savedCodex = sessionStore.get(codexSess.session.sessionId);
      assert.equal(savedCodex.usage.used, 16439);
      assert.equal(savedCodex.usage.size, 258400);
      assert.equal(savedCodex.usage.rateLimits?.source, 'codex');
      assert.equal(savedCodex.usage.rateLimits?.windows[0].percent, 15);
    } finally {
      await hub.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(codexHome, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

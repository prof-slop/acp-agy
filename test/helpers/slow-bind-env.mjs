// Shared hub environment with a fake, slow ACP connection (#82, #85).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../../src/server/stores.mjs';
import { createAgentRegistry } from '../../src/server/agent-registry.mjs';
import { createEventBus } from '../../src/server/event-bus.mjs';
import { createAcpHub } from '../../src/server/acp-hub.mjs';

export function makeSlowBindEnv({ loadDelayMs = 450, failStart = false } = {}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-82-'));
  const repo = path.join(dataDir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [
        { id: 'slow-agent', name: 'Slow Agent', command: process.execPath, args: ['-e', 'process.exit(0)'] },
      ],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'slow-agent', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();

  const stats = { loadCalls: 0, createCalls: 0, ensureStartedCalls: 0 };
  const connectionFactory = (opts) => {
    const sessionMeta = new Map();
    let seq = 0;
    let state = 'idle';
    let lastError = null;
    return {
      sessionMeta,
      getStatus: () => ({ agentId: opts.agent.id, state, pid: 1234, lastError }),
      getCapabilities: () => ({ loadSession: true, sessionCapabilities: {} }),
      ensureStarted: async () => {
        stats.ensureStartedCalls += 1;
        if (failStart) {
          await new Promise((r) => setTimeout(r, loadDelayMs));
          state = 'error';
          lastError = 'Auth expired on background bind';
          throw new Error(lastError);
        }
        state = 'ready';
        return { agentInfo: { name: 'Slow Agent' }, agentCapabilities: { loadSession: true } };
      },
      createSession: async ({ modelId } = {}) => {
        stats.createCalls += 1;
        await new Promise((r) => setTimeout(r, loadDelayMs));
        if (failStart) {
          state = 'error';
          lastError = 'Auth expired on background bind';
          throw new Error(lastError);
        }
        state = 'ready';
        const acpSessionId = `acp_slow_${++seq}`;
        const meta = {
          currentModeId: 'ask',
          currentModelId: modelId || 'm1',
          models: [{ id: 'm1', name: 'M1' }],
          modes: [{ id: 'ask', name: 'Ask' }],
          configOptions: [],
          effort: null,
        };
        sessionMeta.set(acpSessionId, meta);
        return { acpSessionId, ...meta };
      },
      loadSession: async ({ acpSessionId }) => {
        stats.loadCalls += 1;
        await new Promise((r) => setTimeout(r, loadDelayMs));
        state = 'ready';
        const meta = {
          currentModeId: 'ask',
          currentModelId: 'm1',
          models: [{ id: 'm1', name: 'M1' }],
          modes: [{ id: 'ask', name: 'Ask' }],
          configOptions: [],
          effort: null,
        };
        sessionMeta.set(acpSessionId, meta);
        return { acpSessionId, ...meta };
      },
      setMode: async () => ({ ok: true }),
      setModel: async () => ({ ok: true }),
      setConfigOption: async () => ({ configOptions: [] }),
      sendPrompt: async () => ({ stopReason: 'end_turn' }),
      close: () => {},
    };
  };

  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connectionFactory,
  });

  return {
    dataDir,
    repo,
    sessionStore,
    eventBus,
    hub,
    stats,
    cleanup: async () => {
      await hub.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

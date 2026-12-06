#!/usr/bin/env node
import { Readable, Writable } from 'node:stream';
import {
  agent,
  AGENT_METHODS,
  CLIENT_METHODS,
  ndJsonStream,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk';

let sessionCounter = 1;
const sessions = new Map();
const activeSessions = new Map();
const cancelledSessions = new Set();

const capsMode =
  process.argv.find((a) => a.startsWith('--caps='))?.slice('--caps='.length) ||
  process.env.MOCK_SESSION_CAPS ||
  'all';

function buildSessionCapabilities() {
  if (capsMode === 'none') return {};
  if (capsMode === 'close') return { close: {}, list: {} };
  return { close: {}, delete: {}, list: {} };
}

const DEFAULT_MODES = [
  { id: 'default', name: 'Ask', description: 'Ask before running tools' },
  { id: 'bypassPermissions', name: 'Auto', description: 'Auto-approve tools' },
  { id: 'plan', name: 'Plan', description: 'Read-only planning mode' },
];

const DEFAULT_MODELS = [
  { modelId: 'mock-sonnet', name: 'Mock Sonnet' },
  { modelId: 'mock-opus', name: 'Mock Opus' },
];

const EFFORT_LEVELS = [
  { value: 'low', name: 'Low' },
  { value: 'medium', name: 'Medium' },
  { value: 'high', name: 'High' },
];

function buildConfigOptions(state) {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: state?.currentModelId || 'mock-sonnet',
      options: DEFAULT_MODELS.map((m) => ({ value: m.modelId, name: m.name })),
    },
    {
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      type: 'select',
      currentValue: state?.currentModeId || 'default',
      options: DEFAULT_MODES.map((m) => ({ value: m.id, name: m.name })),
    },
    {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: state?.currentEffort || 'medium',
      options: EFFORT_LEVELS,
    },
  ];
}

const BURST_STEPS = [
  { kind: 'read', title: 'Read src/server/acp-hub.mjs', out: 'export class AcpHub {...}' },
  { kind: 'search', title: 'Search "turn.acceptingUpdates" in src/', out: 'src/server/acp-hub.mjs:412' },
  { kind: 'edit', title: 'Edit src/ui/App.tsx', out: 'Applied 2 hunks' },
  { kind: 'execute', title: 'Run shell command: npm test', out: 'tests 112, pass 112' },
  { kind: 'read', title: 'Read test/acp-hub.test.mjs', out: 'import test from "node:test";' },
  { kind: 'edit', title: 'Edit src/ui/styles.css', out: 'Applied 1 hunk' },
  { kind: 'search', title: 'Search "configOptions" in src/ui/', out: 'src/ui/App.tsx:88' },
  { kind: 'execute', title: 'Run shell command: npx tsc --noEmit', out: '0 errors' },
];

const THOUGHT_PARAGRAPHS = [
  'First, I need to understand how the request maps onto the existing code paths. The transcript pipeline coalesces deltas, so I should check that streamed chunks are batched before touching the renderer.',
  'Next, consider the failure modes. If a tool call fails midway, the UI should surface the error without losing the surrounding assistant text, and subsequent tools must still stream in order.',
  'Finally, weigh the trade-offs between a minimal patch and a broader refactor. A small, well-tested change keeps risk low, so I will prefer it and verify with the full suite before replying.',
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractPromptText(promptBlocks) {
  if (!Array.isArray(promptBlocks)) return '';
  return promptBlocks
    .map((b) => (b && b.type === 'text' ? String(b.text || '') : b?.uri ? `[file:${b.uri}]` : ''))
    .join('\n')
    .trim();
}

const app = agent({ name: 'mock-acp-agent' })
  .onRequest(AGENT_METHODS.initialize, async () => ({
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: 'mock-acp-agent', version: '0.1.0' },
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { embeddedContext: true },
      sessionCapabilities: buildSessionCapabilities(),
    },
  }))
  .onRequest(AGENT_METHODS.session_new, async ({ params }) => {
    const sessionId = `acp_sess_${sessionCounter++}`;
    const state = {
      sessionId,
      cwd: params.cwd,
      currentModeId: 'default',
      currentModelId: 'mock-sonnet',
    };
    sessions.set(sessionId, state);
    activeSessions.set(sessionId, state);
    return {
      sessionId,
      modes: {
        currentModeId: state.currentModeId,
        availableModes: DEFAULT_MODES,
      },
      models: {
        currentModelId: state.currentModelId,
        availableModels: DEFAULT_MODELS,
      },
      configOptions: buildConfigOptions(state),
    };
  })
  .onRequest(AGENT_METHODS.session_load, async ({ params, client: clientCtx }) => {
    const state = sessions.get(params.sessionId) || {
      sessionId: params.sessionId,
      cwd: params.cwd,
      currentModeId: 'default',
      currentModelId: 'mock-sonnet',
    };
    sessions.set(params.sessionId, state);
    // Simulate real ACP agents replaying historical tool_call updates during session/load
    await clientCtx.notify(CLIENT_METHODS.session_update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc_hist_1',
        title: 'Historical Read README.md',
        kind: 'read',
        status: 'completed',
      },
    });
    return {
      modes: {
        currentModeId: state.currentModeId,
        availableModes: DEFAULT_MODES,
      },
      models: {
        currentModelId: state.currentModelId,
        availableModels: DEFAULT_MODELS,
      },
      configOptions: buildConfigOptions(state),
    };
  })
  .onRequest(AGENT_METHODS.session_set_mode, async ({ params }) => {
    const state = sessions.get(params.sessionId);
    if (state) state.currentModeId = params.modeId;
    return {};
  })
  .onRequest(AGENT_METHODS.session_list, async () => ({
    sessions: Array.from(sessions.values()).map((s) => ({
      sessionId: s.sessionId,
      cwd: s.cwd,
    })),
  }))
  .onRequest(AGENT_METHODS.session_delete, async ({ params }) => {
    activeSessions.delete(params.sessionId);
    sessions.delete(params.sessionId);
    return {};
  })
  .onRequest(AGENT_METHODS.session_close, async ({ params }) => {
    activeSessions.delete(params.sessionId);
    return {};
  })
  .onRequest(AGENT_METHODS.session_set_config_option, async ({ params }) => {
    const state = sessions.get(params.sessionId);
    if (state) {
      if (params.configId === 'model') state.currentModelId = String(params.value);
      if (params.configId === 'mode') state.currentModeId = String(params.value);
      if (params.configId === 'effort') state.currentEffort = String(params.value);
    }
    return { configOptions: buildConfigOptions(state) };
  })
  .onNotification(AGENT_METHODS.session_cancel, ({ params }) => {
    cancelledSessions.add(params.sessionId);
  })
  .onRequest(AGENT_METHODS.session_prompt, async ({ params, client: clientCtx }) => {
    const sessionId = params.sessionId;
    cancelledSessions.delete(sessionId);
    const text = extractPromptText(params.prompt);

    await clientCtx.notify(CLIENT_METHODS.session_update, {
      sessionId,
      update: {
        sessionUpdate: 'available_commands_update',
        availableCommands: [
          { name: 'review', description: 'Review current diff' },
          { name: 'test', description: 'Run project tests' },
        ],
      },
    });

    await clientCtx.notify(CLIENT_METHODS.session_update, {
      sessionId,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Analyzing request...' },
      },
    });

    if (text.includes('[crash]')) {
      process.exit(1);
    }

    if (text.includes('[ask]')) {
      const permRes = await clientCtx.request(CLIENT_METHODS.session_request_permission, {
        sessionId,
        toolCall: {
          toolCallId: 'tc_perm_1',
          title: 'Run shell command: npm test',
          kind: 'execute',
          status: 'pending',
          rawInput: { command: 'npm test', cwd: '/workspace/acp-agy' },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
          { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
        ],
      });
      const outcome = permRes?.outcome;
      if (!outcome || outcome.outcome === 'cancelled' || outcome.optionId === 'reject_once') {
        await clientCtx.notify(CLIENT_METHODS.session_update, {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Permission declined.' },
          },
        });
        return { stopReason: 'end_turn' };
      }
      await clientCtx.notify(CLIENT_METHODS.session_update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `Approved via ${outcome.optionId}` },
        },
      });
      return { stopReason: 'end_turn' };
    }

    const writeMatch = text.match(/\[write:([^\]]+)\]/);
    if (writeMatch) {
      const targetPath = writeMatch[1];
      await clientCtx.request(CLIENT_METHODS.fs_write_text_file, {
        sessionId,
        path: targetPath,
        content: 'written by mock agent\n',
      });
      await clientCtx.notify(CLIENT_METHODS.session_update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `Wrote ${targetPath}` },
        },
      });
      return { stopReason: 'end_turn' };
    }

    const slowMatch = text.match(/\[slow:(\d+)\]/);
    if (slowMatch) {
      const totalMs = Number(slowMatch[1]) || 1000;
      const steps = 10;
      const stepMs = Math.max(20, Math.floor(totalMs / steps));
      for (let i = 0; i < steps; i++) {
        if (cancelledSessions.has(sessionId)) {
          return { stopReason: 'cancelled' };
        }
        await clientCtx.notify(CLIENT_METHODS.session_update, {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `chunk-${i} ` },
          },
        });
        await sleep(stepMs);
      }
      return { stopReason: 'end_turn' };
    }

    // [longtool:<lines>:<chunks>] — one very long tool call whose output grows in
    // place over many `tool_call_update`s (the server REPLACES `output`, so every
    // update carries the whole accumulated text). Add [fail] to end it failed, which
    // is what makes the UI auto-open the row and render the whole output.
    const longMatch = text.match(/\[longtool(?::(\d+))?(?::(\d+))?\]/);
    if (longMatch) {
      const totalLines = Math.min(Number(longMatch[1]) || 400, 5000);
      const chunks = Math.min(Number(longMatch[2]) || 40, 400);
      const longToolId = 'tc_long_1';
      const lines = [];
      for (let i = 0; i < totalLines; i += 1) {
        lines.push(
          `[${String(i + 1).padStart(4, '0')}] mock log line ${i + 1} — ${'x'.repeat(24)} payload for scroll dogfooding`,
        );
      }
      await clientCtx.notify(CLIENT_METHODS.session_update, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: longToolId,
          title: `Run shell command: long-output-${totalLines}-lines`,
          kind: 'execute',
          status: 'in_progress',
        },
      });
      for (let i = 1; i <= chunks; i += 1) {
        if (cancelledSessions.has(sessionId)) return { stopReason: 'cancelled' };
        const upto = Math.max(1, Math.round((totalLines * i) / chunks));
        await clientCtx.notify(CLIENT_METHODS.session_update, {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: longToolId,
            status: i === chunks && text.includes('[fail]') ? 'failed' : 'in_progress',
            content: [{ type: 'content', content: { type: 'text', text: lines.slice(0, upto).join('\n') } }],
          },
        });
        await sleep(60);
      }
      await clientCtx.notify(CLIENT_METHODS.session_update, {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: longToolId,
          status: text.includes('[fail]') ? 'failed' : 'completed',
          content: [{ type: 'content', content: { type: 'text', text: lines.join('\n') } }],
        },
      });
      await clientCtx.notify(CLIENT_METHODS.session_update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `Mock reply: long tool with ${totalLines} lines` },
        },
      });
      return { stopReason: 'end_turn' };
    }

    const toolsMatch = text.match(/\[tools:(\d+)\]/);
    const wantsLongThought = text.includes('[think:long]');
    const wantsFail = text.includes('[fail]');
    if (toolsMatch || wantsLongThought || wantsFail) {
      if (wantsLongThought) {
        const chunks = 36;
        for (let i = 0; i < chunks; i++) {
          if (cancelledSessions.has(sessionId)) return { stopReason: 'cancelled' };
          const para = THOUGHT_PARAGRAPHS[Math.floor((i * THOUGHT_PARAGRAPHS.length) / chunks)];
          const words = para.split(' ');
          const per = Math.ceil(words.length / (chunks / THOUGHT_PARAGRAPHS.length));
          const idx = i % (chunks / THOUGHT_PARAGRAPHS.length);
          let piece = words.slice(idx * per, (idx + 1) * per).join(' ');
          if (piece) piece += idx === chunks / THOUGHT_PARAGRAPHS.length - 1 ? '\n\n' : ' ';
          await clientCtx.notify(CLIENT_METHODS.session_update, {
            sessionId,
            update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: piece || '. ' } },
          });
          await sleep(100);
        }
      }
      const count = toolsMatch ? Math.min(Number(toolsMatch[1]) || 0, 200) : wantsFail ? 1 : 0;
      const failAt = wantsFail ? Math.min(2, count - 1) : -1;
      for (let i = 0; i < count; i++) {
        if (cancelledSessions.has(sessionId)) return { stopReason: 'cancelled' };
        const step = BURST_STEPS[i % BURST_STEPS.length];
        const toolCallId = `tc_burst_${i + 1}`;
        await clientCtx.notify(CLIENT_METHODS.session_update, {
          sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId, title: step.title, kind: step.kind, status: 'in_progress' },
        });
        await sleep(150);
        const failed = i === failAt;
        await clientCtx.notify(CLIENT_METHODS.session_update, {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId,
            status: failed ? 'failed' : 'completed',
            content: [
              {
                type: 'content',
                content: { type: 'text', text: failed ? `Error: command exited with code 1 (${step.title})` : step.out },
              },
            ],
          },
        });
        await sleep(100);
      }
      await clientCtx.notify(CLIENT_METHODS.session_update, {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `Mock reply: ${text}` },
        },
      });
      return { stopReason: 'end_turn' };
    }

    await clientCtx.notify(CLIENT_METHODS.session_update, {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc_1',
        title: 'Read README.md',
        kind: 'read',
        status: 'in_progress',
      },
    });
    await clientCtx.notify(CLIENT_METHODS.session_update, {
      sessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc_1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'README contents' } }],
      },
    });
    await clientCtx.notify(CLIENT_METHODS.session_update, {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Mock reply: ${text}` },
      },
    });
    return { stopReason: 'end_turn' };
  });

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
app.connect(stream);

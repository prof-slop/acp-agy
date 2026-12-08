#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AcpConnection, applyEffortToSession, normalizeModelSelection } from '../src/server/acp-connection.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import {
  makeHeadlessTitle,
  resolveLocalSessionReadOnly,
  writeHeadlessRunDrop,
} from '../src/server/headless-runs.mjs';
import { buildResumeCommand } from '../src/server/resume-command.mjs';

export { buildResumeCommand };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function defaultDataDir() {
  return (
    process.env.ACP_AGY_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'acp-agy')
  );
}

export function parseRunArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  const out = {
    command: 'run',
    agent: process.env.ACP_AGENT || 'claude',
    agentExplicit: false,
    model: null,
    effort: null,
    mode: 'auto',
    cwd: process.cwd(),
    cwdExplicit: false,
    sessionId: null,
    files: [],
    timeoutSec: null,
    format: null, // 'json' | 'text' | null (auto)
    quiet: false,
    probe: null,
    prompt: '',
    help: false,
  };

  let idx = 0;
  if (args[0] === 'agents' || args[0] === 'run' || args[0] === 'help') {
    out.command = args[0];
    idx = 1;
  }

  const positionals = [];
  const takeValue = (token, i) => {
    const eq = token.indexOf('=');
    if (eq !== -1) return { value: token.slice(eq + 1), nextIndex: i };
    return { value: args[i + 1], nextIndex: i + 1 };
  };

  for (let i = idx; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (token === '-h' || token === '--help') {
      out.help = true;
    } else if (token === '--json') {
      out.format = 'json';
    } else if (token === '--text') {
      out.format = 'text';
    } else if (token === '--quiet' || token === '-q') {
      out.quiet = true;
    } else if (token === '--agent' || token.startsWith('--agent=')) {
      const { value, nextIndex } = takeValue(token, i);
      if (value) {
        out.agent = String(value).trim();
        out.agentExplicit = true;
      }
      i = nextIndex;
    } else if (token === '--model' || token.startsWith('--model=')) {
      const { value, nextIndex } = takeValue(token, i);
      if (value) out.model = String(value).trim();
      i = nextIndex;
    } else if (token === '--effort' || token.startsWith('--effort=')) {
      const { value, nextIndex } = takeValue(token, i);
      if (value) out.effort = String(value).trim();
      i = nextIndex;
    } else if (token === '--mode' || token.startsWith('--mode=')) {
      const { value, nextIndex } = takeValue(token, i);
      if (value) out.mode = String(value).trim();
      i = nextIndex;
    } else if (token === '--cwd' || token.startsWith('--cwd=')) {
      const { value, nextIndex } = takeValue(token, i);
      if (value) {
        out.cwd = path.resolve(String(value).trim());
        out.cwdExplicit = true;
      }
      i = nextIndex;
    } else if (token === '--session' || token.startsWith('--session=')) {
      const { value, nextIndex } = takeValue(token, i);
      if (value) out.sessionId = String(value).trim();
      i = nextIndex;
    } else if (token === '--file' || token.startsWith('--file=')) {
      const { value, nextIndex } = takeValue(token, i);
      if (value) out.files.push(String(value).trim());
      i = nextIndex;
    } else if (token === '--timeout' || token.startsWith('--timeout=')) {
      const { value, nextIndex } = takeValue(token, i);
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed > 0) out.timeoutSec = parsed;
      i = nextIndex;
    } else if (token === '--probe' || token.startsWith('--probe=')) {
      const { value, nextIndex } = takeValue(token, i);
      if (value) out.probe = String(value).trim();
      i = nextIndex;
    } else if (token.startsWith('--')) {
      throw new Error(`Unknown flag: ${token}`);
    } else {
      positionals.push(token);
    }
  }

  out.prompt = positionals.join(' ').trim();
  return out;
}

export async function listOrProbeAgents({ dataDir = defaultDataDir(), probeAgentId = null, cwd = process.cwd() } = {}) {
  const registry = createAgentRegistry({ pluginRoot: PLUGIN_ROOT, dataDir });
  const agents = registry.listAgents().map(({ id, name, status, builtIn, hint }) => ({
    id,
    name,
    status,
    builtIn,
    ...(hint ? { hint } : {}),
  }));

  if (!probeAgentId) {
    return { agents };
  }

  const target = registry.getAgent(probeAgentId);
  if (!target) throw new Error(`Unknown agent: ${probeAgentId}`);
  if (target.status !== 'available') {
    return { agents, probe: { agentId: target.id, status: target.status, hint: target.hint || '', models: [], modes: [] } };
  }

  const bus = createEventBus();
  const conn = new AcpConnection({
    agent: target,
    env: registry.getSpawnEnv(target.id),
    eventBus: bus,
    resolveSessionContext: () => ({
      sessionId: 'probe',
      cwd: path.resolve(cwd),
      workspacePaths: [path.resolve(cwd)],
      policy: 'plan',
      isDelegated: true,
    }),
    resolveMode: registry.resolveModeForAgent,
  });

  try {
    const sess = await conn.createSession({ cwd: path.resolve(cwd), localSessionId: 'probe' });
    try {
      return {
        agents,
        probe: {
          agentId: target.id,
          status: 'available',
          currentModelId: sess.currentModelId || null,
          currentModeId: sess.currentModeId || null,
          models: sess.models || [],
          modes: sess.modes || [],
          effort: sess.effort || null,
        },
      };
    } finally {
      if (sess?.acpSessionId) {
        await conn.closeSession(sess.acpSessionId).catch(() => {});
      }
    }
  } finally {
    conn.close();
  }
}

export async function runHeadlessTurn(opts = {}) {
  const {
    agentId: rawAgentId = 'claude',
    prompt,
    cwd: rawCwd = process.cwd(),
    mode = 'auto',
    modelId = null,
    effort = null,
    sessionId: rawSessionId = null,
    files = [],
    timeoutSec = null,
    dataDir = defaultDataDir(),
    onLog = null,
  } = opts;
  const agentExplicit = opts.agentExplicit ?? (opts.agentId !== undefined);
  const cwdExplicit = opts.cwdExplicit ?? (opts.cwd !== undefined);

  const cleanedPrompt = String(prompt || '').trim();
  if (!cleanedPrompt) {
    throw new Error('Prompt text is required.');
  }

  // #101: resolve local `sess_*` IDs read-only from sessions.json + pending drops.
  let agentId = rawAgentId;
  let cwd = rawCwd;
  let sessionId = typeof rawSessionId === 'string' && rawSessionId.trim() ? rawSessionId.trim() : null;
  let localSessionId = null;

  if (sessionId && sessionId.startsWith('sess_')) {
    const resolved = resolveLocalSessionReadOnly(dataDir, sessionId);
    if (!resolved) {
      throw new Error(`Local session "${sessionId}" not found.`);
    }
    if (!resolved.acpSessionId) {
      throw new Error(`Local session "${sessionId}" has no native ACP session ID to resume.`);
    }
    localSessionId = resolved.localSessionId;
    sessionId = resolved.acpSessionId;
    if (!agentExplicit && resolved.agentId) agentId = resolved.agentId;
    if (!cwdExplicit && resolved.cwd) cwd = resolved.cwd;
  }
  if (!localSessionId) {
    localSessionId = `sess_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }

  const startedAt = Date.now();
  const runId = `run_${startedAt}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  const resolvedCwd = path.resolve(cwd);
  const registry = createAgentRegistry({ pluginRoot: PLUGIN_ROOT, dataDir });
  const agent = registry.getAgent(agentId);
  if (!agent) throw new Error(`Unknown agent: ${agentId}`);
  if (agent.status !== 'available') {
    throw new Error(`Agent "${agent.name}" is not available. ${agent.hint || ''}`.trim());
  }

  const log = typeof onLog === 'function' ? onLog : () => {};
  const policy = registry.classifyMode(mode);
  const bus = createEventBus();

  let acceptingUpdates = false;
  let headlessBlockedReason = null;
  let responseText = '';
  let segmentOpen = false;
  const tools = new Map();
  const touchedFiles = new Map();

  const conn = new AcpConnection({
    agent,
    env: registry.getSpawnEnv(agent.id),
    eventBus: bus,
    resolveSessionContext: () => ({
      sessionId: 'headless',
      cwd: resolvedCwd,
      workspacePaths: [resolvedCwd],
      policy,
      isDelegated: true,
      onHeadlessPermissionBlocked: (reason) => {
        headlessBlockedReason = reason || 'Permission required';
      },
    }),
    resolveMode: registry.resolveModeForAgent,
    onSessionUpdate: ({ update }) => {
      if (!acceptingUpdates || !update || typeof update !== 'object') return;
      const kind = update.sessionUpdate;
      if (kind === 'agent_message_chunk') {
        const delta = update.content?.type === 'text' ? String(update.content.text || '') : '';
        if (!delta) return;
        if (!segmentOpen) {
          if (responseText.length > 0 && !responseText.endsWith('\n\n')) {
            responseText += responseText.endsWith('\n') ? '\n' : '\n\n';
          }
          segmentOpen = true;
        }
        responseText += delta;
        return;
      }
      if (kind === 'tool_call' || kind === 'tool_call_update') {
        const toolCallId = String(update.toolCallId || `tc_${Date.now()}`);
        if (segmentOpen && (kind === 'tool_call' || !tools.has(toolCallId))) {
          segmentOpen = false;
        }
        const prev = tools.get(toolCallId) || {
          toolCallId,
          title: update.title || 'Tool call',
          status: update.status || 'in_progress',
        };
        if (update.title) prev.title = update.title;
        if (update.status) prev.status = update.status;
        const shouldLog = !tools.has(toolCallId) || update.status === 'completed' || update.status === 'failed';
        tools.set(toolCallId, prev);
        if (shouldLog) {
          log(`[tool] ${prev.title} (${prev.status})`);
        }
        if (Array.isArray(update.content)) {
          for (const item of update.content) {
            if (item && item.type === 'diff' && item.path) {
              const oldLines = item.oldText ? String(item.oldText).split('\n').length : 0;
              const newLines = item.newText ? String(item.newText).split('\n').length : 0;
              touchedFiles.set(item.path, { path: item.path, additions: newLines, deletions: oldLines });
            }
          }
        }
      }
    },
    onFileWritten: (evt) => {
      if (!acceptingUpdates) return;
      segmentOpen = false;
      touchedFiles.set(evt.path, {
        path: evt.path,
        additions: evt.additions || 0,
        deletions: evt.deletions || 0,
      });
      log(`[edit] ${path.relative(resolvedCwd, evt.path) || evt.path} (+${evt.additions || 0}/-${evt.deletions || 0})`);
    },
  });

  let activeAcpSessionId = null;
  // #128: explicit --effort wins over a legacy `<model>[<effort>]` suffix in --model.
  let requestedEffort = typeof effort === 'string' && effort.trim() ? effort.trim() : null;
  let timedOut = false;
  let timeoutTimer = null;

  const onSignal = () => {
    if (activeAcpSessionId) {
      conn.cancel(activeAcpSessionId).catch(() => {});
    }
    conn.close();
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    let bound;
    let modelWarning = null;
    let effortWarning = null;

    if (sessionId) {
      await conn.ensureStarted();
      if (conn.getCapabilities().loadSession) {
        bound = await conn.loadSession({ acpSessionId: sessionId, cwd: resolvedCwd, localSessionId: 'headless' });
        if (mode && bound.modes?.length > 0) {
          const resolvedMode = registry.resolveModeForAgent(mode, bound.modes);
          if (resolvedMode.nativeModeId && resolvedMode.nativeModeId !== bound.currentModeId) {
            await conn.setMode(bound.acpSessionId, resolvedMode.nativeModeId).catch(() => {});
          }
        }
        const selection = normalizeModelSelection(modelId, requestedEffort, bound.models || []);
        const targetModel = selection.model;
        requestedEffort = selection.effort;
        if (targetModel && targetModel !== bound.currentModelId) {
          if (bound.models?.length > 0 && !bound.models.some((m) => m.id === targetModel)) {
            modelWarning = `Requested model "${targetModel}" is not supported by agent "${agent.id}"${bound.currentModelId ? `; using "${bound.currentModelId}"` : ''}.`;
          } else {
            try {
              await conn.setModel(bound.acpSessionId, targetModel);
              bound.currentModelId = conn.sessionMeta?.get(bound.acpSessionId)?.currentModelId || targetModel;
            } catch (err) {
              modelWarning = `Failed to apply model "${targetModel}" on agent "${agent.id}": ${err?.message || String(err)}.`;
            }
          }
        }
        // #128: effort after the model, against the post-switch options.
        if (requestedEffort) {
          const applied = await applyEffortToSession(conn, bound.acpSessionId, requestedEffort, { agentId: agent.id });
          effortWarning = applied.effortWarning;
        }
      }
    }

    if (!bound) {
      bound = await conn.createSession({
        cwd: resolvedCwd,
        localSessionId: 'headless',
        mode,
        modelId,
        ...(requestedEffort ? { effort: requestedEffort } : {}),
      });
      if (bound.modelWarning) modelWarning = bound.modelWarning;
      if (bound.effortWarning) effortWarning = bound.effortWarning;
    }

    activeAcpSessionId = bound.acpSessionId;
    const finalMeta = conn.sessionMeta?.get(activeAcpSessionId) || bound;
    const actualModel = finalMeta.currentModelId || bound.currentModelId || null;
    const finalEffort = finalMeta.effort ?? null;
    const actualEffort = finalEffort?.currentValue || null;
    log(`[acp-run] ${agent.id} (${actualModel || 'default'}${actualEffort ? `, effort=${actualEffort}` : ''}, ${mode}) session=${activeAcpSessionId} cwd=${resolvedCwd}`);

    const promptBlocks = [{ type: 'text', text: cleanedPrompt }];
    for (const relOrAbs of files || []) {
      const abs = path.isAbsolute(relOrAbs) ? relOrAbs : path.resolve(resolvedCwd, relOrAbs);
      promptBlocks.push({
        type: 'resource_link',
        uri: pathToFileURL(abs).href,
        name: path.basename(abs),
      });
    }

    acceptingUpdates = true;
    const promptPromise = conn.sendPrompt({ acpSessionId: activeAcpSessionId, promptBlocks });
    let promptRes;
    if (timeoutSec && Number.isFinite(timeoutSec) && timeoutSec > 0) {
      promptRes = await Promise.race([
        promptPromise,
        new Promise((resolve) => {
          timeoutTimer = setTimeout(() => {
            timedOut = true;
            conn.cancel(activeAcpSessionId).catch(() => {});
            resolve({ stopReason: 'timeout' });
          }, Math.max(50, timeoutSec * 1000));
        }),
      ]);
    } else {
      promptRes = await promptPromise;
    }

    const durationMs = Date.now() - startedAt;
    const finishedAt = Date.now();
    const status = timedOut
      ? 'timeout'
      : headlessBlockedReason
        ? 'needs_permission'
        : promptRes?.stopReason === 'cancelled'
          ? 'cancelled'
          : 'completed';
    const resumeCommand = buildResumeCommand(agent.id, activeAcpSessionId);
    const touchedList = Array.from(touchedFiles.values());
    log(
      `[done] ${(durationMs / 1000).toFixed(1)}s | status=${status} | ${touchedList.length} files${resumeCommand ? ` | resume: ${resumeCommand}` : ''}`,
    );

    const dropItems = [
      {
        id: `u_${runId}`,
        kind: 'user',
        source: 'headless',
        text: cleanedPrompt,
        files: (files || []).map(String),
        ts: startedAt,
      },
      ...Array.from(tools.values()).map((t, i) => ({
        id: `tool_${runId}_${i}`,
        kind: 'tool',
        toolCallId: t.toolCallId,
        title: t.title,
        status: t.status,
        ts: startedAt,
      })),
      ...(headlessBlockedReason
        ? [{ id: `perm_${runId}`, kind: 'permission', title: headlessBlockedReason, decision: 'denied', ts: finishedAt }]
        : []),
      ...(responseText
        ? [{ id: `a_${runId}`, kind: 'assistant', agentId: agent.id, modelId: actualModel, text: responseText, durationMs, ts: finishedAt }]
        : []),
    ];
    try {
      writeHeadlessRunDrop(dataDir, {
        runId,
        sessionId: localSessionId,
        acpSessionId: activeAcpSessionId,
        agentId: agent.id,
        modelId: actualModel,
        effortConfigId: finalEffort?.configId || null,
        effortValue: actualEffort,
        modeId: mode,
        cwd: resolvedCwd,
        title: makeHeadlessTitle(cleanedPrompt),
        createdAt: startedAt,
        updatedAt: finishedAt,
        items: dropItems,
      });
    } catch {
      // Never fail a completed headless run if drop-dir write fails
    }

    return {
      status,
      agent: agent.id,
      model: actualModel,
      effort: actualEffort,
      mode,
      cwd: resolvedCwd,
      sessionId: activeAcpSessionId,
      localSessionId,
      resumeCommand,
      responseText,
      touchedFiles: touchedList,
      durationMs,
      ...(modelWarning ? { modelWarning } : {}),
      ...(effortWarning ? { effortWarning } : {}),
      ...(headlessBlockedReason ? { error: `Action requires approval (${headlessBlockedReason}). Re-run with --mode auto inside the workspace or resume interactively.` } : {}),
    };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const finishedAt = Date.now();
    const status = timedOut ? 'timeout' : headlessBlockedReason ? 'needs_permission' : 'error';
    const error = headlessBlockedReason
      ? `Action requires approval (${headlessBlockedReason}).`
      : err?.message || String(err);
    const dropItems = [
      {
        id: `u_${runId}`,
        kind: 'user',
        source: 'headless',
        text: cleanedPrompt,
        files: (files || []).map(String),
        ts: startedAt,
      },
      ...Array.from(tools.values()).map((t, i) => ({
        id: `tool_${runId}_${i}`,
        kind: 'tool',
        toolCallId: t.toolCallId,
        title: t.title,
        status: t.status,
        ts: startedAt,
      })),
      ...(headlessBlockedReason
        ? [{ id: `perm_${runId}`, kind: 'permission', title: headlessBlockedReason, decision: 'denied', ts: finishedAt }]
        : [{ id: `err_${runId}`, kind: 'error', text: error, ts: finishedAt }]),
      ...(responseText
        ? [{ id: `a_${runId}`, kind: 'assistant', agentId: agent.id, modelId: modelId || null, text: responseText, durationMs, ts: finishedAt }]
        : []),
    ];
    try {
      writeHeadlessRunDrop(dataDir, {
        runId,
        sessionId: localSessionId,
        acpSessionId: activeAcpSessionId,
        agentId: agent.id,
        modelId: modelId || null,
        effortConfigId: null,
        effortValue: null,
        modeId: mode,
        cwd: resolvedCwd,
        title: makeHeadlessTitle(cleanedPrompt),
        createdAt: startedAt,
        updatedAt: finishedAt,
        items: dropItems,
      });
    } catch {
      // Ignore drop-dir write failure
    }
    return {
      status,
      agent: agent.id,
      model: modelId || null,
      effort: requestedEffort || null,
      mode,
      cwd: resolvedCwd,
      sessionId: activeAcpSessionId,
      localSessionId,
      resumeCommand: buildResumeCommand(agent.id, activeAcpSessionId),
      responseText,
      touchedFiles: Array.from(touchedFiles.values()),
      durationMs,
      error,
    };
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    conn.close();
  }
}

function printHelp() {
  console.log(`Usage:
  acp-run agents [--probe <agent>] [--json]
  acp-run [run] [options] <prompt>

Options:
  --agent <id>       Agent id: claude, codex, opencode, or custom (default: claude)
  --model <id>       Model id override (optional)
  --effort <level>   Reasoning effort / thought level (e.g. low, medium, high), applied after --model
  --mode <mode>      auto (workspace edits), plan (read-only), or ask (fail-fast) (default: auto)
  --cwd <path>       Working directory & write boundary (default: current directory)
  --session <id>     Resume an existing ACP session id or local sess_* id
  --file <path>      Attach a workspace file (repeatable)
  --timeout <sec>    Cancel turn after N seconds
  --json             Output structured JSON to stdout (default when stdout is not a TTY)
  --text             Output plain response text to stdout (default on TTY)
  --quiet, -q        Suppress live progress lines on stderr`);
}

function isEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(path.resolve(process.argv[1]));
  } catch {
    return metaUrl === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isEntrypoint(import.meta.url)) {
  try {
    const parsed = parseRunArgs(process.argv.slice(2));
    if (parsed.help || parsed.command === 'help') {
      printHelp();
      process.exit(0);
    }

    const useJson = parsed.format ? parsed.format === 'json' : !process.stdout.isTTY;

    if (parsed.command === 'agents') {
      const result = await listOrProbeAgents({ probeAgentId: parsed.probe, cwd: parsed.cwd });
      if (useJson) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        for (const a of result.agents) {
          console.log(`${a.id}\t${a.status}\t${a.name}`);
        }
        if (result.probe) {
          console.log(`\nProbe (${result.probe.agentId}):`);
          console.log(`  models: ${(result.probe.models || []).map((m) => m.id).join(', ') || '(none)'}`);
          console.log(`  modes: ${(result.probe.modes || []).map((m) => m.id).join(', ') || '(none)'}`);
          console.log(`  effort: ${(result.probe.effort?.options || []).map((o) => o.id).join(', ') || '(none)'}`);
        }
      }
      process.exit(0);
    }

    let prompt = parsed.prompt;
    if ((!prompt || prompt === '-') && !process.stdin.isTTY) {
      prompt = readFileSync(0, 'utf8').trim();
    }
    if (!prompt) {
      console.error('Missing prompt. Pass prompt text as arguments or via stdin.');
      process.exit(1);
    }

    const result = await runHeadlessTurn({
      agentId: parsed.agent,
      agentExplicit: parsed.agentExplicit,
      prompt,
      cwd: parsed.cwd,
      cwdExplicit: parsed.cwdExplicit,
      mode: parsed.mode,
      modelId: parsed.model,
      effort: parsed.effort,
      sessionId: parsed.sessionId,
      files: parsed.files,
      timeoutSec: parsed.timeoutSec,
      onLog: parsed.quiet ? null : (line) => process.stderr.write(`${line}\n`),
    });

    if (useJson) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      if (result.responseText) process.stdout.write(`${result.responseText}\n`);
      if (result.modelWarning) process.stderr.write(`[warn] ${result.modelWarning}\n`);
      if (result.effortWarning) process.stderr.write(`[warn] ${result.effortWarning}\n`);
      if (result.error) process.stderr.write(`[error] ${result.error}\n`);
    }

    if (result.status === 'completed') process.exit(0);
    if (result.status === 'needs_permission') process.exit(2);
    if (result.status === 'timeout') process.exit(124);
    process.exit(1);
  } catch (err) {
    console.error(err?.message || String(err));
    process.exit(1);
  }
}

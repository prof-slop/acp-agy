// #182: compact delegation outputs, wait-through-permissions, lean agents, slim rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import {
  createAcpServer, normalizeResponseMode, turnSummaryLine, compactTurnResult,
  leanListAgent, compactListSession, formatVerificationForSummary,
} from '../src/server/mcp-server.mjs';
import { buildTurnSummary, compactVerification } from '../src/server/turn-summary.mjs';
import { createTurnJournal } from '../src/server/turn-journal.mjs';
import { parseWaitArgs, waitForTurnState, compactWaitState } from '../scripts/acp-wait.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const waitCli = path.join(repoRoot, 'scripts', 'acp-wait.mjs');
const tempDir = () => mkdtempSync(path.join(os.tmpdir(), 'compact-182-'));
const stubWatch = () => ({ close() {}, on() {} });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function runWaitCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [waitCli, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

// ---------- turn-summary / turn-journal ----------

const mkTurn = (over = {}) => ({
  sessionId: 's1', turnId: 't1', status: 'completed', responseText: 'All done.',
  touchedFiles: new Map([['a.ts', { path: 'a.ts', additions: 2, deletions: 1, diff: 'BIG' }]]),
  tools: new Map(), ...over,
});

test('#182 summary includes compact verification only when turn.verification is set', () => {
  assert.equal(buildTurnSummary(mkTurn()).verification, undefined);
  const fromObject = buildTurnSummary(mkTurn({
    verification: { reported: true, command: 'npm test', status: 'passed', exitCode: 0, secret: 'BIG', output: 'x'.repeat(5000) },
  }));
  assert.deepEqual(fromObject.verification, { reported: true, command: 'npm test', status: 'passed', exitCode: 0 });
  assert.deepEqual(buildTurnSummary(mkTurn({ verification: 'npm run build' })).verification, { reported: true, command: 'npm run build' });
  assert.deepEqual(buildTurnSummary(mkTurn({ verification: true })).verification, { reported: true });
  assert.deepEqual(compactVerification({ passed: false }), { status: 'failed', passed: false });
  assert.equal(compactVerification(null), undefined);
  assert.ok(!JSON.stringify(fromObject).includes('BIG'));
});

test('#182 summary/journal carry transcriptFile pointer only when present', () => {
  assert.equal(buildTurnSummary(mkTurn()).transcriptFile, undefined);
  const s = buildTurnSummary(mkTurn({ transcriptFile: 'transcripts/s1.json' }));
  assert.equal(s.transcriptFile, 'transcripts/s1.json');

  const root = tempDir();
  try {
    const journal = createTurnJournal(root);
    const turn = mkTurn({
      status: 'running',
      verification: { reported: true, command: 'npm test', status: 'passed', extra: 'drop-me' },
      transcriptFile: 'transcripts/s1.json',
      worktreePath: 'wt/s1',
      worktreeBranch: 'acp/s1',
    });
    journal.writeRunning(turn);
    journal.writeTerminal(turn, 'completed');
    const state = JSON.parse(readFileSync(journal.stateFile('t1'), 'utf8'));
    assert.deepEqual(state.result.verification, { reported: true, command: 'npm test', status: 'passed' });
    assert.equal(state.result.transcriptFile, 'transcripts/s1.json');
    assert.equal(state.result.summary.transcriptFile, 'transcripts/s1.json');
    assert.deepEqual(state.result.summary.verification, state.result.verification);
    assert.equal(state.result.branch, 'acp/s1');
    assert.equal(state.result.worktreePath, 'wt/s1');
    // Backward compatible raw fields remain in the journal file itself.
    assert.equal(state.result.responseText, 'All done.');

    const plain = createTurnJournal(path.join(root, 'plain'));
    const bare = mkTurn({ status: 'running' });
    plain.writeTerminal(bare, 'completed');
    const bareState = JSON.parse(readFileSync(plain.stateFile('t1'), 'utf8'));
    assert.equal(bareState.result.verification, undefined);
    assert.equal(bareState.result.transcriptFile, undefined);
    assert.equal(bareState.result.summary.verification, undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ---------- acp-wait: parse, compact, wait-through ----------

test('#182 parseWaitArgs handles --compact and --wait-through-permissions as flags', () => {
  const base = parseWaitArgs(['--file', 'x.json']);
  assert.equal(base.compact, false);
  assert.equal(base.waitThroughPermissions, false);

  const flagged = parseWaitArgs(['--compact', '--file', 'x.json', '--wait-through-permissions', '--timeout', '5']);
  assert.equal(flagged.compact, true);
  assert.equal(flagged.waitThroughPermissions, true);
  assert.equal(flagged.timeoutSec, 5);
  assert.ok(path.isAbsolute(flagged.file));

  assert.throws(() => parseWaitArgs(['--file', 'x.json', '--bogus']), /Unknown option/);
  assert.throws(() => parseWaitArgs(['--compact']), /--file is required/);
});

test('#182 compactWaitState strips responseText/partialOutput deeply but keeps essentials', () => {
  const state = {
    status: 'completed', sessionId: 's', turnId: 't', responseText: 'RAW',
    partialOutput: 'RAW2', branch: 'acp/s', worktreePath: 'wt/s',
    modelWarning: 'mw', error: undefined,
    summary: { lastAssistantExcerpt: 'tail', verification: { reported: true, command: 'npm test', status: 'passed' } },
    result: { responseText: 'RAW3', verification: { status: 'passed' } },
    tasks: [{ status: 'completed', responseText: 'RAW4', verification: { status: 'failed' } }],
  };
  const out = compactWaitState(state);
  assert.ok(!JSON.stringify(out).includes('RAW'));
  assert.equal(out.responseText, undefined);
  assert.equal(out.branch, 'acp/s');
  assert.equal(out.worktreePath, 'wt/s');
  assert.equal(out.modelWarning, 'mw');
  assert.equal(out.summary.lastAssistantExcerpt, 'tail');
  assert.deepEqual(out.verification, state.summary.verification);
  assert.equal(out.tasks[0].responseText, undefined);
  assert.deepEqual(out.tasks[0].verification, { status: 'failed' });
  // Non-compact path leaves the original untouched.
  assert.equal(state.responseText, 'RAW');
});

test('#182 waitForTurnState compact:true omits responseText, default keeps it', async () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'done.json');
    writeFileSync(file, JSON.stringify({
      pid: process.pid, status: 'completed', seq: 2,
      result: {
        status: 'completed', responseText: 'full raw text', sessionId: 's1', turnId: 't1',
        branch: 'acp/s1', worktreePath: 'wt/s1', verification: { reported: true, command: 'npm test', status: 'passed' },
        summary: { lastAssistantExcerpt: 'full raw text', filesTouched: [] },
      },
    }));
    const full = await waitForTurnState({ file, watchFn: stubWatch });
    assert.equal(full.state.responseText, 'full raw text');
    const compact = await waitForTurnState({ file, watchFn: stubWatch, compact: true });
    assert.equal(compact.code, 0);
    assert.equal(compact.state.responseText, undefined);
    assert.equal(compact.state.partialOutput, undefined);
    assert.equal(compact.state.summary.lastAssistantExcerpt, 'full raw text');
    assert.equal(compact.state.branch, 'acp/s1');
    assert.equal(compact.state.worktreePath, 'wt/s1');
    assert.deepEqual(compact.state.verification, { reported: true, command: 'npm test', status: 'passed' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#182 wait-through-permissions waits through to completion instead of exiting 2', async () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'perm.json');
    const writeState = (obj) => {
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify(obj));
      renameSync(tmp, file);
    };
    writeState({ pid: process.pid, status: 'needs_permission', seq: 2, permission: { id: 'p1' } });

    // Without the flag: immediate exit 2 (unchanged behaviour).
    const noFlag = await waitForTurnState({ file, afterSeq: 0, watchFn: stubWatch });
    assert.equal(noFlag.code, 2);
    assert.equal(noFlag.state.status, 'needs_permission');

    // With the flag: stays waiting, then resolves when the turn completes.
    const pending = waitForTurnState({ file, afterSeq: 0, pollMs: 20, watchFn: stubWatch, waitThroughPermissions: true });
    await sleep(80);
    writeState({ pid: process.pid, status: 'running', seq: 3 });
    await sleep(80);
    writeState({ pid: process.pid, status: 'completed', seq: 4, result: { status: 'completed', responseText: 'finished after approval' } });
    const through = await pending;
    assert.equal(through.code, 0);
    assert.equal(through.state.status, 'completed');
    assert.equal(through.state.responseText, 'finished after approval');

    // Terminal needs_permission still exits 1 even with the flag (terminal first).
    const blocked = path.join(dir, 'blocked.json');
    writeFileSync(blocked, JSON.stringify({
      pid: process.pid, status: 'needs_permission', terminal: true, seq: 3,
      result: { status: 'needs_permission', error: 'needs pane approval' },
    }));
    const term = await waitForTurnState({ file: blocked, watchFn: stubWatch, waitThroughPermissions: true });
    assert.equal(term.code, 1);
    assert.equal(term.state.status, 'needs_permission');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('#182 acp-wait CLI --compact and --wait-through-permissions exit codes', async () => {
  const dir = tempDir();
  try {
    const done = path.join(dir, 'cli-done.json');
    writeFileSync(done, JSON.stringify({
      pid: process.pid, status: 'completed', seq: 2,
      result: { status: 'completed', responseText: 'RAW-COMPACT-ME', summary: { lastAssistantExcerpt: 'tail' } },
    }));
    const compactRes = await runWaitCli(['--file', done, '--compact']);
    assert.equal(compactRes.code, 0);
    assert.ok(!compactRes.out.includes('RAW-COMPACT-ME'));
    assert.equal(JSON.parse(compactRes.out).summary.lastAssistantExcerpt, 'tail');

    const perm = path.join(dir, 'cli-perm.json');
    writeFileSync(perm, JSON.stringify({ pid: process.pid, status: 'needs_permission', seq: 2, permission: { id: 'p' } }));
    const plainRes = await runWaitCli(['--file', perm, '--poll-ms', '25', '--timeout', '5']);
    assert.equal(plainRes.code, 2);
    // With the flag it does not exit 2: it waits until the timeout (124).
    const throughRes = await runWaitCli(['--file', perm, '--poll-ms', '25', '--wait-through-permissions', '--timeout', '0.3']);
    assert.equal(throughRes.code, 124);
    assert.equal(JSON.parse(throughRes.out).status, 'timeout');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- mcp-server helpers ----------

test('#182 mcp helpers: responseMode, summary line, compact result', () => {
  assert.equal(normalizeResponseMode('summary'), 'summary');
  assert.equal(normalizeResponseMode('full'), 'full');
  assert.equal(normalizeResponseMode(undefined), 'full');
  assert.equal(normalizeResponseMode('bogus'), 'full');

  assert.equal(formatVerificationForSummary({ command: 'npm test', status: 'passed' }), 'passed:npm test');
  assert.equal(formatVerificationForSummary('npm test'), 'npm test');
  assert.equal(formatVerificationForSummary(null), null);

  const result = {
    status: 'completed', sessionId: 'sess-1', turnId: 'turn-9', agent: 'mock', model: 'm1',
    effort: 'high', mode: 'auto', branch: 'acp/sess-1', worktreePath: 'wt/1',
    stateFile: 'state.json', waitCmd: 'node wait',
    responseText: 'FULL', partialOutput: 'PART',
    touchedFiles: [{ path: 'a.ts' }, { path: 'b.ts' }],
    verification: { reported: true, command: 'npm test', status: 'passed' },
    summary: {
      filesTouched: [{ path: 'a.ts' }, { path: 'b.ts' }],
      toolFailures: { count: 1, labels: ['boom'] },
      lastAssistantExcerpt: 'the tail excerpt',
      verification: { reported: true, command: 'npm test', status: 'passed' },
    },
  };
  const line = turnSummaryLine(result);
  assert.match(line, /status=completed/);
  assert.match(line, /sessionId=sess-1/);
  assert.match(line, /turnId=turn-9/);
  assert.match(line, /filesTouched=2/);
  assert.match(line, /toolFailures=1/);
  assert.match(line, /verification=passed:npm test/);
  assert.ok(line.includes('the tail excerpt'));
  assert.ok(!line.includes('FULL'));

  const compact = compactTurnResult(result);
  assert.equal(compact.responseText, undefined);
  assert.equal(compact.partialOutput, undefined);
  assert.equal(compact.sessionId, 'sess-1');
  assert.equal(compact.turnId, 'turn-9');
  assert.equal(compact.agent, 'mock');
  assert.equal(compact.branch, 'acp/sess-1');
  assert.equal(compact.worktreePath, 'wt/1');
  assert.equal(compact.stateFile, 'state.json');
  assert.equal(compact.waitCmd, 'node wait');
  assert.deepEqual(compact.verification, result.verification);
  assert.equal(compact.summary.lastAssistantExcerpt, 'the tail excerpt');
});

test('#182 lean agent/session helpers omit bulky fields, keep ids and compat shim', () => {
  const agent = {
    id: 'mock', name: 'Mock', status: 'available', command: 'mock-cli', resolvedPath: '/some/binary',
    capabilities: {
      models: [{ id: 'm1', name: 'Model One', description: 'big '.repeat(50) }, { id: 'm2', name: 'Model Two' }],
      modes: [{ id: 'ask', description: 'big mode description' }],
      configOptions: [{ id: 'effort', options: [{ value: 'low', description: 'big' }] }],
      commands: [{ name: 'review', description: 'big command' }],
      slashCommands: [{ name: 'review' }],
      effort: { options: [{ id: 'low', description: 'big' }, { id: 'high' }] },
    },
  };
  const lean = leanListAgent(agent, 'm1');
  assert.deepEqual(lean, {
    id: 'mock', name: 'Mock', status: 'available', defaultModel: 'm1',
    modelIds: ['m1', 'm2'], effortOptions: ['low', 'high'],
    capabilities: { models: [{ id: 'm1' }, { id: 'm2' }], effort: { options: [{ id: 'low' }, { id: 'high' }] } },
  });
  assert.equal(lean.slashCommands, undefined);
  assert.equal(lean.modes, undefined);
  assert.equal(lean.configOptions, undefined);
  assert.ok(!JSON.stringify(lean).includes('big'));

  const session = compactListSession({
    sessionId: 's1', agentId: 'mock', modelId: 'm1', modeId: 'ask', title: 'T', cwd: '/repo',
    conversationId: null, createdAt: 1, updatedAt: 2, acpSessionId: 'acp-secret', lastTurn: { big: true },
    reviewSource: { big: true }, usage: { big: true },
  });
  assert.equal(session.sessionId, 's1');
  assert.equal(session.title, 'T');
  assert.equal(session.acpSessionId, undefined);
  assert.equal(session.lastTurn, undefined);
  assert.equal(session.reviewSource, undefined);
  assert.equal(session.usage, undefined);
});

// ---------- MCP server with a stub hub ----------

async function setupStubServer({ delegateResult, waitResult, waitInfo = null } = {}) {
  const dir = tempDir();
  const calls = {};
  const bulkyAgent = {
    id: 'mock', name: 'Mock', status: 'available', command: 'mock-cli',
    capabilities: {
      models: [{ id: 'm1', name: 'Model One', description: 'verbose model description' }, { id: 'm2', name: 'Model Two' }],
      modes: [{ id: 'ask', name: 'Ask', description: 'verbose mode description' }],
      configOptions: [{ id: 'effort', name: 'Effort', options: [{ value: 'low', name: 'Low' }] }],
      commands: [{ name: 'review', description: 'verbose command description' }],
      slashCommands: [{ name: 'review', description: 'verbose slash description' }],
      effort: { options: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
    },
  };
  const boot = {
    agents: [bulkyAgent],
    workspace: { cwd: dir, conversationId: null },
    prefs: { agent: 'mock', mode: 'ask', modelsByAgent: { mock: 'm1' } },
    sessions: [{
      sessionId: 'sess-1', agentId: 'mock', modelId: 'm1', modeId: 'ask', title: 'Tab One',
      cwd: dir, conversationId: null, createdAt: 1, updatedAt: 2,
      acpSessionId: 'acp-1', lastTurn: { prompt: 'big last turn' }, reviewSource: { snapshotId: 'snap' },
    }],
    activeSession: { sessionId: 'sess-1' },
    queues: {},
    backgroundRuns: [],
  };
  const hub = {
    bootstrap: () => boot,
    listRunningSessionIds: () => [],
    delegatePrompt: async (args) => { calls.delegate = args; return delegateResult; },
    waitForTurn: async (args) => { calls.wait = args; return waitResult; },
    getTurnWaitInfo: () => waitInfo,
    startRunSet: async (args) => {
      calls.runSet = args;
      return { status: 'running', batchId: 'batch-1', maxParallel: 3, tasks: [{ status: 'running' }], waitCmd: 'node wait-batch' };
    },
  };
  const server = createAcpServer({ hub, workspaceStore: {}, eventBus: {}, appHtmlPath: path.join(dir, 'app.html') });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-182', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    dir, client, calls,
    cleanup: async () => { await client.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

const stubCompleted = {
  status: 'completed', sessionId: 'sess-1', turnId: 'turn-1', agent: 'mock', model: 'm1',
  effort: 'high', mode: 'auto', branch: 'acp/sess-1', worktreePath: 'wt/sess-1',
  responseText: 'FULL RESPONSE TEXT',
  touchedFiles: [{ path: 'a.ts', additions: 1, deletions: 0 }],
  verification: { reported: true, command: 'npm test', status: 'passed' },
  summary: {
    filesTouched: [{ path: 'a.ts', added: 1, removed: 0 }],
    toolFailures: { count: 0, labels: [] },
    lastAssistantExcerpt: 'FULL RESPONSE TEXT',
    verification: { reported: true, command: 'npm test', status: 'passed' },
  },
};

test('#182 MCP schemas expose responseMode, verify trio, and verbose', async () => {
  const ctx = await setupStubServer({ delegateResult: stubCompleted, waitResult: stubCompleted });
  try {
    const { tools } = await ctx.client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    const delegateProps = byName.acp_delegate.inputSchema.properties;
    assert.deepEqual(delegateProps.responseMode.enum, ['summary', 'full']);
    assert.equal(delegateProps.verifyCmd.type, 'string');
    assert.equal(delegateProps.maxRetries.type, 'number');
    assert.equal(delegateProps.requireCleanGit.type, 'boolean');

    const waitProps = byName.acp_wait.inputSchema.properties;
    assert.deepEqual(waitProps.responseMode.enum, ['summary', 'full']);

    const runSetProps = byName.acp_run_set.inputSchema.properties;
    assert.equal(runSetProps.verifyCmd.type, 'string');
    assert.equal(runSetProps.maxRetries.type, 'number');
    assert.equal(runSetProps.requireCleanGit.type, 'boolean');
    const taskProps = runSetProps.tasks.items.properties;
    assert.equal(taskProps.verifyCmd.type, 'string');
    assert.equal(taskProps.maxRetries.type, 'number');
    assert.equal(taskProps.requireCleanGit.type, 'boolean');

    assert.equal(byName.acp_list_agents.inputSchema.properties.verbose.type, 'boolean');
  } finally { await ctx.cleanup(); }
});

test('#182 acp_list_agents lean by default, verbose restores bulk, text identical', async () => {
  const ctx = await setupStubServer({ delegateResult: stubCompleted, waitResult: stubCompleted });
  try {
    const leanRes = await ctx.client.callTool({ name: 'acp_list_agents', arguments: {} });
    const lean = leanRes.structuredContent.agents.find((a) => a.id === 'mock');
    assert.equal(lean.name, 'Mock');
    assert.equal(lean.status, 'available');
    assert.equal(lean.defaultModel, 'm1');
    assert.deepEqual(lean.modelIds, ['m1', 'm2']);
    assert.deepEqual(lean.effortOptions, ['low', 'high']);
    // Existing-consumer compat (#28): id-only capabilities.models shim remains.
    assert.ok(lean.capabilities.models.some((m) => m.id === 'm2'));
    assert.equal(lean.slashCommands, undefined);
    assert.equal(lean.modes, undefined);
    assert.equal(lean.configOptions, undefined);
    assert.equal(lean.commands, undefined);
    assert.ok(!JSON.stringify(lean).includes('verbose model description'));
    const leanSession = leanRes.structuredContent.sessions[0];
    assert.equal(leanSession.sessionId, 'sess-1');
    assert.equal(leanSession.title, 'Tab One');
    assert.equal(leanSession.acpSessionId, undefined);
    assert.equal(leanSession.lastTurn, undefined);
    assert.equal(leanSession.reviewSource, undefined);

    const verboseRes = await ctx.client.callTool({ name: 'acp_list_agents', arguments: { verbose: true } });
    const verbose = verboseRes.structuredContent.agents.find((a) => a.id === 'mock');
    assert.ok(Array.isArray(verbose.capabilities.modes));
    assert.ok(Array.isArray(verbose.capabilities.configOptions));
    assert.equal(verbose.capabilities.models[0].description, 'verbose model description');
    assert.equal(verboseRes.structuredContent.sessions[0].acpSessionId, 'acp-1');
    assert.equal(verboseRes.content[0].text, leanRes.content[0].text);
  } finally { await ctx.cleanup(); }
});

test('#182 acp_delegate/acp_wait summary mode compacts text+structured; full/default unchanged', async () => {
  const ctx = await setupStubServer({ delegateResult: stubCompleted, waitResult: stubCompleted });
  try {
    const summaryRes = await ctx.client.callTool({
      name: 'acp_delegate',
      arguments: { prompt: 'do it', responseMode: 'summary', verifyCmd: 'npm test', maxRetries: 2, requireCleanGit: true },
    });
    assert.equal(ctx.calls.delegate.verifyCmd, 'npm test');
    assert.equal(ctx.calls.delegate.maxRetries, 2);
    assert.equal(ctx.calls.delegate.requireCleanGit, true);
    assert.equal(ctx.calls.delegate.responseMode, 'summary');
    const sc = summaryRes.structuredContent;
    assert.equal(sc.status, 'completed');
    assert.equal(sc.responseText, undefined);
    assert.equal(sc.partialOutput, undefined);
    assert.deepEqual(sc.summary, stubCompleted.summary);
    assert.equal(sc.sessionId, 'sess-1');
    assert.equal(sc.turnId, 'turn-1');
    assert.equal(sc.agent, 'mock');
    assert.equal(sc.branch, 'acp/sess-1');
    assert.equal(sc.worktreePath, 'wt/sess-1');
    assert.deepEqual(sc.verification, stubCompleted.verification);
    const text = summaryRes.content[0].text;
    assert.match(text, /status=completed/);
    assert.match(text, /sessionId=sess-1/);
    assert.match(text, /turnId=turn-1/);
    assert.match(text, /filesTouched=1/);
    assert.match(text, /toolFailures=0/);
    assert.match(text, /verification=passed:npm test/);
    assert.ok(text.includes('FULL RESPONSE TEXT'), 'excerpt (== short response here) is present');

    const fullRes = await ctx.client.callTool({ name: 'acp_delegate', arguments: { prompt: 'do it' } });
    assert.equal(fullRes.content[0].text, 'FULL RESPONSE TEXT');
    assert.equal(fullRes.structuredContent.responseText, 'FULL RESPONSE TEXT');

    const explicitFull = await ctx.client.callTool({
      name: 'acp_delegate', arguments: { prompt: 'do it', responseMode: 'full' },
    });
    assert.equal(explicitFull.structuredContent.responseText, 'FULL RESPONSE TEXT');

    const waitSummary = await ctx.client.callTool({
      name: 'acp_wait', arguments: { sessionId: 'sess-1', turnId: 'turn-1', responseMode: 'summary' },
    });
    assert.equal(ctx.calls.wait.responseMode, 'summary');
    assert.equal(waitSummary.structuredContent.responseText, undefined);
    assert.match(waitSummary.content[0].text, /status=completed/);
    assert.match(waitSummary.content[0].text, /turnId=turn-1/);

    const waitDefault = await ctx.client.callTool({
      name: 'acp_wait', arguments: { sessionId: 'sess-1', turnId: 'turn-1' },
    });
    assert.equal(waitDefault.content[0].text, 'FULL RESPONSE TEXT');
    assert.equal(waitDefault.structuredContent.responseText, 'FULL RESPONSE TEXT');
  } finally { await ctx.cleanup(); }
});

test('#182 summary mode on a running turn keeps the waiter command and drops partial text', async () => {
  const running = {
    ...stubCompleted, status: 'running', responseText: 'partial-full-text', partialOutput: 'partial-full-text',
    summary: { ...stubCompleted.summary, lastAssistantExcerpt: 'partial-full-text' },
  };
  const ctx = await setupStubServer({
    delegateResult: running, waitResult: running,
    waitInfo: { waitCmd: 'node scripts/acp-wait.mjs --file state.json', stateFile: 'state.json' },
  });
  try {
    const res = await ctx.client.callTool({
      name: 'acp_delegate', arguments: { prompt: 'slow', waitSec: 0, responseMode: 'summary' },
    });
    assert.equal(res.structuredContent.status, 'running');
    assert.equal(res.structuredContent.responseText, undefined);
    assert.equal(res.structuredContent.partialOutput, undefined);
    assert.equal(res.structuredContent.stateFile, 'state.json');
    assert.match(res.structuredContent.waitCmd, /acp-wait/);
    assert.match(res.content[0].text, /status=running/);
    assert.match(res.content[0].text, /Waiter: node/);
  } finally { await ctx.cleanup(); }
});

test('#182 acp_run_set passes verify trio at batch and task level to the hub', async () => {
  const ctx = await setupStubServer({ delegateResult: stubCompleted, waitResult: stubCompleted });
  try {
    const res = await ctx.client.callTool({
      name: 'acp_run_set',
      arguments: {
        verifyCmd: 'npm test', maxRetries: 1, requireCleanGit: true,
        tasks: [{ prompt: 'task one', verifyCmd: 'npm run build', maxRetries: 3, requireCleanGit: false }],
      },
    });
    assert.equal(res.structuredContent.batchId, 'batch-1');
    assert.equal(ctx.calls.runSet.verifyCmd, 'npm test');
    assert.equal(ctx.calls.runSet.maxRetries, 1);
    assert.equal(ctx.calls.runSet.requireCleanGit, true);
    assert.equal(ctx.calls.runSet.tasks[0].verifyCmd, 'npm run build');
    assert.equal(ctx.calls.runSet.tasks[0].maxRetries, 3);
    assert.equal(ctx.calls.runSet.tasks[0].requireCleanGit, false);
  } finally { await ctx.cleanup(); }
});

// ---------- real-hub integration (mock agent) ----------

test('#182 real delegation in summary mode returns excerpt text and no raw responseText (#182)', async () => {
  const dir = tempDir();
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(repo, 'hello.ts'), 'export const x = 1;\n');
  writeFileSync(path.join(dir, 'app.html'), '<!DOCTYPE html><html><body>ACP</body></html>');
  writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({
    agents: [{ id: 'mock', name: 'Mock', command: process.execPath, args: [path.join(repoRoot, 'test', 'mock-acp-agent.mjs')] }],
  }));
  const prefsStore = createPrefsStore(dir);
  prefsStore.save({ agent: 'mock', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dir, prefsStore, repo);
  const sessionStore = createSessionStore(dir);
  const agentRegistry = createAgentRegistry({ pluginRoot: repoRoot, dataDir: dir });
  const eventBus = createEventBus();
  const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus });
  const server = createAcpServer({ hub, workspaceStore, eventBus, appHtmlPath: path.join(dir, 'app.html') });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-182-real', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const summaryRes = await client.callTool({
      name: 'acp_delegate',
      arguments: { prompt: 'ping summary mode 182', waitSec: 10, responseMode: 'summary' },
    });
    const sc = summaryRes.structuredContent;
    assert.equal(sc.status, 'completed');
    assert.equal(sc.responseText, undefined);
    assert.ok(sc.sessionId && sc.turnId);
    assert.ok(sc.summary.lastAssistantExcerpt.length > 0);
    assert.match(summaryRes.content[0].text, new RegExp(`sessionId=${sc.sessionId}`));
    assert.match(summaryRes.content[0].text, new RegExp(`turnId=${sc.turnId}`));
    assert.match(summaryRes.content[0].text, /status=completed/);
    assert.ok(summaryRes.content[0].text.includes(sc.summary.lastAssistantExcerpt));

    const fullRes = await client.callTool({
      name: 'acp_delegate',
      arguments: { prompt: 'ping full mode 182', waitSec: 10, responseMode: 'full' },
    });
    assert.match(fullRes.structuredContent.responseText, /ping full mode 182/);
    assert.equal(fullRes.content[0].text, fullRes.structuredContent.responseText);
  } finally {
    await client.close();
    hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- slim rules + skill ----------

test('#182 rules/AGENTS.md is slim (<=35 lines), covers core pattern, keeps legacy phrases', () => {
  const md = readFileSync(path.join(repoRoot, 'rules', 'AGENTS.md'), 'utf8');
  const lines = md.split('\n').filter((l, i, a) => !(i === a.length - 1 && l === ''));
  assert.ok(lines.length >= 25 && lines.length <= 35, `expected 25-35 lines, got ${lines.length}`);
  assert.ok(md.length < 5000, `rules should be much slimmer than the old ~6.3k, got ${md.length}`);
  // Core #182 pattern.
  assert.match(md, /acp_delegate/);
  assert.match(md, /acp_run_set/);
  assert.match(md, /scripts\/acp-run\.mjs/);
  assert.match(md, /responseMode: "summary"/);
  assert.match(md, /verifyCmd/);
  assert.match(md, /`acp-delegate`/);
  assert.match(md, /`acp-headless`/);
  assert.match(md, /[Zz]ero-token/);
  assert.match(md, /--wait-through-permissions/);
  assert.match(md, /--compact/);
  // Legacy phrases asserted by test/mcp-server.test.mjs (#65/#66).
  assert.match(md, /`Open tabs:`/);
  assert.match(md, /sessionId`?\s+to\s+`acp_delegate`/);
  assert.match(md, /reuse the active idle tab/);
  assert.match(md, /`newSession: true`/);
  assert.match(md, /`waitSec: 0` and do NOT call `acp_wait`/);
  assert.match(md, /drop this off to X/);
  assert.match(md, /`scripts\/acp-run\.mjs`/);
  assert.match(md, /`acp-headless`/);
  assert.match(md, /run it in background/);
  assert.match(md, /`queueIfBusy: true`/);
  assert.match(md, /`stageOnly: true`/);
});

test('#182 skills/acp-delegate/SKILL.md carries the detailed guidance moved out of the rules', () => {
  const skillPath = path.join(repoRoot, 'skills', 'acp-delegate', 'SKILL.md');
  const md = readFileSync(skillPath, 'utf8');
  assert.match(md, /^---\nname: acp-delegate\ndescription: .+\n---\n/, 'valid YAML frontmatter');
  assert.match(md, /Tab routing/);
  assert.match(md, /paused/);
  assert.match(md, /`stageOnly: true`/);
  assert.match(md, /`queueIfBusy: true`/);
  assert.match(md, /acp_wait/);
  assert.match(md, /acp_run_set/);
  assert.match(md, /worktree/);
  assert.match(md, /responseMode: "summary"/);
  assert.match(md, /verifyCmd/);
  assert.match(md, /--wait-through-permissions/);
  assert.match(md, /--compact/);
  assert.match(md, /verbose: true/);
  assert.match(md, /acp-headless/);
});

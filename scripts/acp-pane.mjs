#!/usr/bin/env node
// #184: 1-turn CLI that delegates through the authenticated loopback server
// (POST /delegate, see src/server/sse-server.mjs) and immediately awaits the
// returned turn state file via waitForTurnState in THIS process, so the side
// pane can show the turn live while this CLI blocks at zero tokens.
import { readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compactWaitState, waitForTurnState } from './acp-wait.mjs';

export { waitForTurnState };

function defaultDataDir() {
  return (
    process.env.ACP_AGY_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'acp-agy')
  );
}

export function parsePaneArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  const out = {
    prompt: '',
    agent: null,
    model: null,
    effort: null,
    mode: null,
    cwd: null,
    sessionId: null,
    worktree: false,
    baseRef: null,
    verify: null,
    maxRetries: null,
    requireCleanGit: false,
    compact: false,
    timeoutSec: 0,
    format: null, // 'json' | 'text' | null (auto)
    dataDir: null,
    help: false,
  };
  const positionals = [];
  const takeValue = (token, i) => {
    const eq = token.indexOf('=');
    if (eq !== -1) return { value: token.slice(eq + 1), nextIndex: i };
    return { value: args[i + 1], nextIndex: i + 1 };
  };
  const valueFlags = new Set([
    '--agent', '--model', '--effort', '--mode', '--cwd', '--session', '--base-ref',
    '--verify', '--max-retries', '--timeout', '--data-dir',
  ]);

  for (let i = 0; i < args.length; i += 1) {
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
    } else if (token === '--wait-through-permissions' || token === '--wait-through-permission') {
      out.waitThroughPermissions = true;
    } else if (token === '--compact') {
      out.compact = true;
    } else if (token === '--require-clean-git' || token === '--require-clean-git=true') {
      out.requireCleanGit = true;
    } else if (token === '--require-clean-git=false') {
      out.requireCleanGit = false;
    } else if (token === '--worktree' || token === '--worktree=true') {
      out.worktree = true;
    } else if (token === '--worktree=false') {
      out.worktree = false;
    } else if (token.startsWith('--worktree=')) {
      out.worktree = true;
    } else if (token === '--isolate' || token.startsWith('--isolate=')) {
      const { value, nextIndex } = takeValue(token, i);
      if (value === 'worktree') out.worktree = true;
      else if (value) throw new Error(`Unsupported --isolate value: ${value}`);
      i = nextIndex;
    } else if (token.startsWith('--session=')) {
      out.sessionId = token.slice('--session='.length).trim() || null;
    } else {
      const flag = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
      if (!valueFlags.has(flag)) {
        if (token.startsWith('--')) throw new Error(`Unknown flag: ${token}`);
        positionals.push(token);
        continue;
      }
      const { value, nextIndex } = takeValue(token, i);
      if (value === undefined) throw new Error(`Missing value for ${flag}`);
      const text = String(value).trim();
      if (flag === '--agent') out.agent = text || null;
      else if (flag === '--model') out.model = text || null;
      else if (flag === '--effort') out.effort = text || null;
      else if (flag === '--mode') out.mode = text || null;
      else if (flag === '--cwd') out.cwd = text ? path.resolve(text) : null;
      else if (flag === '--session') out.sessionId = text || null;
      else if (flag === '--base-ref') out.baseRef = text || null;
      else if (flag === '--verify') out.verify = text || null;
      else if (flag === '--data-dir') out.dataDir = path.resolve(text);
      else if (flag === '--max-retries') {
        const n = Number(text);
        if (!Number.isFinite(n) || n < 0) throw new Error('--max-retries must be a non-negative number');
        out.maxRetries = Math.floor(n);
      } else if (flag === '--timeout') {
        const n = Number(text);
        if (!Number.isFinite(n) || n < 0) throw new Error('--timeout must be a non-negative number');
        out.timeoutSec = n;
      }
      i = nextIndex;
    }
  }

  out.prompt = positionals.join(' ').trim();
  return out;
}

export function buildDelegateBody(opts = {}) {
  const body = { prompt: String(opts.prompt || '').trim() };
  if (opts.agent) body.agent = String(opts.agent);
  if (opts.model) body.model = String(opts.model);
  if (opts.effort) body.effort = String(opts.effort);
  if (opts.mode) body.mode = String(opts.mode);
  if (opts.cwd) body.cwd = path.resolve(String(opts.cwd));
  const sessionId = opts.sessionId || opts.session || null;
  if (sessionId) body.sessionId = String(sessionId);
  if (opts.worktree) {
    body.worktree = true;
    body.isolate = 'worktree';
  } else if (opts.isolate) {
    body.isolate = String(opts.isolate);
  }
  if (opts.baseRef) body.baseRef = String(opts.baseRef);
  if (opts.verifyCmd || opts.verify) body.verifyCmd = String(opts.verifyCmd || opts.verify);
  if (opts.maxRetries !== null && opts.maxRetries !== undefined) body.maxRetries = Number(opts.maxRetries);
  if (opts.requireCleanGit) body.requireCleanGit = true;
  return body;
}

function isPidAlive(pid, killFn) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killFn(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function readLoopbackInfo(dataDir, { read = readFileSync } = {}) {
  const file = path.join(path.resolve(dataDir), 'loopback.json');
  const parsed = JSON.parse(read(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid loopback file: ${file}`);
  }
  if (typeof parsed.origin !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(parsed.origin)) {
    throw new Error(`Invalid loopback origin in ${file}`);
  }
  if (typeof parsed.token !== 'string' || !parsed.token) {
    throw new Error(`Invalid loopback token in ${file}`);
  }
  return { ...parsed, pid: Number(parsed.pid), loopbackFile: file };
}

export const compactState = compactWaitState;

export function formatPaneState(state, { compact = false, format = null } = {}) {
  if (compact) state = compactState(state);
  const useJson = format ? format === 'json' : !process.stdout.isTTY;
  if (useJson) {
    return `${JSON.stringify(state, null, 2)}\n`;
  }
  const text =
    (typeof state?.responseText === 'string' && state.responseText) ||
    (typeof state?.result?.responseText === 'string' && state.result.responseText) ||
    state?.summary?.lastAssistantExcerpt ||
    state?.result?.summary?.lastAssistantExcerpt ||
    state?.error ||
    '';
  return text ? `${text}\n` : '';
}

function exitCodeForState(state) {
  if (state?.status === 'completed') return state.verification?.passed === false ? 3 : 0;
  if (state?.status === 'needs_permission') return 2;
  if (state?.status === 'timeout') return 124;
  return 1;
}

/**
 * Runs one pane turn: POST /delegate then await the turn state file in-process.
 * Returns { state, code, delegateResult, loopback } and never throws for
 * expected failures (dead server, HTTP errors, waiter outcomes).
 * deps: { fetchFn, waitFn, killFn, readLoopbackFn }
 */
export async function runPaneTurn(opts = {}, deps = {}) {
  const fetchFn = deps.fetchFn || deps.fetch || globalThis.fetch;
  const waitFn = deps.waitFn || deps.waitForTurnState || waitForTurnState;
  const killFn = deps.killFn || process.kill;
  const dataDir = path.resolve(opts.dataDir || deps.dataDir || defaultDataDir());
  const fail = (error, { loopback = null, ...extra } = {}) => ({
    state: { status: 'error', error, ...extra },
    code: 1,
    delegateResult: extra.delegateResult || null,
    loopback,
  });

  if (!String(opts.prompt || '').trim()) return fail('Prompt text is required.');

  let loopback;
  try {
    loopback = deps.readLoopbackFn
      ? deps.readLoopbackFn(dataDir)
      : readLoopbackInfo(dataDir);
  } catch (err) {
    return fail(`Cannot read loopback file in ${dataDir}: ${err?.message || String(err)}`);
  }

  if (!isPidAlive(loopback.pid, killFn)) {
    return fail(`Loopback server PID ${loopback.pid} is not alive; start the ACP panel first.`, { loopback });
  }

  const body = buildDelegateBody(opts);
  let delegateResult;
  try {
    const res = await fetchFn(`${loopback.origin}/delegate`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${loopback.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const text = typeof res?.text === 'function' ? await res.text() : '';
    try {
      delegateResult = text ? JSON.parse(text) : {};
    } catch {
      delegateResult = { status: 'error', error: text || `Delegate HTTP ${res?.status}` };
    }
    if (!res?.ok) {
      const message = delegateResult?.error || `Delegate HTTP ${res?.status}`;
      return fail(message, { delegateResult, loopback, httpStatus: res?.status });
    }
  } catch (err) {
    return fail(err?.message || String(err), { loopback });
  }

  const stateFile = delegateResult?.stateFile;
  if (!stateFile) {
    // Fast-completing or failed turns may have no live waiter to await.
    return {
      state: opts.compact ? compactState(delegateResult) : delegateResult,
      code: exitCodeForState(delegateResult),
      delegateResult,
      loopback,
    };
  }

  const timeoutSec = Number(opts.timeoutSec || 0) || 0;
  const { state, code } = await waitFn({
    file: stateFile, timeoutSec, compact: Boolean(opts.compact),
    waitThroughPermissions: Boolean(opts.waitThroughPermissions),
  });
  return { state, code: code || exitCodeForState(state), delegateResult, loopback };
}

// Convenience wrapper accepting raw argv (parsed here) or a parsed opts object.
export async function runPane(argvOrOpts = [], deps = {}) {
  const opts = Array.isArray(argvOrOpts) ? parsePaneArgs(argvOrOpts) : { ...argvOrOpts };
  return runPaneTurn(opts, deps);
}

function printHelp() {
  console.log(`Usage:
  acp-pane [options] <prompt>

Delegates one turn through the live ACP pane (loopback POST /delegate) and
waits for that turn to finish in this process.

Options:
  --agent <id>          Agent id (claude, codex, opencode, custom)
  --model <id>          Model id override
  --effort <level>      Reasoning effort / thought level
  --mode <mode>         auto, plan, or ask
  --cwd <path>          Working directory for the turn
  --session <id>        Existing session id to continue
  --worktree            Run in an isolated git worktree (isolate: "worktree")
  --base-ref <ref>      Base ref for worktree creation (default HEAD)
  --verify <cmd>        Verification command forwarded to the delegate
  --max-retries <n>     Max verification/retry rounds forwarded to the delegate
  --require-clean-git   Require a clean git tree for the turn
  --wait-through-permissions  Keep waiting during live pane approvals
  --compact             Strip raw responseText from printed JSON (keeps summary)
  --timeout <sec>       Cancel the wait after N seconds (exit 124)
  --json                Output structured JSON (default when stdout is not a TTY)
  --text                Output plain response text
  --data-dir <path>     ACP data dir holding loopback.json (default: $ACP_AGY_DATA_DIR / $PLUGIN_DATA)
Exit codes: 0 completed, 2 needs_permission, 3 verification failed, 1 error, 124 timeout`);
}

function isEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(path.resolve(process.argv[1]));
  } catch {
    return fileURLToPath(metaUrl) === path.resolve(process.argv[1]);
  }
}

if (isEntrypoint(import.meta.url)) {
  try {
    const parsed = parsePaneArgs(process.argv.slice(2));
    if (parsed.help) {
      printHelp();
      process.exit(0);
    }
    if (!parsed.prompt && !process.stdin.isTTY) {
      parsed.prompt = readFileSync(0, 'utf8').trim();
    }
    if (!parsed.prompt) {
      console.error('Missing prompt. Pass prompt text as arguments or via stdin.');
      process.exit(1);
    }
    const { state, code } = await runPaneTurn(parsed);
    const out = formatPaneState(state, { compact: parsed.compact, format: parsed.format });
    if (out) process.stdout.write(out);
    process.exit(code);
  } catch (err) {
    console.error(err?.message || String(err));
    process.exit(1);
  }
}

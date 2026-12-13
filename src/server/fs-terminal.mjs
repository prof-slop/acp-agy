import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readlinkSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

const MAX_SYMLINK_HOPS = 40;
const DEFAULT_MAX_READ_BYTES = 256_000;
const SENSITIVE_HOST_ENV_KEYS = new Set([
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_CREDENTIAL_SCOPE',
  'ANTIGRAVITY_SOURCE_METADATA',
  'ANTIGRAVITY_TRAJECTORY_ID',
  'ANTIGRAVITY_AGENTAPI_EXE',
]);

function sanitizeInheritedEnv(baseEnv = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (SENSITIVE_HOST_ENV_KEYS.has(upper) || upper.startsWith('ANTIGRAVITY_')) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

function truncateTextToBytes(text, limitBytes, totalBytes = Buffer.byteLength(text, 'utf8')) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= limitBytes) return text;
  const partial = buf.subarray(0, limitBytes).toString('utf8');
  return `${partial}\n\n[Truncated: output exceeded ${limitBytes} bytes (total ${totalBytes} bytes)]`;
}

function resolveRealPathWithFallback(targetPath, depth = 0) {
  if (depth > MAX_SYMLINK_HOPS) {
    throw new Error(`Too many symbolic link hops resolving: ${targetPath}`);
  }
  const abs = path.resolve(String(targetPath || ''));
  const pending = [];
  let cursor = abs;

  while (true) {
    let stat = null;
    try {
      stat = lstatSync(cursor);
    } catch {
      stat = null;
    }

    if (stat) {
      if (stat.isSymbolicLink()) {
        const linkTarget = readlinkSync(cursor);
        const resolvedLink = path.resolve(path.dirname(cursor), linkTarget);
        const nextTarget = pending.length > 0 ? path.join(resolvedLink, ...pending) : resolvedLink;
        return resolveRealPathWithFallback(nextTarget, depth + 1);
      }
      let base = cursor;
      try {
        base = realpathSync(cursor);
      } catch {
        base = cursor;
      }
      return pending.length > 0 ? path.join(base, ...pending) : base;
    }

    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return pending.length > 0 ? path.join(cursor, ...pending) : cursor;
    }
    pending.unshift(path.basename(cursor));
    cursor = parent;
  }
}

export function isPathWithinRoots(targetPath, roots = []) {
  if (!targetPath || !Array.isArray(roots) || roots.length === 0) return false;
  const resolvedTarget = resolveRealPathWithFallback(targetPath);
  for (const root of roots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    const resolvedRoot = resolveRealPathWithFallback(root);
    const rel = path.relative(resolvedRoot, resolvedTarget);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

function splitLines(text) {
  if (!text) return [];
  const normalized = String(text).replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

const DIFF_CONTEXT_LINES = 3;

/** LCS line diff of two slices, returned as `{ tag: ' ' | '-' | '+', text }` ops. */
function diffLineOps(before, after) {
  const m = before.length;
  const n = after.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (before[i] === after[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (before[i] === after[j]) {
      ops.push({ tag: ' ', text: before[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ tag: '-', text: before[i] });
      i += 1;
    } else {
      ops.push({ tag: '+', text: after[j] });
      j += 1;
    }
  }
  while (i < m) ops.push({ tag: '-', text: before[i++] });
  while (j < n) ops.push({ tag: '+', text: after[j++] });
  return ops;
}

/** Group ops into unified hunks; `skipped` is the number of unchanged lines preceding ops[0]. */
function formatHunks(ops, skipped) {
  const ranges = [];
  ops.forEach((op, idx) => {
    if (op.tag === ' ') return;
    const start = Math.max(0, idx - DIFF_CONTEXT_LINES);
    const end = Math.min(ops.length, idx + DIFF_CONTEXT_LINES + 1);
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end) last.end = end;
    else ranges.push({ start, end });
  });

  const lines = [];
  let oldLine = skipped + 1;
  let newLine = skipped + 1;
  let cursor = 0;
  const advance = (op) => {
    if (op.tag !== '+') oldLine += 1;
    if (op.tag !== '-') newLine += 1;
  };
  for (const { start, end } of ranges) {
    while (cursor < start) advance(ops[cursor++]);
    const oldStart = oldLine;
    const newStart = newLine;
    const body = [];
    while (cursor < end) {
      const op = ops[cursor++];
      body.push(`${op.tag}${op.text}`);
      advance(op);
    }
    lines.push(`@@ -${oldStart},${oldLine - oldStart} +${newStart},${newLine - newStart} @@`, ...body);
  }
  return lines;
}

export function computeUnifiedDiff(filePath, beforeText = '', afterText = '') {
  const before = splitLines(beforeText);
  const after = splitLines(afterText);
  const header = [`--- a/${filePath}`, `+++ b/${filePath}`];

  // Trim unchanged leading/trailing lines first so small edits in large files stay cheap and exact.
  const shortest = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < shortest && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < shortest - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) {
    suffix += 1;
  }
  const midBefore = before.slice(prefix, before.length - suffix);
  const midAfter = after.slice(prefix, after.length - suffix);

  if (midBefore.length === 0 && midAfter.length === 0) {
    return { diff: '', additions: 0, deletions: 0 };
  }

  // Guard against quadratic memory on massive rewrites
  if (midBefore.length * midAfter.length > 1_000_000) {
    const lines = [
      ...header,
      `@@ -${prefix + 1},${midBefore.length} +${prefix + 1},${midAfter.length} @@`,
      ...midBefore.slice(0, 80).map((l) => `-${l}`),
      ...midAfter.slice(0, 80).map((l) => `+${l}`),
    ];
    return {
      diff: lines.join('\n'),
      additions: midAfter.length,
      deletions: midBefore.length,
    };
  }

  const leadStart = Math.max(0, prefix - DIFF_CONTEXT_LINES);
  const asContext = (text) => ({ tag: ' ', text });
  const ops = [
    ...before.slice(leadStart, prefix).map(asContext),
    ...diffLineOps(midBefore, midAfter),
    ...before.slice(before.length - suffix, before.length - suffix + DIFF_CONTEXT_LINES).map(asContext),
  ];
  return {
    diff: [...header, ...formatHunks(ops, leadStart)].join('\n'),
    additions: ops.filter((op) => op.tag === '+').length,
    deletions: ops.filter((op) => op.tag === '-').length,
  };
}

export function createFsHandler({
  getAllowedRoots,
  getSessionCwd,
  requestApproval,
  onFileWritten,
  maxReadBytes = DEFAULT_MAX_READ_BYTES,
} = {}) {
  const readCap = Math.max(64, Number(maxReadBytes) || DEFAULT_MAX_READ_BYTES);

  function resolveSessionPath(rawPath, params, roots) {
    if (path.isAbsolute(rawPath)) return path.resolve(rawPath);
    const sessionCwd = typeof getSessionCwd === 'function' ? getSessionCwd(params) : null;
    const baseDir = sessionCwd || (Array.isArray(roots) && roots[0]) || process.cwd();
    return path.resolve(baseDir, rawPath);
  }

  async function readTextFile(params = {}) {
    const rawPath = String(params.path || '').trim();
    if (!rawPath) throw new Error('Missing file path');
    const roots = typeof getAllowedRoots === 'function' ? getAllowedRoots(params) : [];
    const filePath = resolveSessionPath(rawPath, params, roots);
    const stat = statSync(filePath);
    if (params.line === undefined && params.limit === undefined) {
      if (stat.size > readCap) {
        const fd = openSync(filePath, 'r');
        try {
          const buf = Buffer.allocUnsafe(readCap);
          const bytesRead = readSync(fd, buf, 0, readCap, 0);
          const partial = buf.subarray(0, bytesRead).toString('utf8');
          return {
            content: `${partial}\n\n[Truncated: output exceeded ${readCap} bytes (total ${stat.size} bytes)]`,
          };
        } finally {
          closeSync(fd);
        }
      }
      return { content: readFileSync(filePath, 'utf8') };
    }
    const raw = readFileSync(filePath, 'utf8');
    const lines = raw.split('\n');
    const startIdx = Math.max(0, (Number(params.line) || 1) - 1);
    const count = params.limit !== undefined ? Math.max(0, Number(params.limit) || 0) : lines.length - startIdx;
    const sliced = lines.slice(startIdx, startIdx + count).join('\n');
    return { content: truncateTextToBytes(sliced, readCap) };
  }

  async function writeTextFile(params = {}) {
    const rawPath = String(params.path || '').trim();
    if (!rawPath) throw new Error('Missing file path');
    const roots = typeof getAllowedRoots === 'function' ? getAllowedRoots(params) : [];
    const absPath = resolveSessionPath(rawPath, params, roots);
    const within = isPathWithinRoots(absPath, roots);

    if (!within) {
      const allowed =
        typeof requestApproval === 'function'
          ? await requestApproval({
              path: absPath,
              resolvedPath: resolveRealPathWithFallback(absPath),
              roots,
              sessionId: params.sessionId || null,
            })
          : false;
      if (!allowed) {
        throw new Error(`Write denied: path "${absPath}" is outside workspace roots`);
      }
    }

    const beforeText = existsSync(absPath) ? readFileSync(absPath, 'utf8') : '';
    const afterText = String(params.content ?? '');
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, afterText, 'utf8');

    const { diff, additions, deletions } = computeUnifiedDiff(absPath, beforeText, afterText);
    if (typeof onFileWritten === 'function') {
      onFileWritten({
        path: absPath,
        sessionId: params.sessionId || null,
        diff,
        additions,
        deletions,
      });
    }
    return {};
  }

  return { readTextFile, writeTextFile };
}

// After a child exits, wait this long for its stdio to drain before settling.
// Normally 'close' fires first; the cap only matters when a background process
// inherited stdout and keeps the pipe open.
const DEFAULT_EXIT_DRAIN_MS = 2_000;

export function createTerminalManager({ maxOutputBytes = 256_000, exitDrainMs = DEFAULT_EXIT_DRAIN_MS } = {}) {
  let nextId = 1;
  const terminals = new Map();

  function appendOutput(entry, chunk) {
    const text = String(chunk || '');
    if (!text) return;
    entry.output += text;
    if (Buffer.byteLength(entry.output, 'utf8') > entry.byteLimit) {
      entry.truncated = true;
      const buf = Buffer.from(entry.output, 'utf8');
      entry.output = buf.subarray(buf.length - entry.byteLimit).toString('utf8');
    }
  }

  function createTerminal(params = {}) {
    const terminalId = `term_${nextId++}`;
    const command = String(params.command || '').trim();
    if (!command) throw new Error('Missing terminal command');
    const args = Array.isArray(params.args) ? params.args.map(String) : [];
    const cwd = typeof params.cwd === 'string' && params.cwd.trim() ? path.resolve(params.cwd) : process.cwd();
    const env = sanitizeInheritedEnv(process.env);
    if (Array.isArray(params.env)) {
      for (const item of params.env) {
        if (item && typeof item.name === 'string') {
          env[item.name] = String(item.value ?? '');
        }
      }
    } else if (params.env && typeof params.env === 'object') {
      Object.assign(env, params.env);
    }

    const byteLimit = Math.max(
      256,
      Math.min(maxOutputBytes, Number(params.outputByteLimit) || maxOutputBytes),
    );

    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: params.shell === true,
    });

    let resolveExit;
    const exitPromise = new Promise((resolve) => {
      resolveExit = resolve;
    });

    const entry = {
      terminalId,
      sessionId: String(params.sessionId || ''),
      child,
      output: '',
      truncated: false,
      byteLimit,
      exitStatus: null,
      exitPromise,
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => appendOutput(entry, chunk));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => appendOutput(entry, chunk));

    let drainTimer = null;
    const finish = (exitCode, signal) => {
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
      if (entry.exitStatus) return;
      entry.exitStatus = {
        exitCode: exitCode ?? null,
        signal: signal ?? null,
      };
      resolveExit(entry.exitStatus);
    };

    child.on('error', (err) => {
      appendOutput(entry, `\n[spawn error] ${err.message}\n`);
      finish(1, null);
    });
    // Settle on 'close' (all stdio drained), not 'exit': on Linux a fast command
    // can exit before its last stdout chunk is read. If a background process
    // keeps the pipe open, fall back to the exit status after a grace period.
    child.on('close', (code, signal) => finish(code, signal));
    child.on('exit', (code, signal) => {
      if (entry.exitStatus || drainTimer) return;
      drainTimer = setTimeout(() => finish(code, signal), exitDrainMs);
    });

    terminals.set(terminalId, entry);
    return { terminalId };
  }

  function terminalOutput({ terminalId } = {}) {
    const entry = terminals.get(terminalId);
    if (!entry) throw new Error(`Unknown terminal: ${terminalId}`);
    return {
      output: entry.output,
      truncated: entry.truncated,
      exitStatus: entry.exitStatus,
    };
  }

  async function waitForTerminalExit({ terminalId } = {}) {
    const entry = terminals.get(terminalId);
    if (!entry) throw new Error(`Unknown terminal: ${terminalId}`);
    return entry.exitPromise;
  }

  function killEntry(entry) {
    if (entry.child && entry.child.exitCode === null && entry.child.signalCode === null) {
      try {
        entry.child.kill('SIGTERM');
      } catch {
        // Ignore
      }
    }
  }

  function killTerminal({ terminalId } = {}) {
    const entry = terminals.get(terminalId);
    if (!entry) return {};
    killEntry(entry);
    return {};
  }

  function releaseTerminal({ terminalId } = {}) {
    const entry = terminals.get(terminalId);
    if (!entry) return {};
    killEntry(entry);
    terminals.delete(terminalId);
    return {};
  }

  function killAllForSession(sessionId) {
    const target = String(sessionId || '');
    for (const [id, entry] of Array.from(terminals.entries())) {
      if (entry.sessionId === target) {
        killEntry(entry);
        terminals.delete(id);
      }
    }
  }

  function closeAll() {
    for (const entry of terminals.values()) {
      killEntry(entry);
    }
    terminals.clear();
  }

  return {
    createTerminal,
    terminalOutput,
    waitForTerminalExit,
    killTerminal,
    releaseTerminal,
    killAllForSession,
    closeAll,
  };
}

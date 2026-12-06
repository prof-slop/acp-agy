// #103: Server-first Git change-set derivation for a workspace/session cwd.
// Uses execFileSync (no shell interpolation, strict timeouts) and bounds patch
// size so large repos/files never blow latency or memory.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export const GIT_TIMEOUT_MS = 4000;
export const MAX_PATCH_BYTES = 48 * 1024;
export const MAX_PATCH_LINES = 400;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_UNTRACKED_FILE_BYTES = 512 * 1024;
const MAX_SUMMARY_FILES = 50;

function emptyNonGit() {
  return {
    isGitRepo: false,
    branch: null,
    files: [],
    totalAdded: 0,
    totalRemoved: 0,
    patch: '',
    truncated: false,
  };
}

function runGit(cwd, args, { timeout = GIT_TIMEOUT_MS, maxBuffer = GIT_MAX_BUFFER } = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function tryGit(cwd, args, opts) {
  try {
    return { ok: true, stdout: runGit(cwd, args, opts) };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function parsePorcelainZ(raw) {
  const entries = [];
  if (!raw) return entries;
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const filePath = token.slice(3);
    let oldPath = null;
    if (x === 'R' || y === 'R' || x === 'C' || y === 'C') {
      oldPath = tokens[i + 1] || null;
      i += 1;
    }
    let status = 'modified';
    const untracked = x === '?' && y === '?';
    if (untracked) status = 'untracked';
    else if (x === 'R' || y === 'R') status = 'renamed';
    else if (x === 'D' || y === 'D') status = 'deleted';
    else if (x === 'A') status = 'added';
    entries.push({ path: filePath, oldPath, status, untracked });
  }
  return entries;
}

function parseNumstatZ(raw, map = new Map()) {
  if (!raw) return map;
  const tokens = raw.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const parts = token.split('\t');
    if (parts.length < 3) continue;
    const addedRaw = parts[0];
    const removedRaw = parts[1];
    let filePath = parts.slice(2).join('\t');
    // Rename format in `git diff --numstat -z`: "added\tremoved\t\0old\0new\0"
    if (filePath === '' && i + 2 < tokens.length) {
      filePath = tokens[i + 2];
      i += 2;
    }
    if (!filePath) continue;
    const binary = addedRaw === '-' || removedRaw === '-';
    const added = binary ? 0 : Number(addedRaw) || 0;
    const removed = binary ? 0 : Number(removedRaw) || 0;
    const prev = map.get(filePath);
    if (prev) {
      map.set(filePath, {
        added: prev.added + added,
        removed: prev.removed + removed,
        binary: prev.binary || binary,
      });
    } else {
      map.set(filePath, { added, removed, binary });
    }
  }
  return map;
}

function inspectUntrackedFile(cwd, relPath) {
  const fullPath = path.join(cwd, relPath);
  try {
    const st = statSync(fullPath);
    if (!st.isFile()) return { added: 0, binary: true, text: null };
    if (st.size > MAX_UNTRACKED_FILE_BYTES) {
      return { added: 0, binary: true, text: null };
    }
    const buf = readFileSync(fullPath);
    const probeLen = Math.min(buf.length, 8192);
    for (let i = 0; i < probeLen; i += 1) {
      if (buf[i] === 0) return { added: 0, binary: true, text: null };
    }
    const text = buf.toString('utf8');
    if (text.length === 0) return { added: 0, binary: false, text: '' };
    const lines = text.split(/\r?\n/);
    const lineCount = text.endsWith('\n') ? lines.length - 1 : lines.length;
    return { added: lineCount, binary: false, text };
  } catch {
    return { added: 0, binary: true, text: null };
  }
}

function buildSyntheticUntrackedPatch(relPath, text) {
  const lines = text.length === 0 ? [] : (text.endsWith('\n') ? text.slice(0, -1) : text).split(/\r?\n/);
  const header = [
    `diff --git a/${relPath} b/${relPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relPath}`,
    `@@ -0,0 +1,${lines.length} @@`,
  ];
  for (const line of lines) {
    header.push(`+${line}`);
  }
  return header.join('\n');
}

function capPatch(rawPatch, maxBytes, maxLines) {
  if (!rawPatch) return { patch: '', truncated: false };
  const lines = rawPatch.split('\n');
  let truncated = false;
  const out = [];
  let bytes = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (i >= maxLines) {
      truncated = true;
      break;
    }
    const line = lines[i];
    const lineBytes = Buffer.byteLength(line, 'utf8') + (out.length > 0 ? 1 : 0);
    if (bytes + lineBytes > maxBytes) {
      truncated = true;
      break;
    }
    out.push(line);
    bytes += lineBytes;
  }
  return { patch: out.join('\n'), truncated };
}

export function getGitChangeset(cwd, opts = {}) {
  const {
    includePatch = true,
    maxPatchBytes = MAX_PATCH_BYTES,
    maxPatchLines = MAX_PATCH_LINES,
  } = opts;

  if (!cwd || typeof cwd !== 'string' || !existsSync(cwd)) {
    return emptyNonGit();
  }

  const inside = tryGit(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return emptyNonGit();
  }

  const topRes = tryGit(cwd, ['rev-parse', '--show-toplevel']);
  const repoRoot = topRes.ok && topRes.stdout.trim() ? topRes.stdout.trim() : cwd;

  const symBranch = tryGit(cwd, ['symbolic-ref', '--short', 'HEAD']);
  let branch = symBranch.ok ? symBranch.stdout.trim() : null;
  if (!branch) {
    const revBranch = tryGit(cwd, ['rev-parse', '--short', 'HEAD']);
    branch = revBranch.ok ? revBranch.stdout.trim() || null : null;
  }

  const hasHead = tryGit(cwd, ['rev-parse', '--verify', 'HEAD']).ok;

  const statusRes = tryGit(cwd, ['status', '--porcelain=v1', '-z', '-uall']);
  const statusEntries = statusRes.ok ? parsePorcelainZ(statusRes.stdout) : [];

  const numstats = new Map();
  if (hasHead) {
    const diffStat = tryGit(cwd, ['diff', 'HEAD', '--numstat', '-z', '-M']);
    if (diffStat.ok) parseNumstatZ(diffStat.stdout, numstats);
  } else {
    const cachedStat = tryGit(cwd, ['diff', '--cached', '--numstat', '-z', '-M']);
    if (cachedStat.ok) parseNumstatZ(cachedStat.stdout, numstats);
    const workStat = tryGit(cwd, ['diff', '--numstat', '-z', '-M']);
    if (workStat.ok) parseNumstatZ(workStat.stdout, numstats);
  }

  const files = [];
  const untrackedTexts = new Map();
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const entry of statusEntries) {
    if (entry.untracked) {
      const info = inspectUntrackedFile(repoRoot, entry.path);
      if (includePatch && !info.binary && info.text !== null) {
        untrackedTexts.set(entry.path, info.text);
      }
      totalAdded += info.added;
      files.push({
        path: entry.path,
        status: 'untracked',
        added: info.added,
        removed: 0,
        untracked: true,
        binary: info.binary,
      });
    } else {
      const stat = numstats.get(entry.path) || { added: 0, removed: 0, binary: false };
      totalAdded += stat.added;
      totalRemoved += stat.removed;
      files.push({
        path: entry.path,
        ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
        status: entry.status,
        added: stat.added,
        removed: stat.removed,
        untracked: false,
        binary: stat.binary,
      });
    }
  }

  if (!includePatch) {
    return {
      isGitRepo: true,
      branch,
      files,
      totalAdded,
      totalRemoved,
      patch: '',
      truncated: false,
    };
  }

  const patchParts = [];
  if (hasHead) {
    const trackedDiff = tryGit(cwd, ['diff', 'HEAD', '--no-color', '-M']);
    if (trackedDiff.ok && trackedDiff.stdout.trim()) {
      patchParts.push(trackedDiff.stdout.trimEnd());
    }
  } else {
    const cachedDiff = tryGit(cwd, ['diff', '--cached', '--no-color', '-M']);
    if (cachedDiff.ok && cachedDiff.stdout.trim()) {
      patchParts.push(cachedDiff.stdout.trimEnd());
    }
    const workDiff = tryGit(cwd, ['diff', '--no-color', '-M']);
    if (workDiff.ok && workDiff.stdout.trim()) {
      patchParts.push(workDiff.stdout.trimEnd());
    }
  }

  for (const [relPath, text] of untrackedTexts.entries()) {
    patchParts.push(buildSyntheticUntrackedPatch(relPath, text));
  }

  const { patch, truncated } = capPatch(patchParts.join('\n'), maxPatchBytes, maxPatchLines);

  return {
    isGitRepo: true,
    branch,
    files,
    totalAdded,
    totalRemoved,
    patch,
    truncated,
  };
}

export function getGitChangesetSummary(cwd, { maxFiles = MAX_SUMMARY_FILES } = {}) {
  const full = getGitChangeset(cwd, { includePatch: false });
  if (!full.isGitRepo) {
    return {
      isGitRepo: false,
      branch: null,
      files: [],
      totalAdded: 0,
      totalRemoved: 0,
    };
  }
  const files = full.files.slice(0, maxFiles);
  return {
    isGitRepo: true,
    branch: full.branch,
    files,
    ...(full.files.length > maxFiles ? { filesTruncated: full.files.length - maxFiles } : {}),
    totalAdded: full.totalAdded,
    totalRemoved: full.totalRemoved,
  };
}

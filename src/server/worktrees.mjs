// #25: Git worktree lifecycle manager for isolated ACP sessions and Run-Sets.
// Uses execFileSync('git', ...) exclusively (no shell interpolation, strict timeouts).
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export const GIT_WORKTREE_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
const SESSION_ID_RE = /^[a-zA-Z0-9._-]+$/;

function runGit(cwd, args, { timeout = GIT_WORKTREE_TIMEOUT_MS } = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function tryGit(cwd, args, opts) {
  try {
    return { ok: true, stdout: runGit(cwd, args, opts), error: null };
  } catch (err) {
    const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
    return { ok: false, stdout: '', error: stderr || err?.message || String(err) };
  }
}

export function canonicalPath(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return '';
  const abs = path.resolve(targetPath.trim());
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function isSamePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a.trim() || !b.trim()) return false;
  const absA = path.resolve(a.trim());
  const absB = path.resolve(b.trim());
  if (absA === absB) return true;
  return canonicalPath(absA) === canonicalPath(absB);
}

function validateSessionId(sessionId) {
  const cleaned = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!cleaned || cleaned === '.' || cleaned === '..' || !SESSION_ID_RE.test(cleaned)) {
    throw new Error(`Invalid sessionId for worktree isolation: "${sessionId}"`);
  }
  return cleaned;
}

export function resolveGitRepoRoot(repoCwd) {
  const cleaned = typeof repoCwd === 'string' && repoCwd.trim() ? path.resolve(repoCwd.trim()) : null;
  if (!cleaned || !existsSync(cleaned)) {
    throw new Error(`Cannot create worktree: "${repoCwd}" does not exist or is not a git repository`);
  }
  const inside = tryGit(cleaned, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    throw new Error(`Cannot create worktree: "${cleaned}" is not a git repository`);
  }
  const top = tryGit(cleaned, ['rev-parse', '--show-toplevel']);
  if (!top.ok || !top.stdout.trim()) {
    throw new Error(`Cannot create worktree: failed to resolve git root for "${cleaned}"`);
  }
  return path.resolve(top.stdout.trim());
}

export function validateBaseRef(repoRoot, baseRef = 'HEAD') {
  const ref = typeof baseRef === 'string' && baseRef.trim() ? baseRef.trim() : 'HEAD';
  if (ref.startsWith('-')) {
    throw new Error(`Invalid baseRef "${ref}": ref must not start with "-"`);
  }
  const check = tryGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (!check.ok || !check.stdout.trim()) {
    throw new Error(`Invalid baseRef "${ref}" in git repository "${repoRoot}"`);
  }
  return ref;
}

function worktreesDirFor(dataDir) {
  return path.join(path.resolve(dataDir), 'worktrees');
}

function manifestPathFor(dataDir) {
  return path.join(worktreesDirFor(dataDir), 'manifest.json');
}

function readManifest(dataDir) {
  const filePath = manifestPathFor(dataDir);
  try {
    if (!existsSync(filePath)) return { worktrees: {} };
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.worktrees && typeof parsed.worktrees === 'object' && !Array.isArray(parsed.worktrees)) {
      return { worktrees: { ...parsed.worktrees } };
    }
  } catch {
    // Ignore malformed manifest; treat as empty
  }
  return { worktrees: {} };
}

function writeManifestAtomic(dataDir, manifest) {
  const dir = worktreesDirFor(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Permissions may be unsupported on some platforms
  }
  const filePath = manifestPathFor(dataDir);
  const tmpPath = path.join(dir, `.manifest.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  renameSync(tmpPath, filePath);
}

// #183: unlink a bootstrapped node_modules symlink before any recursive
// worktree removal so cleanup can never follow it into the main repo.
export function removeNodeModulesSymlink(worktreePath) {
  try {
    if (!worktreePath) return false;
    if (!lstatSync(worktreePath).isDirectory()) return false;
    const target = path.join(path.resolve(worktreePath), 'node_modules');
    let st;
    try {
      st = lstatSync(target);
    } catch {
      return false;
    }
    if (!st.isSymbolicLink()) return false;
    unlinkSync(target);
    return true;
  } catch {
    return false;
  }
}

export function bootstrapNodeModules(repoRoot, worktreePath) {
  try {
    const src = path.join(repoRoot, 'node_modules');
    const dest = path.join(worktreePath, 'node_modules');
    let srcStat;
    try {
      srcStat = statSync(src);
    } catch {
      return false;
    }
    if (!srcStat.isDirectory()) return false;
    try {
      lstatSync(dest);
      return false;
    } catch {
      // dest does not exist yet — create the symlink below.
    }
    symlinkSync(realpathSync(src), dest, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    // Non-fatal: agents can still run, they just won't see shared deps.
    return false;
  }
}

export function createSessionWorktree({ repoCwd, dataDir, sessionId, baseRef = 'HEAD', bootstrapDeps = true } = {}) {
  if (!dataDir || typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new Error('dataDir is required to create an isolated worktree');
  }
  const safeId = validateSessionId(sessionId);
  const repoRoot = resolveGitRepoRoot(repoCwd);
  const resolvedBaseRef = validateBaseRef(repoRoot, baseRef);
  const branch = `acp/${safeId}`;
  const worktreesDir = worktreesDirFor(dataDir);
  mkdirSync(worktreesDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(worktreesDir, 0o700);
  } catch {
    // Ignore chmod failures
  }
  const worktreePath = path.join(worktreesDir, safeId);
  if (existsSync(worktreePath)) {
    throw new Error(`Worktree path already exists for session "${safeId}": ${worktreePath}`);
  }

  const addRes = tryGit(repoRoot, ['worktree', 'add', '-b', branch, worktreePath, resolvedBaseRef]);
  if (!addRes.ok) {
    throw new Error(`Failed to create git worktree (${branch} at ${resolvedBaseRef}): ${addRes.error}`);
  }

  // #183: share the main checkout's gitignored node_modules so test/build
  // commands work in fresh worktrees without a reinstall.
  const bootstrappedDeps = bootstrapDeps !== false ? bootstrapNodeModules(repoRoot, worktreePath) : false;

  const manifest = readManifest(dataDir);
  manifest.worktrees[safeId] = {
    sessionId: safeId,
    branch,
    worktreePath,
    repoRoot,
    baseRef: resolvedBaseRef,
    bootstrappedDeps,
    createdAt: Date.now(),
  };
  writeManifestAtomic(dataDir, manifest);

  return {
    sessionId: safeId,
    worktreePath,
    branch,
    repoRoot,
    baseRef: resolvedBaseRef,
    bootstrappedDeps,
  };
}

function inferRepoRootFromWorktreeDir(worktreeDir) {
  try {
    const gitFile = path.join(worktreeDir, '.git');
    if (!existsSync(gitFile) || !statSync(gitFile).isFile()) return null;
    const text = readFileSync(gitFile, 'utf8');
    const match = text.match(/^\s*gitdir:\s*(.+)\s*$/m);
    if (!match) return null;
    const gitDir = path.resolve(worktreeDir, match[1].trim());
    // Typical layout: <repoRoot>/.git/worktrees/<name>
    const worktreesParent = path.dirname(gitDir);
    if (path.basename(worktreesParent) === 'worktrees') {
      const dotGit = path.dirname(worktreesParent);
      if (path.basename(dotGit) === '.git') {
        const candidate = path.dirname(dotGit);
        if (existsSync(candidate)) return candidate;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function removeSessionWorktree(worktreePath, repoRoot, { dataDir, sessionId, deleteBranch = false, branch } = {}) {
  let removed = false;
  let error = null;
  const resolvedWt = typeof worktreePath === 'string' && worktreePath.trim() ? path.resolve(worktreePath.trim()) : null;
  const resolvedRepo =
    (typeof repoRoot === 'string' && repoRoot.trim() ? path.resolve(repoRoot.trim()) : null) ||
    (resolvedWt ? inferRepoRootFromWorktreeDir(resolvedWt) : null);

  try {
    // #183: drop the node_modules symlink first so neither git nor rmSync
    // can ever delete the main checkout's real node_modules.
    if (resolvedWt) removeNodeModulesSymlink(resolvedWt);
    if (resolvedRepo && existsSync(resolvedRepo)) {
      if (resolvedWt) {
        const rmRes = tryGit(resolvedRepo, ['worktree', 'remove', '--force', resolvedWt]);
        if (rmRes.ok) removed = true;
      }
      tryGit(resolvedRepo, ['worktree', 'prune']);
      if (deleteBranch && typeof branch === 'string' && branch.trim() && !branch.trim().startsWith('-')) {
        tryGit(resolvedRepo, ['branch', '-D', branch.trim()]);
      }
    }
    if (resolvedWt && existsSync(resolvedWt)) {
      removeNodeModulesSymlink(resolvedWt);
      rmSync(resolvedWt, { recursive: true, force: true });
      removed = true;
      if (resolvedRepo && existsSync(resolvedRepo)) {
        tryGit(resolvedRepo, ['worktree', 'prune']);
      }
    }
    if (dataDir && sessionId) {
      const manifest = readManifest(dataDir);
      if (manifest.worktrees[sessionId]) {
        delete manifest.worktrees[sessionId];
        writeManifestAtomic(dataDir, manifest);
      }
    }
  } catch (err) {
    error = err?.message || String(err);
  }
  return { ok: !error, removed, ...(error ? { error } : {}) };
}

function readActiveSessionIdsFromDisk(dataDir) {
  const ids = new Set();
  const indexPath = path.join(path.resolve(dataDir), 'sessions.json');
  try {
    if (!existsSync(indexPath)) return ids;
    const parsed = JSON.parse(readFileSync(indexPath, 'utf8'));
    if (parsed && Array.isArray(parsed.sessions)) {
      for (const s of parsed.sessions) {
        if (s && typeof s.sessionId === 'string' && s.sessionId.trim()) {
          ids.add(s.sessionId.trim());
        }
      }
    }
  } catch {
    // Ignore unreadable index
  }
  return ids;
}

export function preserveSessionWorktree(dataDir, sessionId) {
  const manifest = readManifest(dataDir);
  const entry = manifest.worktrees[sessionId];
  if (!entry || entry.preserveOnDelete) return;
  entry.preserveOnDelete = true;
  writeManifestAtomic(dataDir, manifest);
}

export function pruneStaleWorktrees(dataDir, { activeSessionIds } = {}) {
  const pruned = [];
  const kept = [];
  if (!dataDir || typeof dataDir !== 'string' || !dataDir.trim()) {
    return { pruned, kept };
  }
  try {
    const worktreesDir = worktreesDirFor(dataDir);
    if (!existsSync(worktreesDir)) {
      return { pruned, kept };
    }

    let activeSet;
    if (typeof activeSessionIds === 'function') {
      activeSet = new Set(activeSessionIds());
    } else if (activeSessionIds instanceof Set) {
      activeSet = activeSessionIds;
    } else if (Array.isArray(activeSessionIds)) {
      activeSet = new Set(activeSessionIds);
    } else {
      activeSet = readActiveSessionIdsFromDisk(dataDir);
    }

    const manifest = readManifest(dataDir);
    const repoRootsToPrune = new Set();
    let manifestDirty = false;
    const handledIds = new Set();

    for (const [sid, meta] of Object.entries(manifest.worktrees)) {
      handledIds.add(sid);
      if (activeSet.has(sid) || meta?.preserveOnDelete) {
        kept.push(sid);
        continue;
      }
      const wtPath = meta?.worktreePath ? path.resolve(meta.worktreePath) : path.join(worktreesDir, sid);
      if (!SESSION_ID_RE.test(sid) || sid === '.' || sid === '..' || wtPath !== path.join(worktreesDir, sid)) continue;
      const repoRoot = meta?.repoRoot ? path.resolve(meta.repoRoot) : inferRepoRootFromWorktreeDir(wtPath);
      removeNodeModulesSymlink(wtPath);
      if (repoRoot && existsSync(repoRoot)) {
        tryGit(repoRoot, ['worktree', 'remove', '--force', wtPath]);
        repoRootsToPrune.add(repoRoot);
      }
      if (existsSync(wtPath)) {
        try {
          removeNodeModulesSymlink(wtPath);
          rmSync(wtPath, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup
        }
      }
      delete manifest.worktrees[sid];
      manifestDirty = true;
      pruned.push(sid);
    }

    // Also clean up any orphaned directories under <dataDir>/worktrees/ not tracked in manifest.
    let entries = [];
    try {
      entries = readdirSync(worktreesDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      const name = entry.name;
      if (name === 'manifest.json' || name.startsWith('.')) continue;
      if (!entry.isDirectory()) continue;
      if (handledIds.has(name)) continue;
      if (activeSet.has(name)) {
        kept.push(name);
        continue;
      }
      const orphanDir = path.join(worktreesDir, name);
      const repoRoot = inferRepoRootFromWorktreeDir(orphanDir);
      removeNodeModulesSymlink(orphanDir);
      if (repoRoot && existsSync(repoRoot)) {
        tryGit(repoRoot, ['worktree', 'remove', '--force', orphanDir]);
        repoRootsToPrune.add(repoRoot);
      }
      if (existsSync(orphanDir)) {
        try {
          removeNodeModulesSymlink(orphanDir);
          rmSync(orphanDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup
        }
      }
      pruned.push(name);
    }

    for (const repoRoot of repoRootsToPrune) {
      tryGit(repoRoot, ['worktree', 'prune']);
    }

    if (manifestDirty && existsSync(manifestPathFor(dataDir))) {
      writeManifestAtomic(dataDir, manifest);
    }
  } catch {
    // Startup pruning is strictly non-fatal
  }
  return { pruned, kept };
}

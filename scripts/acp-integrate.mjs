#!/usr/bin/env node
// #184: deterministic git integrator CLI.
// Cherry-picks each branch's commits (baseRef..branch, in order) onto the
// current tree — or onto a clean integration worktree when --target-branch
// is given — aborting cleanly on conflict. Optionally verifies once and,
// only on full success with --cleanup, removes integrated worktrees/branches.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { bootstrapNodeModules, isSamePath } from '../src/server/worktrees.mjs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function defaultDataDir() {
  return (
    process.env.ACP_AGY_DATA_DIR ||
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'acp-agy')
  );
}

const MAX_VERIFY_OUTPUT_CHARS = 4000;

function truncateOutput(text) {
  const s = String(text || '');
  if (s.length <= MAX_VERIFY_OUTPUT_CHARS) return s;
  const head = Math.floor(MAX_VERIFY_OUTPUT_CHARS * 0.4);
  const tail = MAX_VERIFY_OUTPUT_CHARS - head;
  return `${s.slice(0, head)}\n...[truncated ${s.length - MAX_VERIFY_OUTPUT_CHARS} chars]...\n${s.slice(s.length - tail)}`;
}

function tryGit(cwd, args, { timeout = 60_000 } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : '';
  if (result.error) return { ok: false, stdout, error: result.error.message, exitCode: 1 };
  return {
    ok: result.status === 0,
    stdout,
    error: result.status === 0 ? null : (stderr || `git ${args.join(' ')} exited ${result.status}`),
    exitCode: typeof result.status === 'number' ? result.status : 1,
  };
}

function gitOrThrow(cwd, args) {
  const res = tryGit(cwd, args);
  if (!res.ok) throw new Error(`git ${args.join(' ')} failed: ${res.error}`);
  return res.stdout;
}

export function resolveRepoRoot(cwd) {
  const target = path.resolve(cwd || process.cwd());
  if (!existsSync(target)) throw new Error(`Repository "${target}" does not exist`);
  const inside = tryGit(target, ['rev-parse', '--is-inside-work-tree']);
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    throw new Error(`"${target}" is not a git repository`);
  }
  const top = tryGit(target, ['rev-parse', '--show-toplevel']);
  if (!top.ok || !top.stdout.trim()) throw new Error(`Cannot resolve git root for "${target}"`);
  return path.resolve(top.stdout.trim());
}

function assertRef(name, label) {
  const ref = typeof name === 'string' ? name.trim() : '';
  if (!ref) throw new Error(`${label} is required`);
  if (ref.startsWith('-')) throw new Error(`Invalid ${label} "${ref}": must not start with "-"`);
  return ref;
}

export function runVerifyCommand(command, cwd) {
  const result = spawnSync(command, {
    cwd,
    shell: true,
    encoding: 'utf8',
    timeout: 10 * 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const output = truncateOutput(`${result.stdout || ''}${result.stderr || ''}`);
  if (result.error) {
    return { command, status: 'failed', exitCode: 1, output: truncateOutput(`${output}\n${result.error.message}`) };
  }
  const exitCode = typeof result.status === 'number' ? result.status : 1;
  return { command, status: exitCode === 0 ? 'passed' : 'failed', exitCode, output };
}

/**
 * Extracts completed task branches (+ worktreePaths) from a Run-Set
 * batch_*.json payload, in task order (index ascending when present).
 */
export function parseBatchBranches(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Batch file must contain a JSON object');
  }
  let items = null;
  if (Array.isArray(parsed.tasks)) items = parsed.tasks;
  else if (Array.isArray(parsed.branches)) items = parsed.branches;
  else if (Array.isArray(parsed.results)) items = parsed.results;
  else if (parsed.branch && parsed.status) items = [parsed];
  else throw new Error('Batch file has no tasks/branches array to integrate');

  const entries = [];
  for (const item of items) {
    if (typeof item === 'string') {
      entries.push({ branch: item.trim(), worktreePath: null, index: entries.length });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    if (typeof item.status === 'string' && item.status && item.status !== 'completed') continue;
    if (item.verification?.passed === false || item.verification?.status === 'failed' || item.approved === false) continue;
    const branch = typeof item.branch === 'string' ? item.branch.trim() : '';
    if (!branch) continue;
    entries.push({
      branch,
      worktreePath: typeof item.worktreePath === 'string' && item.worktreePath.trim()
        ? path.resolve(item.worktreePath.trim())
        : null,
      index: Number.isFinite(Number(item.index)) ? Number(item.index) : entries.length,
    });
  }
  entries.sort((a, b) => a.index - b.index);
  return entries;
}

export function readBatchFile(batchFile) {
  const file = path.resolve(String(batchFile));
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`Cannot read batch file "${file}": ${err?.message || String(err)}`);
  }
  return { parsed, entries: parseBatchBranches(parsed) };
}

function listWorktrees(repoRoot) {
  const res = tryGit(repoRoot, ['worktree', 'list', '--porcelain']);
  if (!res.ok) return [];
  const out = [];
  let current = null;
  for (const line of res.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      current = { worktreePath: path.resolve(line.slice('worktree '.length).trim()), branch: null };
      out.push(current);
    } else if (line.startsWith('branch refs/heads/') && current) {
      current.branch = line.slice('branch refs/heads/'.length).trim();
    }
  }
  return out;
}

function removeWorktree(repoRoot, worktreePath) {
  // Git refuses dirty, locked and unregistered paths. Never bypass that check.
  return tryGit(repoRoot, ['worktree', 'remove', worktreePath]).ok;
}

function sanitizeForPath(name) {
  return String(name).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'integration';
}

export function integrateExitCode(result) {
  if (!result) return 1;
  if (result.status === 'completed') return 0;
  if (result.status === 'conflict') return 2;
  if (result.status === 'verify_failed') return 3;
  return 1;
}

/**
 * Cherry-picks `branches` (or a Run-Set batch file) onto the target tree.
 * opts: { branches, batchFile, cwd|repoRoot, baseRef, targetBranch, verify, cleanup, dataDir }
 * deps: { runVerify }
 */
export function integrateBranches(opts = {}, deps = {}) {
  const runVerify = deps.runVerify || deps.verifyFn || opts.runVerify || opts.verifyFn || runVerifyCommand;
  const repoRoot = resolveRepoRoot(opts.cwd || opts.repoRoot || opts.repo || process.cwd());

  // --- collect branches (explicit list and/or Run-Set batch file) ----------
  let batchEntries = [];
  let batchParsed = null;
  if (opts.batchFile) {
    const { parsed, entries } = readBatchFile(opts.batchFile);
    batchParsed = parsed;
    batchEntries = entries;
  }

  // Explicit --base-ref wins; otherwise a batch file's baseRef; otherwise HEAD.
  let baseRef = opts.baseRef ? assertRef(opts.baseRef, 'baseRef') : null;
  if (!baseRef && batchParsed && typeof batchParsed.baseRef === 'string' && batchParsed.baseRef.trim()) {
    baseRef = assertRef(batchParsed.baseRef, 'baseRef');
  }
  if (!baseRef) baseRef = 'HEAD';

  const baseCheck = tryGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]);
  if (!baseCheck.ok || !baseCheck.stdout.trim()) {
    throw new Error(`Invalid baseRef "${baseRef}" in git repository "${repoRoot}"`);
  }
  const baseSha = baseCheck.stdout.trim();

  const explicit = [];
  const pushBranch = (raw) => {
    const b = typeof raw === 'string' ? raw.trim() : '';
    if (b) explicit.push(assertRef(b, 'branch'));
  };
  if (Array.isArray(opts.branches)) {
    for (const item of opts.branches) {
      if (typeof item === 'string') for (const part of item.split(',')) pushBranch(part);
      else if (item && typeof item === 'object' && item.branch) pushBranch(item.branch);
    }
  } else if (typeof opts.branches === 'string') {
    for (const part of opts.branches.split(',')) pushBranch(part);
  }

  const branches = [...new Set([...batchEntries.map(e => assertRef(e.branch, 'branch')), ...explicit])];
  if (!branches.length) throw new Error('No branches to integrate: pass --branches or --batch-file');
  const tips = new Map();
  for (const branch of branches) {
    const ref = `refs/heads/${branch}`;
    if (!tryGit(repoRoot, ['check-ref-format', ref]).ok) throw new Error(`Invalid branch "${branch}"`);
    const check = tryGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (!check.ok) throw new Error(`Branch "${branch}" does not exist in "${repoRoot}"`);
    tips.set(branch, check.stdout.trim());
  }

  const verifyCommand = typeof opts.verify === 'string' && opts.verify.trim() ? opts.verify.trim() : null;
  const targetBranch = opts.targetBranch ? assertRef(opts.targetBranch, 'targetBranch') : null;

  // --- integration tree ------------------------------------------------------
  let integrationCwd = repoRoot;
  let integrationWorktreePath = null;
  if (targetBranch) {
    if (tips.has(targetBranch) || !tryGit(repoRoot, ['check-ref-format', `refs/heads/${targetBranch}`]).ok) {
      throw new Error(`Invalid targetBranch "${targetBranch}"`);
    }
    const dataDir = path.resolve(opts.dataDir || defaultDataDir());
    const parent = path.join(dataDir, 'cli', 'worktrees');
    mkdirSync(parent, { recursive: true });
    integrationWorktreePath = path.join(parent, `integrate-${sanitizeForPath(targetBranch)}-${randomBytes(4).toString('hex')}`);
    const existing = tryGit(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${targetBranch}^{commit}`]);
    let res;
    if (existing.ok && existing.stdout.trim()) {
      res = tryGit(repoRoot, ['worktree', 'add', integrationWorktreePath, targetBranch]);
    } else {
      res = tryGit(repoRoot, ['worktree', 'add', '-b', targetBranch, integrationWorktreePath, baseSha]);
    }
    if (!res.ok) {
      throw new Error(`Failed to create integration worktree for "${targetBranch}": ${res.error}`);
    }
    integrationCwd = integrationWorktreePath;
    bootstrapNodeModules(repoRoot, integrationCwd);
  } else {
    const status = gitOrThrow(repoRoot, ['status', '--porcelain', '--untracked-files=no']);
    if (status.trim() || tryGit(repoRoot, ['rev-parse', '--verify', 'CHERRY_PICK_HEAD']).ok) {
      throw new Error('Integration requires a clean index and working tree with no cherry-pick in progress');
    }
  }

  const targetFields = targetBranch
    ? { targetBranch, integrationWorktreePath, worktreePath: integrationWorktreePath }
    : {};

  // --- cherry-pick in order ---------------------------------------------------
  const commits = [];
  const integratedBranches = [];

  for (let i = 0; i < branches.length; i += 1) {
    const branch = branches[i];
    const range = tryGit(integrationCwd, ['rev-list', '--reverse', `${baseSha}..${tips.get(branch)}`]);
    if (!range.ok) throw new Error(`Cannot list commits for branch "${branch}": ${range.error}`);
    const shas = range.stdout.split('\n').map((s) => s.trim()).filter(Boolean);

    let failed = false;
    for (const sha of shas) {
      if (commits.includes(sha)) continue;
      const pick = tryGit(integrationCwd, ['cherry-pick', sha]);
      if (!pick.ok) {
        failed = true;
        break;
      }
      commits.push(sha);
    }

    if (failed) {
      let conflictingFiles = [];
      const unmerged = tryGit(integrationCwd, ['diff', '--name-only', '--diff-filter=U']);
      if (unmerged.ok) conflictingFiles = unmerged.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
      if (conflictingFiles.length === 0) {
        const status = tryGit(integrationCwd, ['status', '--porcelain']);
        if (status.ok) {
          conflictingFiles = status.stdout
            .split('\n')
            .filter((l) => l.startsWith('UU') || l.startsWith('AA') || l.startsWith('DD') || l.includes('U'))
            .map((l) => l.slice(3).trim().replace(/^"|"$/g, ''))
            .filter(Boolean);
        }
      }
      // Never leave the repo mid-cherry-pick.
      tryGit(integrationCwd, ['cherry-pick', '--abort']);
      return {
        status: 'conflict',
        branch,
        conflictingFiles,
        integratedBranches: [...integratedBranches],
        remainingBranches: branches.slice(i),
        commits: [...commits],
        cleanedUp: false,
        ...targetFields,
      };
    }

    integratedBranches.push(branch);
  }

  // --- optional verification (once) -------------------------------------------
  let verification = null;
  if (verifyCommand) {
    let res;
    try {
      res = runVerify(verifyCommand, integrationCwd);
    } catch (err) {
      res = { command: verifyCommand, status: 'failed', exitCode: 1, output: err?.message || String(err) };
    }
    verification = {
      command: verifyCommand,
      status: res?.status === 'passed' ? 'passed' : 'failed',
      exitCode: typeof res?.exitCode === 'number' ? res.exitCode : (res?.status === 'passed' ? 0 : 1),
      output: truncateOutput(res?.output || ''),
    };
    if (verification.status !== 'passed') {
      return {
        status: 'verify_failed',
        integratedBranches: [...branches],
        commits: [...commits],
        verification,
        cleanedUp: false,
        ...targetFields,
      };
    }
  }

  // --- optional cleanup (only after full success) -----------------------------
  let cleanedUp = false;
  const removedBranches = [];
  const removedWorktrees = [];
  if (opts.cleanup) {
    // Batch paths are untrusted hints. Only Git can identify a source checkout.
    const sources = listWorktrees(repoRoot).slice(1); // exclude the primary checkout
    cleanedUp = true;
    for (const branch of branches) {
      const tip = gitOrThrow(repoRoot, ['rev-parse', '--verify', `refs/heads/${branch}`]).trim();
      if (branch === targetBranch || tip !== tips.get(branch)) {
        cleanedUp = false;
        continue;
      }
      const source = sources.find(wt => wt.branch === branch);
      if (source) {
        const dir = source.worktreePath;
        if (isSamePath(dir, repoRoot) || isSamePath(dir, integrationCwd) || !removeWorktree(repoRoot, dir)) {
          cleanedUp = false;
          continue;
        }
        removedWorktrees.push(dir);
      }
      if (tryGit(repoRoot, ['branch', '-D', '--', branch]).ok) removedBranches.push(branch);
      else cleanedUp = false;
    }
    if (integrationWorktreePath) {
      if (removeWorktree(repoRoot, integrationWorktreePath)) removedWorktrees.push(integrationWorktreePath);
      else cleanedUp = false;
    }
  }

  return {
    status: 'completed',
    integratedBranches: [...branches],
    commits: [...commits],
    verification,
    cleanedUp,
    ...(opts.cleanup ? { removedBranches, removedWorktrees } : {}),
    ...targetFields,
  };
}

export function parseIntegrateArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  const out = {
    branches: [],
    batchFile: null,
    cwd: process.cwd(),
    baseRef: 'HEAD',
    baseRefExplicit: false,
    targetBranch: null,
    verify: null,
    cleanup: false,
    dataDir: null,
    help: false,
  };
  const positionals = [];
  const takeValue = (token, i) => {
    const eq = token.indexOf('=');
    if (eq !== -1) return { value: token.slice(eq + 1), nextIndex: i };
    return { value: args[i + 1], nextIndex: i + 1 };
  };

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    const flag = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
    if (token === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    } else if (flag === '-h' || flag === '--help') {
      out.help = true;
    } else if (flag === '--json' || flag === '--text') {
      // Output is always compact JSON; accepted for symmetry.
    } else if (token === '--cleanup' || token === '--cleanup=true') {
      out.cleanup = true;
    } else if (token === '--cleanup=false') {
      out.cleanup = false;
    } else if (token.startsWith('--')) {
      const knownValueFlags = new Set([
        '--branches', '--branch', '--batch-file', '--cwd', '--repo', '--repo-root',
        '--base-ref', '--base', '--target-branch', '--target', '--verify', '--data-dir',
      ]);
      if (!knownValueFlags.has(flag)) throw new Error(`Unknown flag: ${token}`);
      const { value, nextIndex } = takeValue(token, i);
      if (value === undefined) throw new Error(`Missing value for ${flag}`);
      const text = String(value).trim();
      switch (flag) {
        case '--branches': {
          for (const part of text.split(',')) {
            const b = part.trim();
            if (b) out.branches.push(b);
          }
          break;
        }
        case '--branch': if (text) out.branches.push(text); break;
        case '--batch-file': out.batchFile = path.resolve(text); break;
        case '--cwd': case '--repo': case '--repo-root': out.cwd = path.resolve(text); break;
        case '--base-ref': out.baseRef = text || 'HEAD'; out.baseRefExplicit = true; break;
        case '--base': out.baseRef = text || 'HEAD'; out.baseRefExplicit = true; break;
        case '--target-branch': case '--target': out.targetBranch = text || null; break;
        case '--verify': out.verify = text || null; break;
        case '--data-dir': out.dataDir = path.resolve(text); break;
        default: throw new Error(`Unknown flag: ${token}`);
      }
      i = nextIndex;
    } else {
      positionals.push(token);
    }
  }

  for (const p of positionals) {
    for (const part of p.split(',')) {
      const b = part.trim();
      if (b) out.branches.push(b);
    }
  }
  return out;
}

function printHelp() {
  console.log(`Usage:
  acp-integrate --branches <b1,b2,...> [options]
  acp-integrate --batch-file <batch_*.json> [options]

Cherry-picks each branch's commits (baseRef..branch) in order. On conflict the
in-progress cherry-pick is aborted and a JSON report is printed.

Options:
  --branches <list>      Comma-separated branches (repeatable)
  --batch-file <path>    Pipeline report or Run-Set batch_*.json (completed tasks, in task order)
  --cwd <path>           Repository root (default: current directory)
  --base-ref <ref>       Base ref for commit ranges (default HEAD)
  --target-branch <name> Integrate onto this branch in a clean worktree
                         instead of mutating the current (possibly dirty) tree
  --verify <cmd>         Run once after all cherry-picks succeed
  --cleanup              On full success only: remove integrated worktrees
                         and delete the integrated branches
  --data-dir <path>      ACP data dir for integration worktrees (default: $ACP_AGY_DATA_DIR / $PLUGIN_DATA)
  --json                 Accepted; output is always compact JSON
Exit codes: 0 completed, 2 conflict, 3 verify_failed, 1 error`);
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
  let parsed = null;
  try {
    parsed = parseIntegrateArgs(process.argv.slice(2));
    if (parsed.help) {
      printHelp();
      process.exit(0);
    }
    const result = integrateBranches({
      branches: parsed.branches,
      batchFile: parsed.batchFile,
      cwd: parsed.cwd,
      ...(parsed.baseRefExplicit ? { baseRef: parsed.baseRef } : {}),
      targetBranch: parsed.targetBranch,
      verify: parsed.verify,
      cleanup: parsed.cleanup,
      dataDir: parsed.dataDir || undefined,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exit(integrateExitCode(result));
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ status: 'error', error: err?.message || String(err), ...(parsed?.targetBranch ? { targetBranch: parsed.targetBranch } : {}) })}\n`);
    process.exit(1);
  }
}

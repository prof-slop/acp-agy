#!/usr/bin/env node
// #184: external agent-to-agent pipeline CLI.
//   [scout (external, read-only)] -> worker (headless ACP turn)
//   -> local --verify (with warm-session fix retries)
//   -> external reviewer (read-only, strict JSON verdict)
//   -> optional consolidated fix round(s) on the warm worker session.
// Prints a single compact JSON report to stdout.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHeadlessTurn } from './acp-run.mjs';
import { createSessionWorktree } from '../src/server/worktrees.mjs';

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

function tryGit(cwd, args, { timeout = 30_000 } = {}) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: String(stdout), error: null };
  } catch (err) {
    const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
    return { ok: false, stdout: '', error: stderr || err?.message || String(err) };
  }
}

export function getCommits(cwd, baseRef = 'HEAD') {
  const ref = typeof baseRef === 'string' && baseRef.trim() ? baseRef.trim() : 'HEAD';
  if (ref.startsWith('-')) throw new Error('Invalid baseRef');
  const res = tryGit(cwd, ['log', '--oneline', `${ref}..HEAD`]);
  if (!res.ok) return [];
  return res.stdout.split('\n').map((l) => l.trim()).filter(Boolean).reverse();
}

export function getBranch(cwd) {
  const res = tryGit(cwd, ['branch', '--show-current']);
  const name = res.ok ? res.stdout.trim() : '';
  return name || null;
}

export function getDiff(cwd, baseRef = 'HEAD') {
  const ref = typeof baseRef === 'string' && baseRef.trim() ? baseRef.trim() : 'HEAD';
  if (ref.startsWith('-')) throw new Error('Invalid baseRef');
  const parts = [];
  const committed = tryGit(cwd, ['diff', `${ref}..HEAD`]);
  if (committed.ok && committed.stdout.trim()) parts.push(committed.stdout);
  const working = tryGit(cwd, ['diff', 'HEAD']);
  if (working.ok && working.stdout.trim()) parts.push(working.stdout);
  const status = tryGit(cwd, ['status', '--porcelain']);
  if (status.ok && status.stdout.trim()) {
    parts.push(`git status --porcelain:\n${status.stdout.trimEnd()}`);
    // Untracked files never appear in `git diff`; surface their contents so a
    // reviewer can judge newly created files too.
    for (const line of status.stdout.split('\n')) {
      if (!line.startsWith('?? ')) continue;
      const rel = line.slice(3).trim().replace(/^"|"$/g, '');
      if (!rel || rel.endsWith('/')) continue;
      try {
        const content = execFileSync('git', ['diff', '--no-index', '--', '/dev/null', rel], {
          cwd, encoding: 'utf8', timeout: 10_000, maxBuffer: 4 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        if (content.trim()) parts.push(content);
      } catch (err) {
        const out = typeof err?.stdout === 'string' ? err.stdout : '';
        if (out.trim()) parts.push(out);
      }
    }
  }
  return parts.join('\n');
}

export function buildScoutPrompt(taskPrompt, cwd) {
  return [
    'You are a read-only scout. Do NOT edit any files.',
    'Explore the repository and return a concise structured brief (<=40 lines total) covering:',
    '- Relevant files (path + line ranges)',
    '- Key invariants and constraints that a fix must preserve',
    '- A concrete implementation plan',
    '',
    `Working directory: ${cwd}`,
    '',
    'Task:',
    String(taskPrompt || '').trim(),
  ].join('\n');
}

export function buildReviewPrompt({ prompt = '', diff = '' } = {}) {
  return [
    'You are an external code reviewer. Do NOT edit any files; review only.',
    'Review the following implementation against the task. Return ONLY a JSON verdict',
    '(no prose outside the JSON), with exactly this shape:',
    '{"approved": boolean, "summary": string, "findings": [{"severity": "critical"|"important"|"minor", "file": string, "detail": string}]}',
    'Set "approved" to true only if there are no critical or important findings.',
    '',
    'Task:',
    String(prompt || '').trim(),
    '',
    'Diff (git diff against the base ref and/or working tree):',
    String(diff || '(no diff)').slice(0, 60_000),
  ].join('\n');
}

export function buildVerifyFixPrompt({ command, verification } = {}) {
  return [
    `The verification command failed: ${command}`,
    '',
    'Output:',
    verification?.output || '(no output captured)',
    '',
    'Fix the underlying problem. Do not weaken, skip, or edit the verification command itself.',
  ].join('\n');
}

export function buildReviewFixPrompt({ findings = [], summary = '' } = {}) {
  const lines = (Array.isArray(findings) ? findings : []).map((f, i) => {
    const sev = f?.severity || 'important';
    const file = f?.file ? ` (${f.file})` : '';
    return `${i + 1}. [${sev}]${file} ${f?.detail || ''}`.trim();
  });
  return [
    'An external reviewer did not approve the current implementation.',
    ...(summary ? [`Reviewer summary: ${summary}`, ''] : []),
    'Address ALL of the following findings, then stop:',
    ...lines,
    '',
    'Keep the change minimal and consistent with the original task. Do not refactor unrelated code.',
  ].join('\n');
}

const SEVERITIES = new Set(['critical', 'important', 'minor']);

/** Robustly parse a reviewer verdict, tolerating markdown fences / prose. */
export function parseReviewVerdict(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const candidates = [];
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) candidates.push(fence[1].trim());
  candidates.push(raw);
  const firstBrace = raw.indexOf('{');
  const lastBrace = raw.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) candidates.push(raw.slice(firstBrace, lastBrace + 1));

  for (const candidate of candidates) {
    let parsed;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    if (typeof parsed.approved !== 'boolean') continue;
    const findings = [];
    if (Array.isArray(parsed.findings)) {
      for (const f of parsed.findings) {
        if (!f || typeof f !== 'object') continue;
        const severity = SEVERITIES.has(String(f.severity || '').toLowerCase())
          ? String(f.severity).toLowerCase()
          : 'minor';
        findings.push({
          severity,
          file: typeof f.file === 'string' ? f.file : '',
          detail: typeof f.detail === 'string' ? f.detail : (typeof f.message === 'string' ? f.message : ''),
        });
      }
    }
    return {
      approved: parsed.approved,
      summary: typeof parsed.summary === 'string' ? parsed.summary : '',
      findings,
    };
  }
  return null;
}

export function hasBlockingFindings(review) {
  return Boolean(review?.findings?.some((f) => f.severity === 'critical' || f.severity === 'important'));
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

function nonNegativeInt(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.floor(n));
}

export async function runPipeline(opts = {}, deps = {}) {
  const startedAt = Date.now();
  const runTurn = deps.runTurn || deps.runHeadlessTurn || opts.runTurn || opts.runHeadlessTurn || runHeadlessTurn;
  const runVerify = deps.runVerify || deps.verifyFn || opts.runVerify || opts.verifyFn || runVerifyCommand;
  const makeWorktree = deps.createWorktree || deps.createSessionWorktree || opts.createWorktree || createSessionWorktree;

  const prompt = String(opts.prompt || '').trim();
  const baseRef = typeof opts.baseRef === 'string' && opts.baseRef.trim() ? opts.baseRef.trim() : 'HEAD';
  if (baseRef.startsWith('-')) throw new Error('Invalid baseRef');
  const workerAgent = opts.agent || opts.workerAgent || 'claude';
  const workerModel = opts.model ?? opts.workerModel ?? null;
  const workerEffort = opts.effort ?? opts.workerEffort ?? null;
  const workerMode = opts.mode || opts.workerMode || 'auto';
  const timeoutSec = opts.timeoutSec ?? opts.timeout ?? null;
  const dataDir = opts.dataDir || defaultDataDir();
  const log = typeof deps.onLog === 'function' ? deps.onLog : (typeof opts.onLog === 'function' ? opts.onLog : null);

  const report = {
    status: 'error',
    approved: null,
    worktreePath: null,
    branch: null,
    commits: [],
    verification: null,
    review: null,
    workerSessionId: null,
    reviewSessionId: null,
    durationMs: 0,
  };

  const finish = (status, extra = {}) => {
    Object.assign(report, extra, { status, durationMs: Date.now() - startedAt });
    return { ...report };
  };

  if (!prompt) return finish('error', { error: 'Prompt text is required.' });

  // --- working tree (cwd or isolated worktree) -------------------------------
  let worktreePath = path.resolve(opts.cwd || process.cwd());
  let branch = null;
  if (opts.worktree) {
    // With --worktree, `sessionId` names the isolated worktree (acp/<id>);
    // a warm resume session is passed separately via workerSessionId.
    const sessionId = opts.worktreeSessionId || opts.sessionId || opts.workerSessionId || `sess_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    let wt;
    try {
      wt = makeWorktree({ repoCwd: worktreePath, dataDir: path.join(dataDir, 'cli'), sessionId, baseRef });
    } catch (err) {
      return finish('error', { error: err?.message || String(err), worktreePath });
    }
    worktreePath = wt.worktreePath;
    branch = wt.branch || null;
    report.worktreePath = worktreePath;
    report.branch = branch;
  }
  report.worktreePath = worktreePath;

  // Capture the starting HEAD so `baseRef..HEAD` diffs/commits stay meaningful
  // after the worker commits on top of it (a literal HEAD..HEAD would be empty).
  const head = tryGit(worktreePath, ['rev-parse', '--verify', `${baseRef}^{commit}`]);
  if (!head.ok && baseRef !== 'HEAD') return finish('error', { error: 'Invalid baseRef' });
  const effectiveBaseRef = head.ok ? head.stdout.trim() : baseRef;
  report.baseRef = effectiveBaseRef;

  // --- optional scout pass ----------------------------------------------------
  let scoutText = '';
  let scoutReport = null;
  const scoutEnabled = Boolean(opts.scout || opts.scoutOnly || opts.scoutAgent || opts.scoutModel || opts.scoutEffort);
  if (scoutEnabled) {
    const scoutAgent = opts.scoutAgent || workerAgent;
    const scoutModel = opts.scoutModel ?? workerModel;
    const scoutEffort = opts.scoutEffort ?? null;
    let scoutResult;
    try {
      scoutResult = await runTurn({
        agentId: scoutAgent,
        modelId: scoutModel,
        ...(scoutEffort ? { effort: scoutEffort } : {}),
        mode: 'plan',
        prompt: buildScoutPrompt(prompt, worktreePath),
        cwd: worktreePath,
        ...(timeoutSec ? { timeoutSec } : {}),
        ...(dataDir ? { dataDir } : {}),
      });
    } catch (err) {
      scoutResult = { status: 'error', error: err?.message || String(err), responseText: '' };
    }
    scoutText = String(scoutResult?.responseText || '');
    scoutReport = {
      agent: scoutAgent,
      model: scoutModel || null,
      sessionId: scoutResult?.sessionId || null,
      status: scoutResult?.status || 'error',
      brief: truncateOutput(scoutText),
    };
    if (opts.scoutOnly) {
      const st = scoutReport.status === 'completed' ? 'completed' : scoutReport.status;
      return finish(st, {
        scout: scoutReport,
        reviewSessionId: null,
        branch: branch || getBranch(worktreePath),
        commits: getCommits(worktreePath, effectiveBaseRef),
      });
    }
  }

  const workerPrompt = scoutText
    ? `${prompt}\n\n--- Scout brief (read-only discovery) ---\n${scoutText}`
    : prompt;

  const callWorker = async (turnPrompt, sessionId) => {
    try {
      return await runTurn({
        agentId: workerAgent,
        modelId: workerModel,
        ...(workerEffort ? { effort: workerEffort } : {}),
        mode: workerMode,
        prompt: turnPrompt,
        cwd: worktreePath,
        ...(sessionId ? { sessionId } : {}),
        ...(timeoutSec ? { timeoutSec } : {}),
        ...(dataDir ? { dataDir } : {}),
      });
    } catch (err) {
      return { status: 'error', error: err?.message || String(err), responseText: '', sessionId: sessionId || null };
    }
  };

  // --- worker turn ------------------------------------------------------------
  const initialWorkerSession = opts.workerSessionId || opts.resumeSessionId || (opts.worktree ? null : opts.sessionId) || null;
  let workerResult = await callWorker(workerPrompt, initialWorkerSession);
  let workerSessionId = workerResult?.sessionId || workerResult?.localSessionId || null;
  report.workerSessionId = workerSessionId;
  if (log && workerResult?.status) log(`[pipeline] worker status=${workerResult.status}`);

  const refreshGitInfo = () => {
    report.branch = branch || getBranch(worktreePath);
    report.commits = getCommits(worktreePath, effectiveBaseRef);
    report.worktreePath = worktreePath;
  };

  if (workerResult?.status !== 'completed') {
    refreshGitInfo();
    return finish(workerResult?.status || 'error', {
      ...(scoutReport ? { scout: scoutReport } : {}),
      ...(workerResult?.error ? { error: workerResult.error } : {}),
    });
  }

  // --- local verification (warm-session fix retries) --------------------------
  const verifyCommand = typeof opts.verify === 'string' && opts.verify.trim() ? opts.verify.trim() : null;
  const maxVerifyRetries = nonNegativeInt(opts.maxVerifyRetries ?? opts.maxRetries, 1);
  let verification = null;

  const runVerificationOnce = async () => {
    let res;
    try {
      res = await runVerify(verifyCommand, worktreePath);
    } catch (err) {
      res = { command: verifyCommand, status: 'failed', exitCode: 1, output: err?.message || String(err) };
    }
    return {
      command: verifyCommand,
      status: res?.status === 'passed' ? 'passed' : 'failed',
      exitCode: typeof res?.exitCode === 'number' ? res.exitCode : (res?.status === 'passed' ? 0 : 1),
      output: truncateOutput(res?.output || ''),
    };
  };

  if (verifyCommand) {
    let attempts = 0;
    for (;;) {
      attempts += 1;
      verification = { ...(await runVerificationOnce()), attempts };
      report.verification = verification;
      if (verification.status === 'passed') break;
      if (attempts > maxVerifyRetries) break;
      const fixResult = await callWorker(buildVerifyFixPrompt({ command: verifyCommand, verification }), workerSessionId);
      workerSessionId = fixResult?.sessionId || workerSessionId;
      report.workerSessionId = workerSessionId;
      workerResult = fixResult;
      if (fixResult?.status !== 'completed') break;
    }
    if (workerResult?.status !== 'completed') {
      refreshGitInfo();
      return finish(workerResult?.status || 'error', {
        verification,
        ...(scoutReport ? { scout: scoutReport } : {}),
        ...(workerResult?.error ? { error: workerResult.error } : {}),
      });
    }
    if (verification.status !== 'passed') {
      refreshGitInfo();
      return finish('verify_failed', { verification, ...(scoutReport ? { scout: scoutReport } : {}) });
    }
  }

  // --- external review (with consolidated fix rounds) -------------------------
  const reviewEnabled = opts.review === true || Boolean(opts.reviewAgent || opts.reviewModel || opts.reviewEffort);
  const reviewAgent = opts.reviewAgent || (reviewEnabled ? 'codex' : null);
  const reviewModel = opts.reviewModel ?? null;
  const reviewEffort = opts.reviewEffort ?? null;
  const maxReviewRounds = nonNegativeInt(opts.maxReviewRounds, 1);
  let review = null;
  let reviewSessionId = null;

  if (reviewEnabled) {
    let roundsUsed = 0;
    for (;;) {
      const diff = getDiff(worktreePath, effectiveBaseRef);
      let reviewResult;
      try {
        reviewResult = await runTurn({
          agentId: reviewAgent,
          modelId: reviewModel,
          ...(reviewEffort ? { effort: reviewEffort } : {}),
          mode: 'plan',
          prompt: buildReviewPrompt({ prompt, diff }),
          cwd: worktreePath,
          ...(timeoutSec ? { timeoutSec } : {}),
          ...(dataDir ? { dataDir } : {}),
        });
      } catch (err) {
        reviewResult = { status: 'error', error: err?.message || String(err), responseText: '' };
      }
      reviewSessionId = reviewResult?.sessionId || reviewResult?.localSessionId || null;
      report.reviewSessionId = reviewSessionId;

      const verdict = parseReviewVerdict(reviewResult?.responseText || '');
      if (verdict) {
        review = verdict;
      } else {
        review = {
          approved: false,
          summary: 'Reviewer did not return a valid JSON verdict.',
          findings: [{ severity: 'important', file: '', detail: 'Reviewer response was not valid JSON (see rawResponse).' }],
          rawResponse: truncateOutput(reviewResult?.responseText || reviewResult?.error || ''),
        };
      }
      report.review = review;
      report.approved = review.approved;

      if (reviewResult?.status !== 'completed') {
        // A failed review turn cannot approve anything; still surface it.
        review = { ...review, approved: false, reviewStatus: reviewResult?.status || 'error' };
        refreshGitInfo();
        return finish('review_failed', { approved: false, review });
      }

      const blocking = hasBlockingFindings(review);
      if (review.approved || !blocking || roundsUsed >= maxReviewRounds) break;

      roundsUsed += 1;
      const fixResult = await callWorker(
        buildReviewFixPrompt({ findings: review.findings, summary: review.summary }),
        workerSessionId,
      );
      workerSessionId = fixResult?.sessionId || workerSessionId;
      report.workerSessionId = workerSessionId;
      workerResult = fixResult;
      if (fixResult?.status !== 'completed') {
        refreshGitInfo();
        return finish(fixResult?.status || 'error', {
          verification,
          review,
          approved: review.approved,
          ...(scoutReport ? { scout: scoutReport } : {}),
          ...(fixResult?.error ? { error: fixResult.error } : {}),
        });
      }

      if (verifyCommand) {
        verification = { ...(await runVerificationOnce()), attempts: (verification?.attempts || 0) + 1 };
        report.verification = verification;
        if (verification.status !== 'passed') {
          refreshGitInfo();
          return finish('verify_failed', {
            verification,
            review,
            approved: review.approved,
            ...(scoutReport ? { scout: scoutReport } : {}),
          });
        }
      }
      // Loop: re-review the updated diff.
    }
  }

  refreshGitInfo();
  const extra = {
    verification,
    review,
    approved: review ? review.approved : null,
    ...(scoutReport ? { scout: scoutReport } : {}),
  };
  if (review && !review.approved) {
    return finish('review_failed', extra);
  }
  return finish('completed', extra);
}

export function pipelineExitCode(report) {
  if (!report || report.status === 'completed') return 0;
  if (report.status === 'needs_permission') return 2;
  if (report.status === 'timeout') return 124;
  return 1;
}

export function parsePipelineArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  const out = {
    prompt: '',
    cwd: process.cwd(),
    worktree: false,
    baseRef: 'HEAD',
    agent: 'claude',
    model: null,
    effort: null,
    mode: 'auto',
    scout: false,
    scoutOnly: false,
    scoutAgent: null,
    scoutModel: null,
    scoutEffort: null,
    verify: null,
    maxVerifyRetries: 1,
    review: false,
    reviewAgent: null,
    reviewModel: null,
    reviewEffort: null,
    maxReviewRounds: 1,
    timeoutSec: null,
    dataDir: null,
    sessionId: null,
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
      // Pipeline always prints one compact JSON report; accepted for symmetry.
    } else if (token === '--scout') {
      out.scout = true;
    } else if (token === '--scout-only') {
      out.scoutOnly = true;
      out.scout = true;
    } else if (token === '--worktree' || token === '--worktree=true') {
      out.worktree = true;
    } else if (token === '--worktree=false') {
      out.worktree = false;
    } else if (token === '--review' || token === '--review=true') {
      out.review = true;
    } else if (token === '--no-review') {
      out.review = false;
      out.reviewAgent = null;
    } else if (token.startsWith('--')) {
      const knownValueFlags = new Set([
        '--cwd', '--base-ref', '--agent', '--worker-agent', '--model', '--worker-model',
        '--effort', '--worker-effort', '--mode', '--scout-agent', '--scout-model', '--scout-effort',
        '--verify', '--max-verify-retries', '--max-retries', '--review-agent', '--review-model',
        '--review-effort', '--max-review-rounds', '--timeout', '--data-dir', '--session', '--worker-session',
      ]);
      if (!knownValueFlags.has(flag)) throw new Error(`Unknown flag: ${token}`);
      const { value, nextIndex } = takeValue(token, i);
      if (value === undefined) throw new Error(`Missing value for ${flag}`);
      const text = String(value).trim();
      switch (flag) {
        case '--cwd': out.cwd = path.resolve(text); break;
        case '--base-ref': out.baseRef = text || 'HEAD'; break;
        case '--agent': case '--worker-agent': out.agent = text; break;
        case '--model': case '--worker-model': out.model = text || null; break;
        case '--effort': case '--worker-effort': out.effort = text || null; break;
        case '--mode': out.mode = text || 'auto'; break;
        case '--scout-agent': out.scoutAgent = text || null; break;
        case '--scout-model': out.scoutModel = text || null; break;
        case '--scout-effort': out.scoutEffort = text || null; break;
        case '--verify': out.verify = text || null; break;
        case '--max-verify-retries': case '--max-retries': {
          const n = Number(text);
          if (!Number.isFinite(n) || n < 0) throw new Error('--max-verify-retries must be a non-negative number');
          out.maxVerifyRetries = Math.floor(n);
          break;
        }
        case '--review-agent': out.reviewAgent = text || null; if (text) out.review = true; break;
        case '--review-model': out.reviewModel = text || null; break;
        case '--review-effort': out.reviewEffort = text || null; break;
        case '--max-review-rounds': {
          const n = Number(text);
          if (!Number.isFinite(n) || n < 0) throw new Error('--max-review-rounds must be a non-negative number');
          out.maxReviewRounds = Math.floor(n);
          break;
        }
        case '--timeout': {
          const n = Number(text);
          if (!Number.isFinite(n) || n < 0) throw new Error('--timeout must be a non-negative number');
          out.timeoutSec = n;
          break;
        }
        case '--data-dir': out.dataDir = path.resolve(text); break;
        case '--session': case '--worker-session': out.sessionId = text || null; break;
        default: throw new Error(`Unknown flag: ${token}`);
      }
      i = nextIndex;
    } else {
      positionals.push(token);
    }
  }
  out.prompt = positionals.join(' ').trim();
  return out;
}

function printHelp() {
  console.log(`Usage:
  acp-pipeline [options] <prompt>

External pipeline: [scout] -> worker -> --verify (fix retries) -> external
reviewer (JSON verdict) -> consolidated fix round(s). Prints one compact
JSON report to stdout.

Options:
  --scout                  Run a read-only scout pass before the worker
  --scout-only             Run only the scout pass and print its brief
  --scout-agent <id>       Scout agent (default: worker agent)
  --scout-model <id>       Scout model (default: worker model)
  --scout-effort <level>   Scout effort
  --agent <id>             Worker agent (default: claude)
  --model <id>             Worker model
  --effort <level>         Worker effort
  --mode <mode>            Worker mode: auto, plan, ask (default: auto)
  --cwd <path>             Working directory (default: current directory)
  --worktree               Run the worker in an isolated git worktree
  --base-ref <ref>         Base ref for worktree/diff/commits (default HEAD)
  --session <id>           Worker session to resume / worktree session id
  --verify <cmd>           Local verification command run after the worker
  --max-verify-retries <n> Warm-session fix turns on verify failure (default 1)
  --review                 Enable the external reviewer (default agent: codex)
  --review-agent <id>      External reviewer agent (implies --review)
  --review-model <id>      Reviewer model
  --review-effort <level>  Reviewer effort
  --max-review-rounds <n>  Consolidated fix + re-review rounds (default 1)
  --timeout <sec>          Per-turn timeout forwarded to each agent turn
  --data-dir <path>        ACP data dir for worktrees (default: $ACP_AGY_DATA_DIR / $PLUGIN_DATA)
  --json                   Accepted; output is always compact JSON
Exit codes: 0 completed, 2 needs_permission, 124 timeout, 1 other failure`);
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
    const parsed = parsePipelineArgs(process.argv.slice(2));
    if (parsed.help) {
      printHelp();
      process.exit(0);
    }
    if (!parsed.prompt && !process.stdin.isTTY) {
      const { readFileSync } = await import('node:fs');
      parsed.prompt = readFileSync(0, 'utf8').trim();
    }
    if (!parsed.prompt) {
      console.error('Missing prompt. Pass prompt text as arguments or via stdin.');
      process.exit(1);
    }
    const report = await runPipeline(parsed, {
      onLog: (line) => process.stderr.write(`${line}\n`),
    });
    process.stdout.write(`${JSON.stringify(report)}\n`);
    process.exit(pipelineExitCode(report));
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ status: 'error', approved: null, worktreePath: parsedSafeCwd(), branch: null, commits: [], verification: null, review: null, workerSessionId: null, reviewSessionId: null, durationMs: 0, error: err?.message || String(err) })}\n`);
    process.exit(1);
  }
}

function parsedSafeCwd() {
  try { return process.cwd(); } catch { return null; }
}

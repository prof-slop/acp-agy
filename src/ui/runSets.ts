// #151: pure helpers for the workspace-scoped Runs inbox and Run-Set dashboard.
// The server owns scoping and execution; these helpers only classify the bounded
// snapshots it returns and phrase recorded evidence without inventing a pass.
import type { RunActivity, RunSetSummary, RunSetTask, RunSetVerification } from './types';

export type RunBucket = 'needs_approval' | 'running' | 'finished';

export const RUN_BUCKET_ORDER: RunBucket[] = ['needs_approval', 'running', 'finished'];

export const RUN_BUCKET_LABELS: Record<RunBucket, string> = {
  needs_approval: 'Needs approval',
  running: 'Running',
  finished: 'Finished',
};

export interface RunTaskGroup {
  key: RunBucket;
  label: string;
  tasks: RunSetTask[];
}

export function runTaskBucket(task: Pick<RunSetTask, 'status' | 'pendingPermission'>): RunBucket {
  const status = String(task.status || '').toLowerCase();
  if (status === 'needs_permission' || task.pendingPermission) return 'needs_approval';
  if (status === 'running' || status === 'queued' || status === 'pending') return 'running';
  return 'finished';
}

/** Stable Needs approval → Running → Finished grouping for one Run-Set dashboard. */
export function groupRunTasks(runSet: Pick<RunSetSummary, 'tasks'> | null | undefined): RunTaskGroup[] {
  const groups: RunTaskGroup[] = RUN_BUCKET_ORDER.map((key) => ({
    key,
    label: RUN_BUCKET_LABELS[key],
    tasks: [],
  }));
  for (const task of runSet?.tasks || []) {
    groups[RUN_BUCKET_ORDER.indexOf(runTaskBucket(task))].tasks.push(task);
  }
  return groups;
}

export function countRunTasks(
  runSets: RunSetSummary[] | null | undefined,
): Record<RunBucket, number> {
  const counts: Record<RunBucket, number> = { needs_approval: 0, running: 0, finished: 0 };
  for (const runSet of runSets || []) {
    for (const task of runSet.tasks || []) counts[runTaskBucket(task)] += 1;
  }
  return counts;
}

/**
 * #152: standalone activity runs for sessions that already have an Open tabs
 * row would list the same session twice in the History popover. Drop those
 * duplicates, but keep Needs approval items (their count is the alert) in
 * both the list and the summary counts the inbox derives from it. Run-Set
 * dashboards are unaffected — this only filters standalone run activity.
 *
 * #154: finished standalone activity never claims a Runs row either — a
 * completed session belongs under Open tabs (tab open) or Sessions (tab
 * closed), per the History precedence in #153/README. Only Needs approval
 * alerts and still-running sessions without a tab keep Runs rows; the
 * inbox hides entirely when none qualify (see #174).
 */
export function dedupeRunsForOpenTabs(
  runs: RunActivity[] | null | undefined,
  openSessionIds: Iterable<string> | null | undefined,
): RunActivity[] {
  const open = openSessionIds instanceof Set ? openSessionIds : new Set(openSessionIds || []);
  return (runs || []).filter((run) => {
    const bucket = runTaskBucket(run);
    if (bucket === 'finished') return false;
    return bucket === 'needs_approval' || !open.has(run.sessionId);
  });
}

export function runActivityMatchesQuery(run: RunActivity, query: string): boolean {
  return `${run.title} ${run.agentId} ${taskStatusLabel(run)}`.toLowerCase().includes(query.trim().toLowerCase());
}

export function taskStatusLabel(task: Pick<RunSetTask, 'status' | 'pendingPermission'>): string {
  const status = String(task.status || '').toLowerCase();
  if (status === 'needs_permission') return 'Needs approval';
  if (status === 'queued') return 'Queued';
  if (status === 'running') return 'Running';
  if (status === 'completed') return 'Completed';
  if (status === 'error' || status === 'failed' || status === 'partial_error') return 'Failed';
  if (status === 'cancelled' || status === 'canceled') return 'Cancelled';
  if (status === 'server_exited') return 'Interrupted';
  if (status === 'blocked') return 'Blocked';
  return status ? status.replace(/_/g, ' ') : 'Unknown';
}

export function runSetHasFailedVerification(runSet: Pick<RunSetSummary, 'tasks'> | null | undefined): boolean {
  return (runSet?.tasks || []).some((task) => verificationTone(task?.verification) === 'failed');
}

export function runSetStatusLabel(runSet: Pick<RunSetSummary, 'status' | 'tasks'>): string {
  const status = String(runSet.status || '').toLowerCase();
  if (status === 'needs_permission') return 'Needs approval';
  if (status === 'running') return 'Running';
  if (status === 'completed') {
    return runSetHasFailedVerification(runSet) ? 'Verification failed' : 'Finished';
  }
  if (status === 'partial_error') return 'Partly failed';
  if (status === 'error') return 'Failed';
  if (status === 'server_exited') return 'Interrupted';
  const counts = countRunTasks([runSet as RunSetSummary]);
  if (counts.needs_approval > 0) return 'Needs approval';
  if (counts.running > 0) return 'Running';
  return status || 'Unknown';
}

export interface RunTaskFiles {
  files: Array<{ path: string; added: number; removed: number; status?: string }>;
  totalAdded: number;
  totalRemoved: number;
  truncated: number;
}

/** Git change set when the summary recorded one, else the transcript-derived touched files. */
export function runTaskFiles(task: Pick<RunSetTask, 'summary'> | null | undefined): RunTaskFiles {
  const summary = task?.summary;
  const git = summary?.gitChangeset;
  if (git && Array.isArray(git.files)) {
    const files = git.files.map((file) => ({
      path: String(file.path || ''),
      added: Number(file.added) || 0,
      removed: Number(file.removed) || 0,
      ...(file.status ? { status: file.status } : {}),
    }));
    return {
      files,
      totalAdded: Number(git.totalAdded) || files.reduce((total, file) => total + file.added, 0),
      totalRemoved: Number(git.totalRemoved) || files.reduce((total, file) => total + file.removed, 0),
      truncated: Number(git.filesTruncated) || 0,
    };
  }
  const touched = Array.isArray(summary?.filesTouched) ? summary.filesTouched : [];
  const files = touched.map((file) => ({
    path: String(file.path || ''),
    added: Number(file.added) || 0,
    removed: Number(file.removed) || 0,
    status: 'touched',
  }));
  return {
    files,
    totalAdded: files.reduce((total, file) => total + file.added, 0),
    totalRemoved: files.reduce((total, file) => total + file.removed, 0),
    truncated: 0,
  };
}

function normalizeVerification(verification: (RunSetVerification & { passed?: boolean }) | null | undefined): RunSetVerification | null | undefined {
  if (!verification || typeof verification !== 'object') return verification;
  if (typeof verification.reported === 'boolean') return verification;
  if (typeof verification.passed === 'boolean') {
    return {
      ...verification,
      reported: true,
      status: verification.passed ? 'passed' : 'failed',
      command: verification.command || null,
    };
  }
  return verification;
}

function verificationTone(verification: RunSetVerification | null | undefined): string {
  const v = normalizeVerification(verification);
  if (!v?.reported) return 'unreported';
  if (v.status === 'failed') return 'failed';
  if (v.status === 'running') return 'running';
  if (v.status === 'passed') return 'passed';
  return 'unknown';
}

/** Human label for recorded evidence; never claims a pass when nothing was reported. */
export function verificationLabel(task: Pick<RunSetTask, 'verification'> | null | undefined): string {
  const verification = normalizeVerification(task?.verification);
  if (!verification?.reported) return 'Verification not reported';
  const command = verification.command || 'test command';
  if (verification.status === 'failed') return `${command} · failed`;
  if (verification.status === 'passed') return `${command} · passed`;
  if (verification.status === 'running') return `${command} · running`;
  return `${command} · outcome unknown`;
}

export function verificationClassName(task: Pick<RunSetTask, 'verification'> | null | undefined): string {
  return `runs-verification ${verificationTone(task?.verification)}`;
}

export function runSetMatchesQuery(runSet: RunSetSummary, query: string): boolean {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return true;
  const taskText = (runSet.tasks || [])
    .map((task) =>
      [
        task.title,
        task.status,
        task.branch,
        task.agent,
        task.model,
        task.verification?.command,
        ...runTaskFiles(task).files.map((file) => file.path),
      ]
        .filter(Boolean)
        .join(' '),
    )
    .join(' ');
  return `${runSet.batchId} ${runSet.status} ${runSet.baseRef} ${taskText}`
    .toLowerCase()
    .includes(needle);
}

export function runSetProgress(runSet: Pick<RunSetSummary, 'tasks'>): string {
  const tasks = runSet.tasks || [];
  const completed = tasks.filter((task) => String(task.status).toLowerCase() === 'completed').length;
  return `${completed}/${tasks.length}`;
}

export function runSetFileSummary(runSet: Pick<RunSetSummary, 'tasks'>): string {
  const paths = new Set<string>();
  let truncated = 0;
  for (const task of runSet.tasks || []) {
    const evidence = runTaskFiles(task);
    for (const file of evidence.files) if (file.path) paths.add(file.path);
    truncated += evidence.truncated;
  }
  if (paths.size === 0 && truncated === 0) return 'No changed files recorded';
  const suffix = truncated > 0 ? ` +${truncated}` : '';
  return `${paths.size} changed file${paths.size === 1 ? '' : 's'}${suffix}`;
}

import { useEffect, useState } from 'react';
import {
  countRunTasks,
  groupRunTasks,
  RUN_BUCKET_LABELS,
  RUN_BUCKET_ORDER,
  runSetFileSummary,
  runSetHasFailedVerification,
  runSetMatchesQuery,
  runSetProgress,
  runSetStatusLabel,
  runTaskFiles,
  runTaskBucket,
  runActivityMatchesQuery,
  taskStatusLabel,
  verificationClassName,
  verificationLabel,
} from '../runSets';
import type { RunActivity, RunSetSummary, RunSetTask } from '../types';

function relativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - (Number(ts) || 0)) / 1000));
  if (diffSec < 60) return 'now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

function taskFilesLabel(task: RunSetTask): string {
  const evidence = runTaskFiles(task);
  if (evidence.files.length === 0) return evidence.truncated > 0 ? `+${evidence.truncated} more files` : '';
  const names = evidence.files.slice(0, 3).map((file) => file.path).join(', ');
  const more = evidence.files.length > 3 ? ` +${evidence.files.length - 3}` : '';
  return `${names}${more}`;
}

function renderTaskRow(task: RunSetTask, onJump: (sessionId: string) => void, availableSessionIds?: ReadonlyMap<string, unknown>) {
  const canOpen = task.sessionId && (!availableSessionIds || availableSessionIds.has(task.sessionId));
  const key = task.taskId || `task_${task.index}`;
  const files = taskFilesLabel(task);
  const content = (
    <>
      <span className="runs-task-main">
        <span className="runs-task-title">{task.title}</span>
        <span className="runs-task-meta">
          <span className={`runs-task-status ${task.status || 'unknown'}`}>{taskStatusLabel(task)}</span>
          {task.branch && <span className="runs-branch" title={task.branch}>{task.branch}</span>}
          {files && <span className="runs-task-files">{files}</span>}
        </span>
        <span className={verificationClassName(task)}>{verificationLabel(task)}</span>
      </span>
      {canOpen && <span className="popover-item-sub">open</span>}
    </>
  );

  if (canOpen) {
    return (
      <button
        key={key}
        type="button"
        className="popover-item runs-task-row"
        data-nav-item
        title={`Open ${task.title}`}
        onClick={() => onJump(task.sessionId!)}
      >
        {content}
      </button>
    );
  }
  return (
    <div key={key} className="popover-item runs-task-row is-static" title="Session unavailable">
      {content}
    </div>
  );
}

export function RunsInbox({
  runSets,
  runs = [],
  query,
  workspaceName,
  expandedId,
  onToggle,
  onJump,
  availableSessionIds,
  onDeleteRunSet,
  onDeleteSession,
}: {
  runSets: RunSetSummary[];
  runs?: RunActivity[];
  query: string;
  workspaceName: string;
  expandedId: string | null;
  onToggle: (batchId: string) => void;
  onJump: (sessionId: string) => void;
  availableSessionIds?: ReadonlyMap<string, unknown>;
  /** #187: permanently delete a whole Run-Set (and, server-side, its child sessions). */
  onDeleteRunSet?: (batchId: string) => void | Promise<void>;
  /** #187: permanently delete a standalone run's session in place. */
  onDeleteSession?: (sessionId: string) => void | Promise<void>;
}) {
  // #187: inline two-step delete confirm (one at a time). Reset on query
  // change; tab switch / popover close unmount this inbox, which also resets.
  const [confirmDelete, setConfirmDelete] = useState<{ kind: 'runset' | 'run'; id: string } | null>(null);
  useEffect(() => {
    setConfirmDelete(null);
  }, [query]);

  const confirmBar = (title: string, onConfirm: () => void, rowKey?: string) => (
    <div
      key={rowKey}
      className="popover-item popover-row"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation?.();
          setConfirmDelete(null);
        }
      }}
    >
      <div className="popover-confirm-bar">
        <span className="popover-confirm-title">{title}</span>
        <span className="popover-confirm-group">
          <button
            type="button"
            className="popover-delete-confirm"
            data-nav-item
            title="Confirm permanent delete"
            onClick={() => {
              setConfirmDelete(null);
              void onConfirm();
            }}
          >
            Delete?
          </button>
          <button
            type="button"
            className="popover-delete-cancel"
            data-nav-item
            autoFocus
            title="Cancel delete"
            onClick={() => setConfirmDelete(null)}
          >
            Cancel
          </button>
        </span>
      </div>
    </div>
  );
  const visibleRunSets = (runSets || []).filter((runSet) => runSetMatchesQuery(runSet, query));
  const counts = countRunTasks(visibleRunSets);
  const needle = query.trim().toLowerCase();
  const visibleRuns = runs.filter((run) => runActivityMatchesQuery(run, query));
  for (const run of visibleRuns) counts[runTaskBucket(run)] += 1;

  // #174: with nothing running and no search, the empty Runs section is only
  // zero-count noise above Open tabs.
  if (!needle && visibleRuns.length === 0 && visibleRunSets.length === 0) return null;

  return (
    <section aria-label="Runs" className="runs-inbox">
      <div className="popover-heading">Runs in {workspaceName}</div>
      <div className="runs-summary" aria-label="Run status summary">
        <span className={`runs-summary-count needs_approval${counts.needs_approval > 0 ? ' has-items' : ''}`}>
          Needs approval {counts.needs_approval}
        </span>
        <span className={`runs-summary-count running${counts.running > 0 ? ' has-items' : ''}`}>
          Running {counts.running}
        </span>
        <span className={`runs-summary-count finished${counts.finished > 0 ? ' has-items' : ''}`}>
          Finished {counts.finished}
        </span>
      </div>
      {RUN_BUCKET_ORDER.map((bucket) => {
        const group = visibleRuns.filter((run) => runTaskBucket(run) === bucket);
        if (!group.length) return null;
        return (
          <div key={bucket} className="runs-group">
            <div className="popover-heading runs-group-heading">{RUN_BUCKET_LABELS[bucket]}</div>
            {group.map((run) => {
              if (confirmDelete?.kind === 'run' && confirmDelete.id === run.sessionId) {
                return confirmBar(run.title, () => onDeleteSession?.(run.sessionId), run.sessionId);
              }
              return (
                <div key={run.sessionId} className="popover-item popover-row runs-run-row">
                  <button
                    type="button"
                    className="popover-item-hit runs-task-row"
                    data-nav-item
                    onClick={() => onJump(run.sessionId)}
                  >
                    <span className="runs-task-main">
                      <span className="runs-task-title">{run.title}</span>
                      <span className="runs-task-meta">
                        <span className={`runs-task-status ${run.status}`}>{taskStatusLabel(run)}</span>
                        {run.permissionTitle && <span className="runs-task-files">{run.permissionTitle}</span>}
                      </span>
                    </span>
                    <span className="popover-item-sub">{relativeTime(run.updatedAt)}</span>
                  </button>
                  {onDeleteSession && (
                    <button
                      type="button"
                      className="popover-delete"
                      data-nav-item
                      title="Delete run"
                      aria-label={`Delete run ${run.title}`}
                      onClick={(e) => {
                        e.stopPropagation?.();
                        setConfirmDelete({ kind: 'run', id: run.sessionId });
                      }}
                    >
                      ×
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        );
      })}
      {visibleRunSets.length === 0 && visibleRuns.length === 0 && (
        <div className="popover-heading runs-empty">
          {needle ? 'No matching runs' : 'No background runs in this workspace yet'}
        </div>
      )}
      {visibleRunSets.length > 0 && (
        <div className="popover-heading runs-group-heading">Run-Sets</div>
      )}
      {visibleRunSets.map((runSet) => {
          const expanded = expandedId === runSet.batchId;
          const groups = groupRunTasks(runSet);
          const statusLabel = runSetStatusLabel(runSet);
          const badgeStatus =
            runSet.status === 'completed' && runSetHasFailedVerification(runSet)
              ? 'error'
              : (runSet.status || 'unknown');
          const confirmingDelete = confirmDelete?.kind === 'runset' && confirmDelete.id === runSet.batchId;
          return (
            <div key={runSet.batchId} className={`runs-set${expanded ? ' expanded' : ''}`}>
              {confirmingDelete ? (
                confirmBar(`Run-Set ${runSet.batchId.slice(0, 6)}`, () => onDeleteRunSet?.(runSet.batchId))
              ) : (
                <div className="popover-item popover-row runs-set-wrap">
                  <button
                    type="button"
                    className="popover-item-hit runs-set-row"
                    data-nav-item
                    aria-expanded={expanded}
                    aria-label={`Run-Set ${runSet.batchId}, ${statusLabel}, ${runSetProgress(runSet)} completed`}
                    onClick={() => onToggle(runSet.batchId)}
                  >
                    <span className="popover-item-main">
                      <span className={`dot ${badgeStatus}`} />
                      <span className="popover-item-text">
                        <span className="popover-item-title-row">
                          <span className="popover-item-title">Run-Set {runSet.batchId.slice(0, 6)}</span>
                          <span className={`popover-badge-bg runs-badge ${badgeStatus}`}>{statusLabel}</span>
                        </span>
                        <span className="popover-item-detail">
                          {runSetProgress(runSet)} completed · {runSetFileSummary(runSet)}
                        </span>
                      </span>
                    </span>
                    <span className="popover-item-sub">{relativeTime(runSet.updatedAt)}</span>
                  </button>
                  {onDeleteRunSet && (
                    <button
                      type="button"
                      className="popover-delete"
                      data-nav-item
                      title="Delete Run-Set"
                      aria-label={`Delete Run-Set ${runSet.batchId}`}
                      onClick={(e) => {
                        e.stopPropagation?.();
                        setConfirmDelete({ kind: 'runset', id: runSet.batchId });
                      }}
                    >
                      ×
                    </button>
                  )}
                </div>
              )}
              {expanded && (
                <div className="runs-dashboard" role="group" aria-label={`Run-Set ${runSet.batchId} tasks`}>
                  {groups.filter((group) => group.tasks.length > 0).map((group) => (
                    <div className="runs-group" key={group.key}>
                      <div className="popover-heading runs-group-heading">
                        {group.label} <span className="runs-group-count">{group.tasks.length}</span>
                      </div>
                      {group.tasks.map((task) => renderTaskRow(task, onJump, availableSessionIds))}
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
    </section>
  );
}

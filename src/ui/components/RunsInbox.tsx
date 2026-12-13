import React from 'react';
import {
  countRunTasks,
  groupRunTasks,
  RUN_BUCKET_LABELS,
  RUN_BUCKET_ORDER,
  runSetFileSummary,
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
}: {
  runSets: RunSetSummary[];
  runs?: RunActivity[];
  query: string;
  workspaceName: string;
  expandedId: string | null;
  onToggle: (batchId: string) => void;
  onJump: (sessionId: string) => void;
  availableSessionIds?: ReadonlyMap<string, unknown>;
}) {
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
            {group.map((run) => (
              <button
                key={run.sessionId}
                type="button"
                className="popover-item runs-task-row"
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
            ))}
          </div>
        );
      })}
      {visibleRunSets.length === 0 && visibleRuns.length === 0 && (
        <div className="popover-heading runs-empty">
          {needle ? 'No matching runs' : 'No background runs in this workspace yet'}
        </div>
      )}
      {visibleRunSets.map((runSet) => {
          const expanded = expandedId === runSet.batchId;
          const groups = groupRunTasks(runSet);
          const statusLabel = runSetStatusLabel(runSet);
          return (
            <div key={runSet.batchId} className={`runs-set${expanded ? ' expanded' : ''}`}>
              <button
                type="button"
                className="popover-item runs-set-row"
                data-nav-item
                aria-expanded={expanded}
                aria-label={`Run-Set ${runSet.batchId}, ${statusLabel}, ${runSetProgress(runSet)} completed`}
                onClick={() => onToggle(runSet.batchId)}
              >
                <span className="popover-item-main">
                  <span className={`dot ${runSet.status || 'unknown'}`} />
                  <span className="popover-item-text">
                    <span className="popover-item-title-row">
                      <span className="popover-item-title">Run-Set {runSet.batchId.slice(0, 6)}</span>
                      <span className={`popover-badge-bg runs-badge ${runSet.status || 'unknown'}`}>{statusLabel}</span>
                    </span>
                    <span className="popover-item-detail">
                      {runSetProgress(runSet)} completed · {runSetFileSummary(runSet)}
                    </span>
                  </span>
                </span>
                <span className="popover-item-sub">{relativeTime(runSet.updatedAt)}</span>
              </button>
              {expanded && (
                <div className="runs-dashboard" role="group" aria-label={`Run-Set ${runSet.batchId} tasks`}>
                  {groups.map((group) => (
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

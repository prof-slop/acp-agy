import React from 'react';
import { AgentIcon, hasAgentIcon } from './ProviderIcon';
import { formatElapsed, isFinishedStatus, spaceSummary } from '../geminiSpace';
import type { AgentRow, AgentStatus } from '../geminiSpace';
import type { AgentDescriptor } from '../types';

/** #179: the Gemini space: agent rail / list, live header and empty state. */

export const GEMINI_EMPTY_TEXT = 'No agents yet — when Gemini sends work to an agent, it shows up here live.';

export function agentName(agents: AgentDescriptor[], agentId: string): string {
  return agents.find((a) => a.id === agentId)?.name || agentId;
}

export function StatusDot({ status }: { status: AgentStatus | 'none' }) {
  return <span className={`gs-dot ${status}`} aria-hidden="true" />;
}

interface RowsProps {
  rows: AgentRow[];
  agents: AgentDescriptor[];
  selectedId: string | null;
  onSelect: (sessionId: string) => void;
}

function AgentRowItem({
  row,
  agents,
  selected,
  onSelect,
}: {
  row: AgentRow;
  agents: AgentDescriptor[];
  selected: boolean;
  onSelect: (sessionId: string) => void;
}) {
  const name = agentName(agents, row.agentId);
  return (
    <button
      type="button"
      className={`gs-row${selected ? ' on' : ''}`}
      aria-current={selected ? 'true' : undefined}
      onClick={() => onSelect(row.sessionId)}
    >
      <StatusDot status={row.status} />
      <span className="gs-avatar" title={name}>
        {hasAgentIcon(row.agentId) ? <AgentIcon agentId={row.agentId} label={name} /> : name.charAt(0).toUpperCase()}
      </span>
      <span className="gs-row-text">
        <span className="gs-row-title">{row.title}</span>
        <span className={`gs-row-step${row.status === 'waiting' ? ' warn' : ''}`}>{row.step}</span>
      </span>
      <span className="gs-row-time">{formatElapsed(row.elapsedMs)}</span>
    </button>
  );
}

/** List header ("N agents · M running") plus one row per agent; shared by the overlay and the wide column. */
export function AgentList({
  rows,
  agents,
  selectedId,
  onSelect,
  onClearDone,
}: RowsProps & { onClearDone: () => void }) {
  const summary = spaceSummary(rows);
  const finished = rows.filter((r) => isFinishedStatus(r.status)).length;
  return (
    <div className="gs-list" aria-label="Gemini agents">
      <div className="gs-list-head">
        <span>
          {summary.total} {summary.total === 1 ? 'agent' : 'agents'} · {summary.running} running
        </span>
        {finished > 0 && (
          <button type="button" className="gs-clear" onClick={onClearDone}>
            Clear done
          </button>
        )}
      </div>
      {rows.map((row) => (
        <AgentRowItem
          key={row.sessionId}
          row={row}
          agents={agents}
          selected={row.sessionId === selectedId}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}

interface RailProps extends RowsProps {
  listOpen: boolean;
  onToggleList: () => void;
  onClearDone: () => void;
}

/** Narrow layout: one row of chips plus an "All" button that opens the overlay list over the transcript. */
export function AgentRail({ rows, agents, selectedId, onSelect, listOpen, onToggleList, onClearDone }: RailProps) {
  return (
    <>
      <div className="gs-rail">
        <div className="gs-chips" role="tablist" aria-label="Gemini agents">
          {rows.map((row) => {
            const selected = row.sessionId === selectedId;
            const name = agentName(agents, row.agentId);
            const full = `${name} · ${row.title} · ${row.step}`;
            return (
              <button
                key={row.sessionId}
                type="button"
                role="tab"
                aria-selected={selected}
                className={`gs-chip${selected ? ' on' : ''}${row.status === 'waiting' ? ' waiting' : ''}`}
                title={full}
                aria-label={full}
                onClick={() => onSelect(row.sessionId)}
              >
                <StatusDot status={row.status} />
                <span className="gs-chip-avatar" aria-hidden="true">
                  {hasAgentIcon(row.agentId) ? <AgentIcon agentId={row.agentId} label={name} /> : name.charAt(0).toUpperCase()}
                </span>
                <span className="gs-chip-title">{row.title}</span>
              </button>
            );
          })}
        </div>
        <button
          type="button"
          className="gs-all"
          aria-expanded={listOpen}
          aria-label="All agents"
          onClick={onToggleList}
        >
          {listOpen ? 'All ▴' : 'All ▾'}
        </button>
      </div>
      {listOpen && (
        <div className="gs-overlay">
          <div className="gs-scrim" onClick={onToggleList} />
          <AgentList
            rows={rows}
            agents={agents}
            selectedId={selectedId}
            onSelect={onSelect}
            onClearDone={onClearDone}
          />
        </div>
      )}
    </>
  );
}

/** "✦ From Gemini · <agent> · <elapsed>" with the follow toggle. */
export function LiveHeader({
  row,
  agents,
  follow,
  onToggleFollow,
}: {
  row: AgentRow;
  agents: AgentDescriptor[];
  follow: boolean;
  onToggleFollow: () => void;
}) {
  return (
    <div className="gs-live-head">
      <span className="gs-live-label">
        ✦ From Gemini · {agentName(agents, row.agentId)} · {formatElapsed(row.elapsedMs)}
      </span>
      <button
        type="button"
        className={`gs-follow${follow ? ' on' : ''}`}
        aria-pressed={follow}
        onClick={onToggleFollow}
      >
        {follow ? 'Following live' : 'Follow live'}
      </button>
    </div>
  );
}

export function GeminiEmpty() {
  return (
    <div className="gs-empty" role="status">
      <strong>No agents yet</strong>
      {' — when Gemini sends work to an agent, it shows up here live.'}
    </div>
  );
}

interface GeminiSpaceProps {
  /** True while the Gemini space is showing; false renders the children untouched (Chats). */
  active: boolean;
  rows: AgentRow[];
  agents: AgentDescriptor[];
  selectedId: string | null;
  follow: boolean;
  /** Pane is wide enough for the list column instead of the rail + overlay. */
  wide: boolean;
  listOpen: boolean;
  onToggleList: () => void;
  onSelect: (sessionId: string) => void;
  onToggleFollow: () => void;
  onClearDone: () => void;
  /** Transcript, banners and composer; kept mounted in the same place in both spaces. */
  children?: React.ReactNode;
}

/**
 * #179: wraps the transcript + composer. Chats: transparent wrappers (display: contents).
 * Gemini: agent rail (narrow) or list column (wide), live header, and an empty state.
 */
export function GeminiSpace({
  active,
  rows,
  agents,
  selectedId,
  follow,
  wide,
  listOpen,
  onToggleList,
  onSelect,
  onToggleFollow,
  onClearDone,
  children,
}: GeminiSpaceProps) {
  const selected = active ? rows.find((r) => r.sessionId === selectedId) || null : null;
  const empty = active && rows.length === 0;
  const pick = (id: string) => {
    onSelect(id);
  };
  return (
    <div className={`gs-body${active ? ' is-active' : ''}${active && wide ? ' is-wide' : ''}`}>
      {active && wide && !empty && (
        <div className="gs-side">
          <AgentList rows={rows} agents={agents} selectedId={selectedId} onSelect={pick} onClearDone={onClearDone} />
        </div>
      )}
      <div className="gs-view">
        {active && !wide && !empty && (
          <AgentRail
            rows={rows}
            agents={agents}
            selectedId={selectedId}
            onSelect={pick}
            listOpen={listOpen}
            onToggleList={onToggleList}
            onClearDone={onClearDone}
          />
        )}
        {selected ? <LiveHeader row={selected} agents={agents} follow={follow} onToggleFollow={onToggleFollow} /> : null}
        {empty ? <GeminiEmpty /> : null}
        <div className={`gs-content${empty ? ' is-empty' : ''}`}>{children}</div>
      </div>
    </div>
  );
}

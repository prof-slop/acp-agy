import React, { useEffect, useRef } from 'react';
import { AgentIcon, hasAgentIcon } from './ProviderIcon';
import { agentKeyboardIndex, formatElapsed, isFinishedStatus, spaceSummary } from '../geminiSpace';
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

/**
 * #185: Arrow/Home/End (and Alt+Arrow) move the agent selection from the chip rail
 * or wide sidebar, like the Chats tab strip. Alt+Arrow is consumed here so the
 * global Chats shortcut does not swallow it as a no-op in the Agents space.
 */
function agentNavKeyDown(
  event: React.KeyboardEvent,
  rows: AgentRow[],
  selectedId: string | null,
  onSelect: (sessionId: string) => void,
  itemSelector: string,
) {
  if (event.ctrlKey || event.metaKey) return;
  const key = event.altKey ? (event.key === 'ArrowLeft' || event.key === 'ArrowRight' ? event.key : null) : event.key;
  if (!key) return;
  const current = rows.findIndex((r) => r.sessionId === selectedId);
  const next = agentKeyboardIndex(rows.length, current, key);
  if (next === null) return;
  event.preventDefault();
  event.stopPropagation?.();
  onSelect(rows[next].sessionId);
  const items = (event.currentTarget as HTMLElement | undefined)?.querySelectorAll?.(itemSelector);
  (items?.[next] as HTMLElement | undefined)?.focus?.({ preventScroll: true });
}

/** #185: keep the selected chip/row visible inside its own scroll container. */
function scrollSelectedIntoView(container: HTMLElement | null, selector: string, axis: 'x' | 'y') {
  if (!container || typeof container.querySelector !== 'function' || typeof container.getBoundingClientRect !== 'function') return;
  const el = container.querySelector(selector) as HTMLElement | null;
  if (!el || typeof el.getBoundingClientRect !== 'function') return;
  const a = el.getBoundingClientRect();
  const c = container.getBoundingClientRect();
  if (axis === 'x') {
    if (a.left < c.left || a.right > c.right) {
      const target = Math.max(0, container.scrollLeft + (a.left - c.left) - Math.max(0, (c.width - a.width) / 2));
      if (typeof container.scrollTo === 'function') container.scrollTo({ left: target });
      else container.scrollLeft = target;
    }
  } else if (a.top < c.top || a.bottom > c.bottom) {
    const target = Math.max(0, container.scrollTop + (a.top - c.top) - Math.max(0, (c.height - a.height) / 2));
    if (typeof container.scrollTo === 'function') container.scrollTo({ top: target });
    else container.scrollTop = target;
  }
}

interface RowsProps {
  rows: AgentRow[];
  agents: AgentDescriptor[];
  selectedId: string | null;
  onSelect: (sessionId: string) => void;
  onCloseAgent: (sessionId: string) => void;
}

function AgentButton({
  row, kind, onCloseAgent, children, ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  row: AgentRow;
  kind: 'chip' | 'row';
  onCloseAgent: RowsProps['onCloseAgent'];
}) {
  const closeable = isFinishedStatus(row.status);
  const close = () => onCloseAgent(row.sessionId);
  return (
    <div className={`gs-${kind}-wrap${closeable ? ' closeable' : ''}`}>
      <button
        type="button"
        {...props}
        onKeyDown={(event) => {
          if (closeable && event.key === 'Delete' && !event.repeat) {
            event.preventDefault();
            close();
          }
        }}
      >
        {children}
      </button>
      {closeable && (
        <button type="button" className={`gs-${kind}-close`} aria-label={`Close ${row.title}`} title="Close agent" onClick={close}>
          ×
        </button>
      )}
    </div>
  );
}

function AgentRowItem({
  row,
  agents,
  selected,
  onSelect,
  onCloseAgent,
}: {
  row: AgentRow;
  agents: AgentDescriptor[];
  selected: boolean;
  onSelect: (sessionId: string) => void;
  onCloseAgent: RowsProps['onCloseAgent'];
}) {
  const name = agentName(agents, row.agentId);
  return (
    <AgentButton
      kind="row"
      row={row}
      onCloseAgent={onCloseAgent}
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
    </AgentButton>
  );
}

/** List header ("N agents · M running") plus one row per agent; shared by the overlay and the wide column. */
export function AgentList({
  rows,
  agents,
  selectedId,
  onSelect,
  onCloseAgent,
  onClearDone,
}: RowsProps & { onClearDone: () => void }) {
  const summary = spaceSummary(rows);
  const finished = rows.filter((r) => isFinishedStatus(r.status)).length;
  const listRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const list = listRef.current;
    const scroller = list?.parentElement?.classList.contains('gs-side') ? list.parentElement : list;
    scrollSelectedIntoView(scroller, '.gs-row.on', 'y');
  }, [selectedId, rows.findIndex((row) => row.sessionId === selectedId)]);
  const parts = [`${summary.total} ${summary.total === 1 ? 'agent' : 'agents'}`];
  if (summary.waiting > 0) parts.push(`${summary.waiting} waiting`);
  if (summary.running > 0) parts.push(`${summary.running} running`);
  return (
    <div className="gs-list" ref={listRef} aria-label="Agents">
      <div className="gs-list-head">
        <span>{parts.join(' · ')}</span>
        {finished > 0 && (
          <button
            type="button"
            className="gs-clear"
            title="Hide finished agents from the Agents space without deleting them from History"
            aria-label="Hide finished agents from the Agents space without deleting them from History"
            onClick={onClearDone}
          >
            Hide done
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
          onCloseAgent={onCloseAgent}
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
export function AgentRail({ rows, agents, selectedId, onSelect, onCloseAgent, listOpen, onToggleList, onClearDone }: RailProps) {
  const chipsRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    scrollSelectedIntoView(chipsRef.current, '[aria-selected="true"]', 'x');
  }, [selectedId, rows.findIndex((row) => row.sessionId === selectedId)]);
  return (
    <>
      <div className="gs-rail">
        <div
          className="gs-chips"
          ref={chipsRef}
          role="tablist"
          aria-label="Agents"
          onKeyDown={(event) => agentNavKeyDown(event, rows, selectedId, onSelect, '[role="tab"]')}
        >
          {rows.map((row) => {
            const selected = row.sessionId === selectedId;
            const name = agentName(agents, row.agentId);
            const full = `${name} · ${row.title} · ${row.step}`;
            return (
              <AgentButton
                key={row.sessionId}
                kind="chip"
                row={row}
                onCloseAgent={onCloseAgent}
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
              </AgentButton>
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
            onCloseAgent={onCloseAgent}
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

interface GeminiSpaceProps extends RowsProps {
  /** True while the Gemini space is showing; false renders the children untouched (Chats). */
  active: boolean;
  follow: boolean;
  /** Pane is wide enough for the list column instead of the rail + overlay. */
  wide: boolean;
  listOpen: boolean;
  onToggleList: () => void;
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
  onCloseAgent,
  onToggleFollow,
  onClearDone,
  children,
}: GeminiSpaceProps) {
  const selected = active ? rows.find((r) => r.sessionId === selectedId) || null : null;
  const empty = active && rows.length === 0;
  const listProps = { rows, agents, selectedId, onSelect, onCloseAgent, onClearDone };
  return (
    <div className={`gs-body${active ? ' is-active' : ''}${active && wide ? ' is-wide' : ''}`}>
      {active && wide && !empty && (
        <div
          className="gs-side"
          onKeyDown={(event) => agentNavKeyDown(event, rows, selectedId, onSelect, '.gs-row')}
        >
          <AgentList {...listProps} />
        </div>
      )}
      <div className="gs-view">
        {active && !wide && !empty && (
          <AgentRail
            {...listProps}
            listOpen={listOpen}
            onToggleList={onToggleList}
          />
        )}
        {selected ? <LiveHeader row={selected} agents={agents} follow={follow} onToggleFollow={onToggleFollow} /> : null}
        {empty ? <GeminiEmpty /> : null}
        <div className={`gs-content${empty ? ' is-empty' : ''}`}>{children}</div>
      </div>
    </div>
  );
}

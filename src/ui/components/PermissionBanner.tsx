import React, { memo } from 'react';
import type { AgentDescriptor, PendingPermission, PermissionOption, SessionRecord } from '../types';

interface PermissionBannerProps {
  permissions: PendingPermission[];
  activeSessionId: string | null;
  sessions: SessionRecord[];
  agents: AgentDescriptor[];
  onRespond: (permissionId: string, outcome: 'selected' | 'cancelled', optionId?: string) => void;
  onJumpToSession: (sessionId: string) => void;
}

/** Exactly one primary option: allow_once, else the first allow*, else none. */
export function pickPrimaryOptionId(options: PermissionOption[]): string | null {
  const once = options.find((o) => o.kind === 'allow_once');
  if (once) return once.optionId;
  const allow = options.find((o) => String(o.kind || '').startsWith('allow'));
  return allow ? allow.optionId : null;
}

export interface PermissionDetailView {
  command: string;
  cwd: string;
  /** Remaining tool input (pretty JSON) or the original text when it is not a command. */
  raw: string;
}

/**
 * #95: the agent's raw tool input arrives as a JSON string. Pull out the command
 * and working directory so the user can read them, and keep any other fields
 * visible in `raw` so nothing the agent asked for is hidden.
 */
export function describePermissionDetail(detail: string): PermissionDetailView {
  const text = String(detail || '');
  if (!text.trim()) return { command: '', cwd: '', raw: '' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { command: '', cwd: '', raw: text };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { command: '', cwd: '', raw: text };
  const input = { ...(parsed as Record<string, unknown>) };
  const rawCommand = input.command ?? input.cmd;
  const command = Array.isArray(rawCommand)
    ? rawCommand.map(String).join(' ')
    : typeof rawCommand === 'string'
      ? rawCommand
      : '';
  if (!command) return { command: '', cwd: '', raw: JSON.stringify(parsed, null, 2) };
  const cwd = typeof input.cwd === 'string' ? input.cwd : '';
  delete input.command;
  delete input.cmd;
  delete input.cwd;
  return { command, cwd, raw: Object.keys(input).length ? JSON.stringify(input, null, 2) : '' };
}

const KIND_PHRASE: Record<string, string> = {
  execute: 'shell commands',
  edit: 'file edits',
  read: 'file reads',
  delete: 'file deletions',
  move: 'file moves',
  search: 'searches',
  fetch: 'web fetches',
};

/**
 * #95: "Allow always" does not say what it covers. Say what kind of action it is
 * remembered for, and that the agent (not this UI) decides the exact scope.
 */
export function allowAlwaysHint(
  perm: Pick<PendingPermission, 'kind' | 'title' | 'options'>,
  agentName: string,
): string {
  if (!perm.options.some((o) => o.kind === 'allow_always')) return '';
  const phrase = KIND_PHRASE[String(perm.kind || '').toLowerCase()] || 'actions';
  return `“Allow always” is remembered by ${agentName} for ${phrase} like this one. ${agentName} decides its exact scope.`;
}

export const PermissionBanner = memo(function PermissionBanner({
  permissions,
  activeSessionId,
  sessions,
  agents,
  onRespond,
  onJumpToSession,
}: PermissionBannerProps) {
  if (permissions.length === 0) return null;

  const agentName = (id: string) => agents.find((a) => a.id === id)?.name || id;
  const sessionTitle = (sid: string) => sessions.find((s) => s.sessionId === sid)?.title || sid;

  return (
    <section className="perm-banner" aria-label="Pending permissions">
      {permissions.map((perm) => {
        const isOtherSession = !!activeSessionId && perm.sessionId !== activeSessionId;
        const primaryId = pickPrimaryOptionId(perm.options);
        return (
          <div key={perm.permissionId} className="perm-card">
            <div className="perm-head">
              <span>{perm.title}</span>
              <span className="perm-agent">{agentName(perm.agentId)}</span>
            </div>
            {isOtherSession && (
              <div className="perm-origin">
                <span className="perm-origin-label">From {sessionTitle(perm.sessionId)}</span>
                <button
                  type="button"
                  className="perm-btn perm-view"
                  onClick={() => onJumpToSession(perm.sessionId)}
                >
                  View session
                </button>
              </div>
            )}
            {(() => {
              const view = describePermissionDetail(perm.detail);
              if (!view.command && !view.raw) return null;
              return (
                <div className="perm-detail">
                  {view.command && (
                    <div className="perm-cmd">
                      <span className="perm-cmd-prompt" aria-hidden="true">$ </span>
                      {view.command}
                    </div>
                  )}
                  {view.cwd && <div className="perm-cwd">in {view.cwd}</div>}
                  {view.raw && <div className="perm-raw">{view.raw}</div>}
                </div>
              );
            })()}
            <div className="perm-actions">
              {perm.options.map((opt) => (
                <button
                  key={opt.optionId}
                  type="button"
                  className={`perm-btn${opt.optionId === primaryId ? ' primary' : ''}${
                    String(opt.kind || '').startsWith('reject') ? ' danger' : ''
                  }`}
                  onClick={() => onRespond(perm.permissionId, 'selected', opt.optionId)}
                >
                  {opt.name}
                </button>
              ))}
              {!perm.options.some((o) => String(o.kind || '').startsWith('reject')) && (
                <button
                  type="button"
                  className="perm-btn"
                  onClick={() => onRespond(perm.permissionId, 'cancelled')}
                >
                  Cancel
                </button>
              )}
            </div>
            {allowAlwaysHint(perm, agentName(perm.agentId)) && (
              <div className="perm-scope-hint">{allowAlwaysHint(perm, agentName(perm.agentId))}</div>
            )}
          </div>
        );
      })}
    </section>
  );
});

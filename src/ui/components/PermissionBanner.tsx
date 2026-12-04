import React from 'react';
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

export function PermissionBanner({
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
            {perm.detail && <div className="perm-detail">{perm.detail}</div>}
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
          </div>
        );
      })}
    </section>
  );
}

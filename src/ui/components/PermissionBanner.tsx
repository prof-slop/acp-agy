import React from 'react';
import type { AgentDescriptor, PendingPermission, SessionRecord } from '../types';

interface PermissionBannerProps {
  permissions: PendingPermission[];
  activeSessionId: string | null;
  sessions: SessionRecord[];
  agents: AgentDescriptor[];
  onRespond: (permissionId: string, outcome: 'selected' | 'cancelled', optionId?: string) => void;
}

export function PermissionBanner({
  permissions,
  activeSessionId,
  sessions,
  agents,
  onRespond,
}: PermissionBannerProps) {
  if (permissions.length === 0) return null;

  const agentName = (id: string) => agents.find((a) => a.id === id)?.name || id;
  const sessionTitle = (sid: string) => sessions.find((s) => s.sessionId === sid)?.title || sid;

  return (
    <section className="perm-banner" aria-label="Pending permissions">
      {permissions.map((perm) => {
        const isOtherSession = activeSessionId && perm.sessionId !== activeSessionId;
        return (
          <div key={perm.permissionId} className="perm-card">
            <div className="perm-head">
              <span>{perm.title}</span>
              <span style={{ fontSize: 11, fontWeight: 500, opacity: 0.85 }}>
                {agentName(perm.agentId)}
                {isOtherSession ? ` · ${sessionTitle(perm.sessionId)}` : ''}
              </span>
            </div>
            {perm.detail && <div className="perm-detail">{perm.detail}</div>}
            <div className="perm-actions">
              {perm.options.map((opt, idx) => (
                <button
                  key={opt.optionId}
                  type="button"
                  className={`perm-btn ${idx === 0 || opt.kind === 'allow_once' ? 'primary' : ''}`}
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

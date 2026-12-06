import { openSync, readSync, closeSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CLAUDE_WINDOW_ORDER = ['five_hour', 'seven_day', 'seven_day_sonnet', 'seven_day_opus', 'seven_day_overage_included', 'overage'];

const CLAUDE_WINDOW_LABELS = {
  five_hour: '5-hour',
  seven_day: '7-day',
  seven_day_opus: '7-day · Opus',
  seven_day_sonnet: '7-day · Sonnet',
  seven_day_overage_included: '7-day · Overage',
  overage: 'Overage',
};

function clampPercent(value) {
  return Math.min(100, Math.max(0, Math.round(value)));
}

function normalizeUtilizationPercent(raw) {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  // Claude SDK unifiedWindows emits 0..1 fractions (e.g. 0.26 = 26%); guard > 1 just in case.
  return clampPercent(raw <= 1 ? raw * 100 : raw);
}

function normalizeEpochSeconds(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // Coerce ms timestamps (> 1e12) to seconds so UI formatters get a single unit.
    return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms) && ms > 0) return Math.floor(ms / 1000);
  }
  return null;
}

function formatClaudeWindowLabel(id) {
  if (CLAUDE_WINDOW_LABELS[id]) return CLAUDE_WINDOW_LABELS[id];
  return String(id || 'Limit')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * #87: Normalize `usage_update._meta["_claude/rateLimit"]` (`SDKRateLimitInfo`) into
 * a compact, UI-ready `SessionRateLimits` payload.
 */
export function normalizeClaudeRateLimit(raw, { now = Date.now } = {}) {
  if (!raw || typeof raw !== 'object') return null;

  const topStatus = typeof raw.status === 'string' && raw.status.trim() ? raw.status.trim() : null;
  const rawPrimaryId = raw.rateLimitType ?? raw.rate_limit_type;
  const primaryId = typeof rawPrimaryId === 'string' && rawPrimaryId.trim() ? rawPrimaryId.trim() : null;
  const windows = [];

  const rawUnifiedWindows = raw.unifiedWindows ?? raw.unified_windows;
  if (rawUnifiedWindows && typeof rawUnifiedWindows === 'object') {
    const entries = Object.entries(rawUnifiedWindows);
    entries.sort(([a], [b]) => {
      const ia = CLAUDE_WINDOW_ORDER.indexOf(a);
      const ib = CLAUDE_WINDOW_ORDER.indexOf(b);
      if (ia !== -1 || ib !== -1) return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
      return a.localeCompare(b);
    });
    for (const [id, win] of entries) {
      if (!win || typeof win !== 'object') continue;
      const winStatus = typeof win.status === 'string' && win.status.trim() ? win.status.trim() : topStatus;
      let percent = normalizeUtilizationPercent(win.utilization);
      if (percent === null && winStatus === 'rejected') percent = 100;
      if (percent === null) continue;
      windows.push({
        id,
        label: formatClaudeWindowLabel(id),
        percent,
        resetsAt: normalizeEpochSeconds(win.resetsAt ?? win.resets_at),
        status: winStatus,
      });
    }
  }

  // Fallback when only top-level SDKRateLimitInfo fields are present (no unifiedWindows).
  if (windows.length === 0) {
    let percent = normalizeUtilizationPercent(raw.utilization);
    if (percent === null && topStatus === 'rejected') percent = 100;
    if (percent !== null) {
      const id = primaryId || 'limit';
      windows.push({
        id,
        label: formatClaudeWindowLabel(id),
        percent,
        resetsAt: normalizeEpochSeconds(raw.resetsAt ?? raw.resets_at),
        status: topStatus,
      });
    }
  }

  if (windows.length === 0) return null;

  const derivedStatus =
    topStatus ||
    (windows.some((w) => w.status === 'rejected')
      ? 'rejected'
      : windows.some((w) => w.status === 'allowed_warning')
        ? 'allowed_warning'
        : 'allowed');

  return {
    source: 'claude',
    status: derivedStatus,
    primaryId: primaryId || windows[0].id,
    planType: null,
    updatedAt: typeof now === 'function' ? now() : Date.now(),
    windows,
  };
}

export function formatCodexWindowLabel(windowMinutes, fallback = 'Limit') {
  if (typeof windowMinutes !== 'number' || !Number.isFinite(windowMinutes) || windowMinutes <= 0) {
    return fallback;
  }
  if (windowMinutes < 60) return `${Math.round(windowMinutes)}m`;
  if (windowMinutes < 1440) {
    const hours = Math.round(windowMinutes / 60);
    return `${hours}-hour`;
  }
  const days = Math.round(windowMinutes / 1440);
  return `${days}-day`;
}

/**
 * #87: Normalize a Codex `token_count.rate_limits` snapshot from rollout JSONL logs.
 */
export function normalizeCodexRateLimit(raw, { now = Date.now } = {}) {
  if (!raw || typeof raw !== 'object') return null;

  const windows = [];
  const pushWindow = (id, win, fallbackLabel) => {
    if (!win || typeof win !== 'object') return;
    const rawPct = win.used_percent ?? win.usedPercent;
    if (typeof rawPct !== 'number' || !Number.isFinite(rawPct) || rawPct < 0) return;
    const percent = clampPercent(rawPct);
    const mins = win.window_minutes ?? win.windowDurationMins;
    windows.push({
      id,
      label: formatCodexWindowLabel(mins, fallbackLabel),
      percent,
      resetsAt: normalizeEpochSeconds(win.resets_at ?? win.resetsAt),
      status: percent >= 100 ? 'rejected' : percent >= 80 ? 'allowed_warning' : 'allowed',
    });
  };

  pushWindow('primary', raw.primary, 'Primary');
  pushWindow('secondary', raw.secondary, 'Secondary');

  if (windows.length === 0) return null;

  const reached = Boolean(raw.rate_limit_reached_type);
  const maxPct = Math.max(...windows.map((w) => w.percent));
  const status = reached || maxPct >= 100 ? 'rejected' : maxPct >= 80 ? 'allowed_warning' : 'allowed';
  const planType =
    typeof raw.plan_type === 'string' && raw.plan_type.trim()
      ? raw.plan_type.trim()
      : typeof raw.planType === 'string' && raw.planType.trim()
        ? raw.planType.trim()
        : null;

  return {
    source: 'codex',
    status,
    primaryId: windows[0].id,
    planType,
    updatedAt: typeof now === 'function' ? now() : Date.now(),
    windows,
  };
}

/**
 * Sanitize an already-normalized `SessionRateLimits` object (for persistence / store writes).
 */
export function sanitizeRateLimits(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.windows)) return null;
  const source = raw.source === 'claude' || raw.source === 'codex' ? raw.source : null;
  if (!source) return null;
  const windows = [];
  for (const w of raw.windows) {
    if (!w || typeof w !== 'object') continue;
    if (typeof w.percent !== 'number' || !Number.isFinite(w.percent) || w.percent < 0) continue;
    const id = typeof w.id === 'string' && w.id.trim() ? w.id.trim() : `w${windows.length}`;
    const label = typeof w.label === 'string' && w.label.trim() ? w.label.trim() : id;
    windows.push({
      id,
      label,
      percent: clampPercent(w.percent),
      resetsAt: normalizeEpochSeconds(w.resetsAt),
      status: typeof w.status === 'string' && w.status.trim() ? w.status.trim() : null,
    });
  }
  if (windows.length === 0) return null;
  return {
    source,
    status: typeof raw.status === 'string' && raw.status.trim() ? raw.status.trim() : null,
    primaryId: typeof raw.primaryId === 'string' && raw.primaryId.trim() ? raw.primaryId.trim() : windows[0].id,
    planType: typeof raw.planType === 'string' && raw.planType.trim() ? raw.planType.trim() : null,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : null,
    windows,
  };
}

function readTail(filePath, maxBytes = 131072) {
  let fd = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0) return '';
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    const buf = Buffer.allocUnsafe(len);
    fd = openSync(filePath, 'r');
    const bytesRead = readSync(fd, buf, 0, len, start);
    return buf.toString('utf8', 0, bytesRead);
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function parseLatestRateLimitsFromRollout(filePath, opts) {
  const chunk = readTail(filePath);
  if (!chunk || !chunk.includes('rate_limits')) return null;
  const lines = chunk.split('\n');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line || !line.includes('"token_count"') || !line.includes('"rate_limits"')) continue;
    try {
      const parsed = JSON.parse(line);
      const rl = parsed?.payload?.rate_limits;
      if (rl && typeof rl === 'object') {
        const normalized = normalizeCodexRateLimit(rl, opts);
        if (normalized) return normalized;
      }
    } catch {
      // Ignore partial first line from tail slice or malformed JSONL lines
    }
  }
  return null;
}

function listRecentCodexRollouts(sessionsDir, { acpSessionId = null, maxFiles = 6 } = {}) {
  const numericDesc = (a, b) => b.localeCompare(a);
  const candidates = [];
  let years;
  try {
    years = readdirSync(sessionsDir).filter((d) => /^\d{4}$/.test(d)).sort(numericDesc);
  } catch {
    return [];
  }
  for (const year of years) {
    const yearDir = path.join(sessionsDir, year);
    let months;
    try {
      months = readdirSync(yearDir).filter((d) => /^\d{2}$/.test(d)).sort(numericDesc);
    } catch {
      continue;
    }
    for (const month of months) {
      const monthDir = path.join(yearDir, month);
      let days;
      try {
        days = readdirSync(monthDir).filter((d) => /^\d{2}$/.test(d)).sort(numericDesc);
      } catch {
        continue;
      }
      for (const day of days) {
        const dayDir = path.join(monthDir, day);
        let files;
        try {
          files = readdirSync(dayDir).filter((f) => f.startsWith('rollout-') && f.endsWith('.jsonl'));
        } catch {
          continue;
        }
        const withMtime = [];
        for (const f of files) {
          const full = path.join(dayDir, f);
          try {
            const st = statSync(full);
            withMtime.push({ full, name: f, mtimeMs: st.mtimeMs });
          } catch {
            // ignore vanished file
          }
        }
        withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const entry of withMtime) {
          if (acpSessionId && entry.name.includes(acpSessionId)) {
            candidates.unshift(entry.full);
          } else {
            candidates.push(entry.full);
          }
          if (candidates.length >= maxFiles && !acpSessionId) return candidates;
        }
        if (candidates.length >= maxFiles) return candidates.slice(0, maxFiles);
      }
    }
  }
  return candidates;
}

/**
 * #87: Read the latest Codex subscription rate-limit snapshot from local rollout logs
 * (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`). Returns null when unavailable.
 */
export function readCodexRateLimits({ codexHome, acpSessionId = null, now = Date.now } = {}) {
  const base = codexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const sessionsDir = path.join(base, 'sessions');
  const files = listRecentCodexRollouts(sessionsDir, { acpSessionId });
  for (const filePath of files) {
    const parsed = parseLatestRateLimitsFromRollout(filePath, { now });
    if (parsed) return parsed;
  }
  return null;
}

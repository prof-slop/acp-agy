import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TranscriptItem } from '../types';

// #157: inline Generative UI widget card, full-pane expand overlay, and the
// pure two-way postMessage bridge helpers shared with App.tsx. The widget
// viewer (served from the loopback host in src/server/widget-store.mjs) posts
// `acp-widget:*` messages to window.parent; the parent replies with
// `acp-widget:theme`. Iframes run sandboxed with scripts only (never
// same-origin access), so viewers get an opaque origin and cannot touch the
// App DOM or the loopback endpoints directly.

export interface WidgetSseConfig {
  url: string;
  token: string;
}

const MAX_ASK_CHARS = 8000;
const MAX_CONTEXT_CHARS = 8000;
const MIN_WIDGET_HEIGHT = 160;
const MAX_WIDGET_HEIGHT = 560;
const DEFAULT_WIDGET_HEIGHT = 380;

export type WidgetBridgeMessage =
  | { type: 'acp-widget:ready'; widgetId: string }
  | { type: 'acp-widget:resize'; widgetId: string; height: number }
  | { type: 'acp-widget:ask'; widgetId: string; prompt: string }
  | { type: 'acp-widget:context'; widgetId: string; text: string }
  | { type: 'acp-widget:open-link'; widgetId: string; url: string }
  | { type: 'acp-widget:open-file'; widgetId: string; uri: string }
  | { type: 'acp-widget:close'; widgetId: string };

/** Clamp a requested/initial inline widget height to the card bounds. */
export function clampWidgetHeight(raw: unknown, fallback = DEFAULT_WIDGET_HEIGHT): number {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(value)) return fallback;
  return Math.min(MAX_WIDGET_HEIGHT, Math.max(MIN_WIDGET_HEIGHT, Math.round(value)));
}

/**
 * Build the loopback viewer URL for a widget from the bootstrap SSE config
 * (`{ url: 'http://127.0.0.1:<port>/events', token }`). The viewer path is
 * `/widget/<id>?token=<tok>&theme=<light|dark>&mode=<inline|expanded>`.
 * Returns null when the SSE config or widget id is missing/unusable.
 */
export function buildWidgetIframeUrl(
  sse: WidgetSseConfig | null | undefined,
  widgetId: string | null | undefined,
  theme?: string | null,
  mode?: string | null,
): string | null {
  if (!sse || typeof sse.url !== 'string' || !sse.url || typeof sse.token !== 'string' || !sse.token) return null;
  const id = typeof widgetId === 'string' ? widgetId.trim() : '';
  if (!id) return null;
  let origin: string;
  try {
    origin = new URL(sse.url).origin;
  } catch {
    return null;
  }
  if (!origin || origin === 'null') return null;
  const themeParam = theme === 'dark' ? 'dark' : 'light';
  const modeParam = mode === 'pane' || mode === 'expanded' ? 'expanded' : 'inline';
  return `${origin}/widget/${encodeURIComponent(id)}?token=${encodeURIComponent(sse.token)}&theme=${themeParam}&mode=${modeParam}`;
}

function cleanWidgetId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim();
  return cleaned ? cleaned : null;
}

function cappedTrimmed(raw: unknown, cap: number): string | null {
  if (typeof raw !== 'string') return null;
  return raw.trim().slice(0, cap);
}

function isKnownSource(source: unknown, knownIframeWindows: unknown): boolean {
  if (!source) return false;
  const known = knownIframeWindows as { has?: unknown; includes?: unknown } | null | undefined;
  if (!known) return false;
  if (typeof known.has === 'function') {
    try {
      return Boolean((known.has as (value: unknown) => boolean).call(known, source));
    } catch {
      return false;
    }
  }
  if (Array.isArray(known) || known instanceof Set) {
    return Array.from(known as Iterable<unknown>).includes(source);
  }
  return false;
}

/**
 * Validate an incoming bridge message. Rejects anything whose `event.source`
 * is not a registered widget iframe window, unknown message types, and
 * malformed payloads (empty ask prompts, non-http(s) links, non-file URIs,
 * non-numeric resize heights). Resize heights are clamped to [160, 560];
 * context text may be empty (that clears the per-session slot in App).
 */
export function parseWidgetBridgeMessage(
  event: { source?: unknown; data?: unknown } | null | undefined,
  knownIframeWindows: Set<Window> | Iterable<Window> | null | undefined,
): WidgetBridgeMessage | null {
  if (!event || typeof event !== 'object') return null;
  if (!isKnownSource(event.source, knownIframeWindows)) return null;
  const data = event.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const widgetId = cleanWidgetId(record.widgetId);
  if (!widgetId) return null;

  switch (record.type) {
    case 'acp-widget:ready':
      return { type: 'acp-widget:ready', widgetId };
    case 'acp-widget:close':
      return { type: 'acp-widget:close', widgetId };
    case 'acp-widget:resize': {
      const rawHeight = record.height;
      const value =
        typeof rawHeight === 'number'
          ? rawHeight
          : typeof rawHeight === 'string' && rawHeight.trim() !== ''
            ? Number(rawHeight)
            : Number.NaN;
      if (!Number.isFinite(value)) return null;
      return {
        type: 'acp-widget:resize',
        widgetId,
        height: Math.min(MAX_WIDGET_HEIGHT, Math.max(MIN_WIDGET_HEIGHT, Math.round(value))),
      };
    }
    case 'acp-widget:ask': {
      const prompt = cappedTrimmed(record.prompt, MAX_ASK_CHARS);
      if (!prompt) return null;
      return { type: 'acp-widget:ask', widgetId, prompt };
    }
    case 'acp-widget:context': {
      const text = cappedTrimmed(record.text, MAX_CONTEXT_CHARS);
      if (text === null) return null;
      return { type: 'acp-widget:context', widgetId, text };
    }
    case 'acp-widget:open-link': {
      if (typeof record.url !== 'string') return null;
      const url = record.url.trim();
      if (!/^https?:\/\//i.test(url) || /[\s\u0000-\u001f\u007f]/.test(url)) return null;
      return { type: 'acp-widget:open-link', widgetId, url };
    }
    case 'acp-widget:open-file': {
      if (typeof record.uri !== 'string') return null;
      const uri = record.uri.trim();
      if (!uri || /[\u0000-\u001f\u007f]/.test(uri)) return null;
      // Only file:// URIs and plain absolute/relative workspace paths may be
      // opened in the side pane; any other scheme is rejected.
      if (/^file:\/\//i.test(uri)) return { type: 'acp-widget:open-file', widgetId, uri };
      if (/^[a-z][a-z0-9+.-]*:/i.test(uri) && !/^[a-z]:[\\/]/i.test(uri)) return null;
      if (uri.startsWith('//')) return null;
      return { type: 'acp-widget:open-file', widgetId, uri };
    }
    default:
      return null;
  }
}

type RegisterWindow = (win: Window) => void;

interface WidgetFrameProps {
  src: string | null;
  title: string;
  reloadSeq: number;
  className?: string;
  onRegisterWindow?: RegisterWindow;
  onUnregisterWindow?: RegisterWindow;
}

/**
 * Shared sandboxed iframe. Registers its contentWindow with the parent (for
 * strict event.source checks and theme broadcasts) and unregisters it on
 * unmount/remount; `reloadSeq` in the key forces a fresh viewer document.
 */
const WidgetFrame = memo(function WidgetFrame({
  src,
  title,
  reloadSeq,
  className,
  onRegisterWindow,
  onUnregisterWindow,
}: WidgetFrameProps) {
  const prevWindowRef = useRef<Window | null>(null);
  const registerRef = useRef(onRegisterWindow);
  registerRef.current = onRegisterWindow;
  const unregisterRef = useRef(onUnregisterWindow);
  unregisterRef.current = onUnregisterWindow;

  const handleRef = useCallback((el: HTMLIFrameElement | null) => {
    const win = el?.contentWindow ?? null;
    if (prevWindowRef.current && prevWindowRef.current !== win) {
      unregisterRef.current?.(prevWindowRef.current);
      prevWindowRef.current = null;
    }
    if (win) {
      prevWindowRef.current = win;
      registerRef.current?.(win);
    }
  }, []);

  useEffect(
    () => () => {
      if (prevWindowRef.current) {
        unregisterRef.current?.(prevWindowRef.current);
        prevWindowRef.current = null;
      }
    },
    [],
  );

  return (
    <iframe
      key={reloadSeq}
      ref={handleRef}
      className={className ?? 'widget-frame'}
      title={title}
      src={src ?? undefined}
      sandbox="allow-scripts"
    />
  );
});

export interface WidgetRowProps {
  item: TranscriptItem;
  sse?: WidgetSseConfig | null;
  theme?: string;
  /** Live height from the parent (`acp-widget:resize`); wins over item.height. */
  height?: number;
  onExpand?: (widgetId: string, title: string) => void;
  onRegisterWindow?: RegisterWindow;
  onUnregisterWindow?: RegisterWindow;
}

export const WidgetRow = memo(function WidgetRow({
  item,
  sse,
  theme,
  height,
  onExpand,
  onRegisterWindow,
  onUnregisterWindow,
}: WidgetRowProps) {
  const [reloadSeq, setReloadSeq] = useState(0);
  const widgetId = typeof item.widgetId === 'string' ? item.widgetId : '';
  const title = typeof item.title === 'string' && item.title.trim() ? item.title : 'Widget';
  // Capture the theme at mount/reload only: live theme changes arrive via the
  // parent's acp-widget:theme broadcast, so a new src must not reload (and
  // reset) a running widget on every host theme toggle.
  const themeRef = useRef(theme === 'dark' ? 'dark' : 'light');
  themeRef.current = theme === 'dark' ? 'dark' : 'light';
  const src = useMemo(
    () => buildWidgetIframeUrl(sse, widgetId, themeRef.current, 'inline'),
    // theme is read through themeRef on purpose (see above).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sse, widgetId, reloadSeq],
  );
  const resolvedHeight = clampWidgetHeight(height ?? item.height);

  return (
    <div className="widget-card" data-widget-id={widgetId || undefined}>
      <div className="widget-head">
        <span className="widget-title" title={title}>
          {title}
        </span>
        <span className="widget-head-actions">
          <button type="button" className="widget-head-btn" onClick={() => setReloadSeq((n) => n + 1)}>
            Reload
          </button>
          <button
            type="button"
            className="widget-head-btn"
            disabled={!widgetId}
            onClick={() => widgetId && onExpand?.(widgetId, title)}
          >
            Expand
          </button>
        </span>
      </div>
      {src ? (
        <div className="widget-frame-wrap" style={{ height: resolvedHeight }}>
          <WidgetFrame
            src={src}
            title={title}
            reloadSeq={reloadSeq}
            onRegisterWindow={onRegisterWindow}
            onUnregisterWindow={onUnregisterWindow}
          />
        </div>
      ) : (
        <div className="widget-unavailable" style={{ height: resolvedHeight }}>
          Widget unavailable
        </div>
      )}
    </div>
  );
});

export interface WidgetOverlayProps {
  widgetId: string;
  title: string;
  sse?: WidgetSseConfig | null;
  theme?: string;
  onClose: () => void;
  onRegisterWindow?: RegisterWindow;
  onUnregisterWindow?: RegisterWindow;
}

export const WidgetOverlay = memo(function WidgetOverlay({
  widgetId,
  title,
  sse,
  theme,
  onClose,
  onRegisterWindow,
  onUnregisterWindow,
}: WidgetOverlayProps) {
  const [reloadSeq, setReloadSeq] = useState(0);
  const cleanTitle = title.trim() || 'Widget';
  // Same capture-at-mount theme rationale as WidgetRow.
  const themeRef = useRef(theme === 'dark' ? 'dark' : 'light');
  themeRef.current = theme === 'dark' ? 'dark' : 'light';
  const src = useMemo(
    () => buildWidgetIframeUrl(sse, widgetId, themeRef.current, 'expanded'),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sse, widgetId, reloadSeq],
  );
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div className="widget-overlay" role="dialog" aria-modal="true" aria-label={cleanTitle}>
      <div className="widget-head widget-overlay-head">
        <span className="widget-title" title={cleanTitle}>
          {cleanTitle}
        </span>
        <span className="widget-head-actions">
          <button type="button" className="widget-head-btn" onClick={() => setReloadSeq((n) => n + 1)}>
            Reload
          </button>
          <button type="button" className="widget-head-btn" onClick={() => onClose()}>
            Close
          </button>
        </span>
      </div>
      {src ? (
        <WidgetFrame
          src={src}
          title={cleanTitle}
          reloadSeq={reloadSeq}
          className="widget-frame widget-overlay-frame"
          onRegisterWindow={onRegisterWindow}
          onUnregisterWindow={onUnregisterWindow}
        />
      ) : (
        <div className="widget-unavailable widget-overlay-unavailable">Widget unavailable</div>
      )}
    </div>
  );
});

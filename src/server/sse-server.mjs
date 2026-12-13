import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  WIDGET_CSP_HEADER,
  buildWidgetViewerHtml,
  resolveValidatedSavePath,
  safeWidgetId,
  writeStandaloneWidgetHtml,
} from './widget-store.mjs';

// #157: POST /widgets bodies are bounded (widget records themselves are capped
// at 1.5 MiB by the store; the raw JSON envelope gets a little headroom).
const MAX_WIDGET_BODY_BYTES = Math.floor(1.6 * 1024 * 1024);
// #184: POST /delegate bodies carry a prompt plus delegation flags only.
const MAX_DELEGATE_BODY_BYTES = Math.floor(1.6 * 1024 * 1024);

function widgetUnavailableHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Widget unavailable</title>
<style>
  body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: #f8fafc; color: #0f172a; }
  main { padding: 16px; }
  h1 { font-size: 14px; margin: 0 0 6px; }
  p { font-size: 12px; line-height: 1.5; margin: 0; color: #475569; }
</style>
</head>
<body>
<main>
<h1>Widget no longer cached</h1>
<p>This widget is no longer available. Ask the agent to render it again.</p>
</main>
</body>
</html>`;
}

function isValidToken(provided, expected) {
  if (typeof provided !== 'string' || !provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function writeJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

/**
 * Creates a loopback-only HTTP SSE server that streams hub events to the UI
 * even while long-running MCP tool calls (acp_delegate / acp_wait) block stdio.
 */
export function createSseServer({
  hub,
  eventBus,
  host = '127.0.0.1',
  port = 0,
  heartbeatMs = 8_000,
  maxStreams = 32,
  widgetStore = null,
  onWidgetCreated = null,
  getWorkspaceRoots = null,
  isWidgetSessionAvailable = null,
  dataDir = null,
} = {}) {
  if (host !== '127.0.0.1') {
    throw new Error(`SSE server must bind strictly to 127.0.0.1 (got ${host})`);
  }

  // The event token travels in URLs. Keep command execution credentials file-only.
  const delegateToken = randomBytes(32).toString('hex');
  const token = randomBytes(24).toString('hex');
  const activeStreams = new Set();
  let clientConfig = null;
  let startPromise = null;
  let closed = false;

  function closeHttpServer() {
    if (!httpServer.listening) return Promise.resolve();
    return new Promise((resolve) => {
      httpServer.closeAllConnections?.();
      httpServer.close(() => resolve());
    });
  }

  // #157: loopback widget host. The X-ACP-Token is the same secret handed to
  // the ACP pane (SSE bootstrap) and to the injected acp-genui MCP server;
  // every comparison goes through isValidToken (timingSafeEqual).
  function headerToken(req) {
    const value = req.headers?.['x-acp-token'];
    return typeof value === 'string' ? value : '';
  }

  function anyToken(req, reqUrl) {
    return headerToken(req) || reqUrl.searchParams.get('token') || '';
  }

  // #184: bearer token for the loopback delegation endpoint.
  function bearerToken(req) {
    const auth = req.headers?.authorization;
    if (typeof auth === 'string' && auth) {
      const match = auth.match(/^Bearer\s+(.+)$/i);
      return match ? match[1].trim() : '';
    }
    return '';
  }

  function loopbackFilePath() {
    return dataDir ? path.join(path.resolve(dataDir), 'loopback.json') : null;
  }

  // #184: atomically publish loopback discovery info for scripts/acp-pane.mjs.
  function writeLoopbackFile(origin) {
    const file = loopbackFilePath();
    if (!file) return;
    const dir = path.dirname(file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload = { pid: process.pid, origin, token: delegateToken, updatedAt: new Date().toISOString() };
    const tmp = path.join(dir, `.loopback.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try { chmodSync(tmp, 0o600); } catch { /* best effort */ }
    renameSync(tmp, file);
  }

  function removeLoopbackFile() {
    const file = loopbackFilePath();
    if (!file) return;
    try {
      if (!existsSync(file)) return;
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (Number(parsed?.pid) !== process.pid || parsed.token !== delegateToken) return;
      rmSync(file, { force: true });
    } catch {
      // Only remove the file when we can prove this process owns it.
    }
  }

  async function readJsonBody(req, res, maxBytes) {
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    try {
      for await (const chunk of req) {
        total += chunk.length;
        if (total > maxBytes) {
          tooLarge = true;
          chunks.length = 0;
        } else if (!tooLarge) {
          chunks.push(chunk);
        }
      }
    } catch {
      writeJson(res, 400, { error: 'Bad request' });
      return null;
    }
    if (tooLarge) {
      writeJson(res, 413, { error: 'Delegate payload too large' });
      return null;
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      writeJson(res, 400, { error: 'Invalid JSON' });
      return null;
    }
  }

  // #184: authenticated loopback delegation for scripts/acp-pane.mjs (1-turn CLI).
  async function handlePostDelegate(req, res) {
    if (!isValidToken(bearerToken(req), delegateToken)) {
      writeJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    if (closed) {
      writeJson(res, 503, { error: 'Server closing' });
      return;
    }
    if (!hub || typeof hub.delegatePrompt !== 'function') {
      writeJson(res, 503, { error: 'Delegation unavailable' });
      return;
    }
    const body = await readJsonBody(req, res, MAX_DELEGATE_BODY_BYTES);
    if (body === null && res.writableEnded) return;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      writeJson(res, 400, { error: 'Delegate payload must be a JSON object' });
      return;
    }
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
      writeJson(res, 400, { error: 'prompt is required' });
      return;
    }
    let result;
    try {
      result = await hub.delegatePrompt({ ...body, waitSec: 0 });
    } catch (err) {
      writeJson(res, 500, { error: err?.message || String(err) });
      return;
    }
    let waitInfo = null;
    try {
      if (result && typeof result === 'object' && result.sessionId && result.turnId && typeof hub.getTurnWaitInfo === 'function') {
        waitInfo = hub.getTurnWaitInfo(result.sessionId, result.turnId);
      }
    } catch {
      waitInfo = null;
    }
    writeJson(res, 200, { ...(result || {}), ...(waitInfo || {}) });
  }

  function decodeSegment(segment) {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  }

  function normalizeWidgetMode(raw, fallback = 'inline') {
    if (raw === 'pane' || raw === 'expanded' || raw === 'dashboard') return 'pane';
    if (raw === 'inline') return 'inline';
    return fallback === 'pane' ? 'pane' : 'inline';
  }

  function writeHtml(res, statusCode, html) {
    res.writeHead(statusCode, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': WIDGET_CSP_HEADER,
      'Cache-Control': 'no-store',
    });
    res.end(html);
  }

  function resolveWorkspaceRoots(body, sessionId) {
    // When the host supplies a resolver it is authoritative: a [] result or a
    // throw means "no trusted roots", never "trust the caller's body paths"
    // (that would let any token holder widen savePath confinement at will).
    // Body cwd values are trusted only when no resolver was provided at all.
    if (typeof getWorkspaceRoots === 'function') {
      const roots = [];
      try {
        const provided = getWorkspaceRoots({
          sessionId: sessionId || null,
          cwd: typeof body.cwd === 'string' ? body.cwd : null,
          workspaceCwd: typeof body.workspaceCwd === 'string' ? body.workspaceCwd : null,
        });
        if (Array.isArray(provided)) {
          for (const root of provided) {
            if (typeof root === 'string' && root) roots.push(root);
          }
        } else if (typeof provided === 'string' && provided) {
          roots.push(provided);
        }
      } catch {
        return [];
      }
      return roots;
    }
    const roots = [];
    if (typeof body.workspaceCwd === 'string' && body.workspaceCwd) roots.push(body.workspaceCwd);
    if (typeof body.cwd === 'string' && body.cwd) roots.push(body.cwd);
    return roots;
  }

  async function handlePostWidget(req, res) {
    if (!isValidToken(headerToken(req), token)) {
      writeJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    if (closed) {
      writeJson(res, 503, { error: 'Server closing' });
      return;
    }
    if (!widgetStore) {
      writeJson(res, 503, { error: 'Widget store unavailable' });
      return;
    }

    let body;
    {
      const chunks = [];
      let total = 0;
      let tooLarge = false;
      try {
        for await (const chunk of req) {
          total += chunk.length;
          if (total > MAX_WIDGET_BODY_BYTES) {
            tooLarge = true;
            chunks.length = 0;
          } else if (!tooLarge) {
            chunks.push(chunk);
          }
        }
      } catch {
        if (!res.headersSent) writeJson(res, 400, { error: 'Bad request' });
        return;
      }
      if (tooLarge) {
        writeJson(res, 413, { error: 'Widget payload too large' });
        return;
      }
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        writeJson(res, 400, { error: 'Invalid JSON' });
        return;
      }
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      writeJson(res, 400, { error: 'Widget payload must be a JSON object' });
      return;
    }
    if (typeof body.id === 'string' && body.id && !safeWidgetId(body.id)) {
      writeJson(res, 400, { error: `invalid widget id: ${body.id}` });
      return;
    }

    // Empty/whitespace html counts as omitted, so open_dashboard({ id, html: "" })
    // reopens the stored widget instead of overwriting it with "".
    const hasHtml = typeof body.html === 'string' && body.html.trim().length > 0;
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null;
    const explicitId = typeof body.id === 'string' && body.id ? body.id : null;

    // Reopen requests (open_dashboard) carry no html: resolve by explicit id,
    // falling back to the latest widget for the session only when no id is given.
    let existing = null;
    if (!hasHtml) {
      existing = explicitId ? widgetStore.get(explicitId) : sessionId ? widgetStore.latestForSession(sessionId) : null;
      if (!existing) {
        writeJson(res, 404, { error: 'Widget not found' });
        return;
      }
    }

    const resolvedSessionId = sessionId || existing?.sessionId || null;
    if (resolvedSessionId && typeof isWidgetSessionAvailable === 'function') {
      let available = false;
      try {
        available = await isWidgetSessionAvailable(resolvedSessionId);
      } catch {
        available = false;
      }
      if (!available) {
        writeJson(res, 409, { error: 'Widget session is unavailable or widgets are disabled.' });
        return;
      }
    }

    const candidate = {
      id: explicitId || existing?.id,
      sessionId: sessionId || existing?.sessionId || null,
      mode: normalizeWidgetMode(body.mode, existing?.mode || 'inline'),
      title: typeof body.title === 'string' && body.title ? body.title : existing?.title,
      html: hasHtml ? body.html : existing.html,
      libraries: Array.isArray(body.libraries) ? body.libraries : existing?.libraries,
      height: body.height !== undefined ? body.height : existing?.height,
    };

    // Validate savePath confinement BEFORE persisting, but write the
    // standalone file only AFTER widgetStore.save succeeds — so a rejected
    // savePath never persists a widget and an oversize/invalid payload
    // never leaves an orphaned .html file on disk.
    const hasSavePath = body.savePath !== undefined && body.savePath !== null && body.savePath !== '';
    const saveWorkspaceRoots = hasSavePath ? resolveWorkspaceRoots(body, candidate.sessionId) : [];
    if (hasSavePath) {
      if (typeof body.savePath !== 'string') {
        writeJson(res, 400, { error: 'savePath must be a string' });
        return;
      }
      try {
        resolveValidatedSavePath({ savePath: body.savePath, workspaceRoots: saveWorkspaceRoots });
      } catch (err) {
        writeJson(res, 400, { error: err?.message || 'Invalid savePath' });
        return;
      }
    }

    let record;
    try {
      // Reopens keep the original createdAt; new/updated payloads get a fresh one.
      record = widgetStore.save(hasHtml ? candidate : { ...candidate, createdAt: existing.createdAt });
    } catch (err) {
      writeJson(res, 400, { error: err?.message || 'Invalid widget' });
      return;
    }

    let mirroredPath;
    if (hasSavePath) {
      try {
        mirroredPath = writeStandaloneWidgetHtml({
          savePath: body.savePath,
          workspaceRoots: saveWorkspaceRoots,
          html: record.html,
          libraries: record.libraries,
          title: record.title,
        });
      } catch (err) {
        writeJson(res, 400, { error: err?.message || 'Invalid savePath' });
        return;
      }
    }

    try {
      onWidgetCreated?.(record);
    } catch {
      // Transcript emission is best-effort; the widget itself is already saved.
    }

    writeJson(res, 200, {
      ok: true,
      widget: {
        id: record.id,
        mode: record.mode,
        title: record.title,
        libraries: record.libraries,
        height: record.height,
        createdAt: record.createdAt,
        ...(mirroredPath ? { mirroredPath } : {}),
      },
    });
  }

  function handleGetWidgetJson(req, res, reqUrl, id) {
    if (!isValidToken(anyToken(req, reqUrl), token)) {
      writeJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    if (!widgetStore) {
      writeJson(res, 503, { error: 'Widget store unavailable' });
      return;
    }
    const record = widgetStore.get(id);
    if (!record) {
      writeJson(res, 404, { error: 'Widget not found' });
      return;
    }
    writeJson(res, 200, { ok: true, widget: record });
  }

  function handleGetWidgetViewer(req, res, reqUrl, id) {
    if (!isValidToken(anyToken(req, reqUrl), token)) {
      writeJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    const record = widgetStore ? widgetStore.get(id) : null;
    if (!record) {
      writeHtml(res, 404, widgetUnavailableHtml());
      return;
    }
    const mode = reqUrl.searchParams.get('mode') || (record.mode === 'pane' ? 'expanded' : 'inline');
    const theme = reqUrl.searchParams.get('theme') || 'light';
    writeHtml(res, 200, buildWidgetViewerHtml(record, { theme, mode }));
  }

  const httpServer = http.createServer(async (req, res) => {
    let streamHandle = null;
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'POST' && reqUrl.pathname === '/widgets') {
        await handlePostWidget(req, res);
        return;
      }
      if (req.method === 'POST' && reqUrl.pathname === '/delegate') {
        await handlePostDelegate(req, res);
        return;
      }
      const widgetsMatch = reqUrl.pathname.match(/^\/widgets\/([^/]+)$/);
      if (req.method === 'GET' && widgetsMatch) {
        handleGetWidgetJson(req, res, reqUrl, decodeSegment(widgetsMatch[1]));
        return;
      }
      const widgetMatch = reqUrl.pathname.match(/^\/widget\/([^/]+)$/);
      if (req.method === 'GET' && widgetMatch) {
        handleGetWidgetViewer(req, res, reqUrl, decodeSegment(widgetMatch[1]));
        return;
      }
      if (req.method !== 'GET' || reqUrl.pathname !== '/events') {
        writeJson(res, 404, { error: 'Not found' });
        return;
      }

      const providedToken = reqUrl.searchParams.get('token') || '';
      if (!isValidToken(providedToken, token)) {
        writeJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      if (closed) {
        writeJson(res, 503, { error: 'Server closing' });
        return;
      }

      if (activeStreams.size >= maxStreams) {
        writeJson(res, 503, { error: 'Too many streams' });
        return;
      }

      let connClosed = false;
      let wakeAbort;
      const abortPromise = new Promise((resolve) => {
        wakeAbort = resolve;
      });
      streamHandle = {
        close() {
          if (connClosed) return;
          connClosed = true;
          wakeAbort();
          if (!res.writableEnded) {
            try {
              res.end();
            } catch {
              // Ignore write errors on teardown
            }
          }
          activeStreams.delete(streamHandle);
        },
      };
      const writeSse = (chunk) => {
        try {
          res.write(chunk);
          return true;
        } catch {
          streamHandle.close();
          return false;
        }
      };

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'Access-Control-Allow-Origin': '*',
      });
      res.flushHeaders?.();
      activeStreams.add(streamHandle);
      res.on('close', streamHandle.close);
      res.on('error', streamHandle.close);
      if (!writeSse(': ok\n\n')) return;

      const rawAfterSeq = Number(reqUrl.searchParams.get('afterSeq'));
      let cursor = Number.isFinite(rawAfterSeq) ? rawAfterSeq : 0;
      const viewId = reqUrl.searchParams.get('viewId') || 'sse';
      // #126: a pane bound to an Antigravity conversation only gets that
      // conversation's workspace events (SSE requests carry no MCP _meta).
      const callerConversationId = reqUrl.searchParams.get('conversationId') || null;

      eventBus?.markPollerSeen?.(viewId);

      while (!closed && !connClosed && !req.destroyed && !res.writableEnded) {
        let polled;
        try {
          polled = await Promise.race([
            hub.poll({ afterSeq: cursor, timeoutMs: heartbeatMs, viewId, callerConversationId }),
            abortPromise.then(() => null),
          ]);
        } catch {
          break;
        }
        if (!polled || closed || connClosed || req.destroyed || res.writableEnded) break;
        eventBus?.markPollerSeen?.(viewId);
        if ((Array.isArray(polled.events) && polled.events.length > 0) || polled.truncated) {
          if (!writeSse(`data: ${JSON.stringify(polled)}\n\n`)) break;
          if (typeof polled.seq === 'number') cursor = polled.seq;
        } else if (typeof polled.seq === 'number' && polled.seq > cursor) {
          // #126: every new event was addressed to another pane; skip past them.
          cursor = polled.seq;
        } else if (!writeSse(': ping\n\n')) {
          break;
        }
      }

      streamHandle.close();
    } catch {
      // Malformed request targets (e.g. `//[`) must not become unhandled rejections.
      if (!res.headersSent) {
        try {
          writeJson(res, 400, { error: 'Bad request' });
        } catch {
          // Ignore write errors on a disconnected client
        }
      } else {
        streamHandle?.close();
      }
    }
  });

  async function start() {
    if (closed) throw new Error('SSE server has been closed');
    if (clientConfig) {
      const addr = httpServer.address();
      return { ...clientConfig, port: typeof addr === 'object' && addr ? addr.port : 0 };
    }
    if (startPromise) return startPromise;

    startPromise = new Promise((resolve, reject) => {
      const onError = (err) => {
        httpServer.removeListener('listening', onListening);
        startPromise = null;
        reject(err);
      };
      const onListening = () => {
        httpServer.removeListener('error', onError);
        if (closed) {
          closeHttpServer().then(() => resolve(null), reject);
          return;
        }
        httpServer.unref?.();
        const addr = httpServer.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        const origin = `http://127.0.0.1:${actualPort}`;
        const url = `${origin}/events`;
        clientConfig = { url, token, origin };
        // #184: discovery file for the 1-turn pane CLI; best-effort so a
        // restricted dataDir never blocks the SSE server itself.
        try { writeLoopbackFile(origin); } catch { /* ignore */ }
        resolve({ origin, url, token, port: actualPort });
      };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      try {
        httpServer.listen(port, '127.0.0.1');
      } catch (err) {
        httpServer.removeListener('error', onError);
        httpServer.removeListener('listening', onListening);
        startPromise = null;
        reject(err);
      }
    });

    return startPromise;
  }

  function getClientConfig() {
    return clientConfig ? { ...clientConfig } : null;
  }

  async function close() {
    closed = true;
    clientConfig = null;
    for (const stream of Array.from(activeStreams)) {
      stream.close();
    }
    if (startPromise) {
      try {
        await startPromise;
      } catch {
        // A failed start leaves no listening server to close.
      }
    }
    await closeHttpServer();
    startPromise = null;
    removeLoopbackFile();
  }

  return {
    start,
    getClientConfig,
    close,
  };
}

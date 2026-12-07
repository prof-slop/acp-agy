import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';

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
} = {}) {
  if (host !== '127.0.0.1') {
    throw new Error(`SSE server must bind strictly to 127.0.0.1 (got ${host})`);
  }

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

  const httpServer = http.createServer(async (req, res) => {
    let streamHandle = null;
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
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
  }

  return {
    start,
    getClientConfig,
    close,
  };
}

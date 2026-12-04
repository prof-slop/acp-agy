import { spawn } from 'node:child_process';

const SUPPORTED_APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
]);

const VALID_DECISIONS = new Set(['accept', 'acceptForSession', 'decline', 'cancel']);

export class CodexBridge {
  constructor(options = {}) {
    this.codexBin = options.codexBin || process.env.CODEX_BIN || '/opt/homebrew/bin/codex';
    this.spawnArgs = options.spawnArgs || ['app-server', '--stdio'];
    this.spawnEnv = options.spawnEnv || process.env;
    this.initTimeoutMs = options.initTimeoutMs || 15_000;
    this.maxEvents = options.maxEvents || 500;
    this.clientInfo = options.clientInfo || {
      name: 'antigravity-codex-panel',
      title: 'Codex Panel',
      version: '0.1.0',
    };

    this.child = null;
    this.state = 'idle';
    this.lastError = null;
    this.appServerInfo = null;
    this.startPromise = null;
    this.closing = false;

    this.nextId = 1;
    this.pendingRpc = new Map();
    this.pendingApprovals = new Map();
    this.loadedThreads = new Set();
    this.stdoutBuffer = '';
    this.stderrLines = [];

    this.seq = 0;
    this.events = [];
    this.waiters = new Set();
  }

  markThreadLoaded(threadId) {
    if (typeof threadId === 'string' && threadId.trim()) {
      this.loadedThreads.add(threadId.trim());
    }
  }

  isThreadLoaded(threadId) {
    return Boolean(this.child && this.state === 'ready' && this.loadedThreads.has(String(threadId || '').trim()));
  }

  getStatus() {
    return {
      state: this.state,
      pid: this.child?.pid ?? null,
      lastError: this.lastError,
      seq: this.seq,
      pendingApprovals: this.listPendingApprovals(),
      stderrTail: this.stderrLines.slice(-10),
    };
  }

  listPendingApprovals() {
    return Array.from(this.pendingApprovals.values()).map(({ approvalId, method, params, createdAt }) => ({
      approvalId,
      method,
      params,
      createdAt,
    }));
  }

  pushEvent(method, params) {
    this.seq += 1;
    const event = {
      seq: this.seq,
      ts: Date.now(),
      method,
      params,
    };
    this.events.push(event);
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
    this.wakeWaiters();
    return event;
  }

  wakeWaiters() {
    if (this.waiters.size === 0) return;
    const current = Array.from(this.waiters);
    this.waiters.clear();
    for (const wake of current) {
      wake();
    }
  }

  writeMessage(payload) {
    if (
      !this.child ||
      !this.child.stdin ||
      this.child.stdin.destroyed ||
      this.child.stdin.writableEnded ||
      this.child.exitCode !== null ||
      this.child.signalCode !== null
    ) {
      throw new Error('Codex app-server process is not running');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  sendRawRequest(method, params = {}, timeoutMs = 30_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpc.delete(id);
        reject(new Error(`Codex RPC timeout (${timeoutMs}ms) for ${method}`));
      }, timeoutMs);

      this.pendingRpc.set(id, {
        method,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      try {
        this.writeMessage({ id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  handleStdoutChunk(chunk) {
    this.stdoutBuffer += chunk;
    let nlIndex;
    while ((nlIndex = this.stdoutBuffer.indexOf('\n')) !== -1) {
      const line = this.stdoutBuffer.slice(0, nlIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(nlIndex + 1);
      if (!line) continue;

      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this.recordStderr(`[non-json stdout] ${line.slice(0, 200)}`);
        continue;
      }

      if (!msg || typeof msg !== 'object') continue;
      this.handleMessage(msg);
    }
  }

  handleMessage(msg) {
    const hasId = msg.id !== undefined && msg.id !== null;

    // 1. Response to one of our RPC requests
    if (hasId && msg.method === undefined) {
      const pending = this.pendingRpc.get(msg.id);
      if (!pending) return;
      this.pendingRpc.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message || `Codex RPC error (${msg.error.code})`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Server-initiated request (requires a response with matching id)
    if (hasId && typeof msg.method === 'string') {
      if (SUPPORTED_APPROVAL_METHODS.has(msg.method)) {
        const approvalId = String(msg.id);
        const entry = {
          approvalId,
          rpcId: msg.id,
          method: msg.method,
          params: msg.params || {},
          createdAt: Date.now(),
        };
        this.pendingApprovals.set(approvalId, entry);
        this.pushEvent('approval/requested', {
          approvalId,
          method: entry.method,
          params: entry.params,
          createdAt: entry.createdAt,
        });
        return;
      }

      // Promptly reject unsupported server requests so Codex turns never hang
      try {
        this.writeMessage({
          id: msg.id,
          error: {
            code: -32601,
            message: `Unsupported client request in Codex Panel: ${msg.method}`,
          },
        });
      } catch {
        // Ignore if child is already exiting
      }
      this.pushEvent('bridge/unsupportedRequest', { method: msg.method, id: msg.id });
      return;
    }

    // 3. Server notification
    if (typeof msg.method === 'string') {
      if (msg.method === 'serverRequest/resolved' && msg.params?.requestId !== undefined) {
        this.pendingApprovals.delete(String(msg.params.requestId));
      }
      this.pushEvent(msg.method, msg.params || {});
    }
  }

  recordStderr(text) {
    const lines = String(text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (const line of lines) {
      this.stderrLines.push(line);
    }
    if (this.stderrLines.length > 40) {
      this.stderrLines.splice(0, this.stderrLines.length - 40);
    }
  }

  killChild(child) {
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore already exited child
      }
    }
  }

  handleChildTermination(child, reason) {
    if (this.child !== child) return;
    this.child = null;
    this.startPromise = null;
    this.stdoutBuffer = '';
    this.loadedThreads.clear();

    const pendingList = Array.from(this.pendingRpc.values());
    this.pendingRpc.clear();
    for (const pending of pendingList) {
      pending.reject(new Error(`Codex app-server exited (${reason}) while awaiting ${pending.method}`));
    }

    if (this.pendingApprovals.size > 0) {
      this.pendingApprovals.clear();
    }

    if (!this.closing) {
      this.state = 'error';
      this.lastError = `Codex app-server exited (${reason})`;
      this.pushEvent('bridge/status', {
        state: 'error',
        error: this.lastError,
        stderrTail: this.stderrLines.slice(-5),
      });
    } else {
      this.state = 'idle';
      this.wakeWaiters();
    }
  }

  async ensureStarted() {
    if (
      this.state === 'ready' &&
      this.child &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    ) {
      return { appServerInfo: this.appServerInfo };
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.closing = false;
    this.state = 'starting';
    this.lastError = null;
    this.loadedThreads.clear();

    let spawnedChild = null;
    this.startPromise = (async () => {
      const child = spawn(this.codexBin, this.spawnArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: this.spawnEnv,
      });
      spawnedChild = child;
      this.child = child;
      this.stdoutBuffer = '';

      // Prevent unhandled EPIPE / ERR_STREAM_DESTROYED crashes if child dies during write
      child.stdin.on('error', (err) => {
        this.recordStderr(`[stdin error] ${err.message}`);
      });

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => this.handleStdoutChunk(chunk));

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => this.recordStderr(chunk));

      child.on('error', (err) => {
        this.handleChildTermination(child, `spawn error: ${err.message}`);
      });
      child.on('exit', (code, signal) => {
        const reason = signal ? `signal ${signal}` : `code ${code}`;
        this.handleChildTermination(child, reason);
      });

      const appServerInfo = await this.sendRawRequest(
        'initialize',
        {
          clientInfo: this.clientInfo,
          capabilities: { experimentalApi: true },
        },
        this.initTimeoutMs,
      );

      this.writeMessage({ method: 'initialized', params: {} });
      this.appServerInfo = appServerInfo || {};
      this.state = 'ready';
      this.pushEvent('bridge/status', { state: 'ready', appServerInfo: this.appServerInfo });
      return { appServerInfo: this.appServerInfo };
    })().catch((err) => {
      this.startPromise = null;
      this.state = 'error';
      this.lastError = err?.message || String(err);
      if (spawnedChild) {
        if (this.child === spawnedChild) {
          this.child = null;
        }
        this.killChild(spawnedChild);
      }
      throw err;
    });

    return this.startPromise;
  }

  async request(method, params = {}, timeoutMs = 30_000) {
    await this.ensureStarted();
    return this.sendRawRequest(method, params, timeoutMs);
  }

  respondApproval(approvalId, decision) {
    const key = String(approvalId ?? '').trim();
    if (!VALID_DECISIONS.has(decision)) {
      return { ok: false, error: `Invalid approval decision: ${decision}` };
    }
    const entry = this.pendingApprovals.get(key);
    if (!entry) {
      return { ok: false, error: `Approval request "${key}" not found or already resolved.` };
    }
    this.pendingApprovals.delete(key);
    try {
      this.writeMessage({ id: entry.rpcId, result: { decision } });
    } catch (err) {
      return { ok: false, error: `Failed to send approval reply: ${err?.message || err}` };
    }
    this.pushEvent('approval/resolved', { approvalId: key, decision });
    return { ok: true };
  }

  async poll(afterSeq = 0, timeoutMs = 12_000) {
    const cursor = Number.isFinite(Number(afterSeq)) ? Number(afterSeq) : 0;
    const boundedTimeout = Math.max(50, Math.min(15_000, Number(timeoutMs) || 12_000));

    const slice = () => this.events.filter((e) => e.seq > cursor);
    let immediate = slice();
    if (immediate.length > 0 || this.closing) {
      return {
        seq: this.seq,
        events: immediate,
        pendingApprovals: this.listPendingApprovals(),
        status: this.getStatus(),
      };
    }

    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.waiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, boundedTimeout);
      this.waiters.add(finish);
    });

    return {
      seq: this.seq,
      events: slice(),
      pendingApprovals: this.listPendingApprovals(),
      status: this.getStatus(),
    };
  }

  close() {
    this.closing = true;
    const child = this.child;
    this.child = null;
    this.startPromise = null;
    this.loadedThreads.clear();
    const pendingList = Array.from(this.pendingRpc.values());
    this.pendingRpc.clear();
    for (const pending of pendingList) {
      pending.reject(new Error('Codex bridge closed'));
    }
    this.pendingApprovals.clear();
    this.state = 'idle';
    this.wakeWaiters();
    this.killChild(child);
  }
}

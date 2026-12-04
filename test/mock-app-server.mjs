import process from 'node:process';

const MODE = process.env.MOCK_MODE || 'normal';

let initialized = false;
let sawInitializedNotif = false;
let buffer = '';
let nextServerReqId = 500;
const pendingServerReqs = new Map();
const loadedThreads = new Set();

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendChunked(rawChunks) {
  let delay = 0;
  for (const chunk of rawChunks) {
    setTimeout(() => process.stdout.write(chunk), delay);
    delay += 10;
  }
}

function sendServerRequest(method, params) {
  const id = `srv_${nextServerReqId++}`;
  return new Promise((resolve) => {
    pendingServerReqs.set(String(id), resolve);
    send({ id, method, params });
  });
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;

  if (method === 'initialize') {
    if (MODE === 'hang-init') {
      // Intentionally never reply so initTimeoutMs triggers
      return;
    }
    initialized = true;
    send({ id, result: { userAgent: 'mock-codex/0.172.0', protocolVersion: '2' } });
    return;
  }

  if (!initialized) {
    send({ id, error: { code: -32002, message: 'Not initialized' } });
    return;
  }

  if (MODE === 'crash-after-init') {
    process.exit(17);
    return;
  }

  if (method === 'account/read') {
    send({
      id,
      result: {
        account: { type: 'chatgpt', email: 'test@example.com', planType: 'plus' },
        requiresOpenaiAuth: false,
      },
    });
    return;
  }

  if (method === 'account/rateLimits/read') {
    send({
      id,
      result: {
        ordinaryUsageAllowed: true,
        rateLimits: {
          limitId: 'codex',
          limitName: 'Codex',
          primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1800000000 },
          secondary: { usedPercent: 25, windowDurationMins: 10080, resetsAt: 1800500000 },
        },
        rateLimitsByLimitId: null,
      },
    });
    return;
  }

  if (method === 'model/list') {
    send({
      id,
      result: {
        data: [
          {
            id: 'gpt-5.4',
            model: 'gpt-5.4',
            displayName: 'GPT-5.4',
            description: 'Default mock model',
            hidden: false,
            isDefault: true,
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: [
              { reasoningEffort: 'low', description: 'Fast' },
              { reasoningEffort: 'medium', description: 'Balanced' },
              { reasoningEffort: 'high', description: 'Deep' },
            ],
          },
        ],
        nextCursor: null,
        sawInitializedNotif,
      },
    });
    return;
  }

  if (method === 'thread/list') {
    send({
      id,
      result: {
        data: [
          {
            id: 'thr_1',
            preview: 'Existing thread',
            cwd: '/tmp/project',
            createdAt: 1700000000,
            updatedAt: 1700000100,
            status: { type: 'idle' },
          },
        ],
        nextCursor: null,
      },
    });
    return;
  }

  if (method === 'thread/start') {
    const thread = {
      id: 'thr_new',
      preview: '',
      cwd: params.cwd || '/tmp',
      model: params.model || 'gpt-5.4',
      sandbox: params.sandbox || 'workspace-write',
      approvalPolicy: params.approvalPolicy || 'on-request',
      createdAt: 1700000200,
      updatedAt: 1700000200,
      status: { type: 'idle' },
    };
    loadedThreads.add(thread.id);
    send({ method: 'thread/started', params: { thread } });
    send({ id, result: { thread } });
    return;
  }

  if (method === 'thread/resume') {
    loadedThreads.add(params.threadId);
    send({
      id,
      result: {
        thread: {
          id: params.threadId,
          preview: 'Existing thread',
          cwd: '/tmp/project',
          status: { type: 'idle' },
        },
      },
    });
    return;
  }

  if (method === 'thread/read') {
    send({
      id,
      result: {
        thread: {
          id: params.threadId,
          preview: 'Existing thread',
          cwd: '/tmp/project',
          turns: [
            {
              id: 'turn_prev',
              status: 'completed',
              items: [
                { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'Hi' }] },
                { type: 'agentMessage', id: 'a1', text: 'Hello from Codex!' },
              ],
            },
          ],
        },
      },
    });
    return;
  }

  if (method === 'turn/interrupt') {
    send({ id, result: {} });
    send({
      method: 'turn/completed',
      params: { threadId: params.threadId, turn: { id: params.turnId, status: 'interrupted', items: [] } },
    });
    return;
  }

  if (method === 'turn/start') {
    const text = params.input?.[0]?.text || '';
    const turnId = 'turn_live_1';

    if (text === '__CRASH__') {
      process.exit(42);
      return;
    }

    if (MODE === 'require-loaded' && !loadedThreads.has(params.threadId)) {
      send({ id, error: { code: -32000, message: `Thread ${params.threadId} not loaded` } });
      return;
    }

    send({
      id,
      result: {
        turn: {
          id: turnId,
          status: 'inProgress',
          items: [],
          echoParams: {
            sandboxPolicy: params.sandboxPolicy,
            approvalPolicy: params.approvalPolicy,
            input: params.input,
            model: params.model,
            effort: params.effort,
          },
        },
      },
    });

    if (text === '__CHUNK_NOISE__') {
      const n1 = JSON.stringify({
        method: 'item/agentMessage/delta',
        params: { threadId: params.threadId, turnId, itemId: 'msg_1', delta: 'Hel' },
      });
      const n2 = JSON.stringify({
        method: 'item/agentMessage/delta',
        params: { threadId: params.threadId, turnId, itemId: 'msg_1', delta: 'lo!' },
      });
      sendChunked([
        'not json noise line\n',
        n1.slice(0, 20),
        n1.slice(20) + '\n',
        'another stray warning\n' + n2 + '\n',
      ]);
      return;
    }

    if (text === '__APPROVAL__') {
      const reply1 = await sendServerRequest('item/commandExecution/requestApproval', {
        kind: 'command',
        threadId: params.threadId,
        turnId,
        itemId: 'cmd_1',
        startedAtMs: Date.now(),
        command: 'npm test',
        cwd: '/tmp/project',
      });
      send({ method: 'test/approvalEcho', params: { reply: reply1 } });
      return;
    }

    if (text === '__APPROVAL_RESOLVED_BY_SERVER__') {
      const reqId = `srv_${nextServerReqId++}`;
      send({
        id: reqId,
        method: 'item/commandExecution/requestApproval',
        params: {
          kind: 'command',
          threadId: params.threadId,
          turnId,
          itemId: 'cmd_cancel',
          startedAtMs: Date.now(),
          command: 'rm -rf /tmp/x',
          cwd: '/tmp/project',
        },
      });
      setTimeout(() => {
        send({
          method: 'serverRequest/resolved',
          params: { threadId: params.threadId, requestId: reqId },
        });
      }, 30);
      return;
    }

    if (text === '__UNSUPPORTED_REQ__') {
      const reply = await sendServerRequest('item/tool/requestUserInput', {
        threadId: params.threadId,
        turnId,
        itemId: 'ask_1',
      });
      send({ method: 'test/unsupportedEcho', params: { reply } });
      return;
    }

    send({
      method: 'turn/started',
      params: { threadId: params.threadId, turn: { id: turnId, status: 'inProgress', items: [] } },
    });
    send({
      method: 'item/agentMessage/delta',
      params: { threadId: params.threadId, turnId, itemId: 'msg_1', delta: `Echo: ${text}` },
    });
    send({
      method: 'turn/completed',
      params: { threadId: params.threadId, turn: { id: turnId, status: 'completed', items: [] } },
    });
    return;
  }

  send({ id, error: { code: -32601, message: `Unknown method: ${method}` } });
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.method && msg.id === undefined) {
      if (msg.method === 'initialized') sawInitializedNotif = true;
      continue;
    }
    if (!msg.method && msg.id !== undefined) {
      const resolver = pendingServerReqs.get(String(msg.id));
      if (resolver) {
        pendingServerReqs.delete(String(msg.id));
        resolver(msg);
      }
      continue;
    }
    handleRequest(msg);
  }
});

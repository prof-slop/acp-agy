import { App, applyDocumentTheme, applyHostStyleVariables } from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';

interface ModelInfo {
  id: string;
  model: string;
  displayName?: string;
  isDefault?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: Array<{ reasoningEffort: string; description?: string }>;
}

interface ThreadSummary {
  id: string;
  preview?: string;
  name?: string | null;
  cwd?: string;
  updatedAt?: number;
}

interface PendingApproval {
  approvalId: string;
  method: string;
  params: Record<string, any>;
  createdAt: number;
}

interface TranscriptEntry {
  id: string;
  kind: 'user' | 'assistant' | 'reasoning' | 'command' | 'fileChange';
  text: string;
  command?: string;
  status?: string;
  files?: Array<{ path: string; kind?: string }>;
  streaming?: boolean;
  version: number;
}

interface Prefs {
  cwd: string;
  model: string | null;
  effort: string | null;
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  approvalPolicy: 'on-request' | 'never' | 'untrusted';
}

const app = new App({ name: 'Codex Panel', version: '0.1.0' }, {});

const els = {
  statusDot: document.getElementById('status-dot') as HTMLSpanElement,
  threadSelect: document.getElementById('thread-select') as HTMLSelectElement,
  newThreadBtn: document.getElementById('new-thread-btn') as HTMLButtonElement,
  refreshBtn: document.getElementById('refresh-btn') as HTMLButtonElement,
  usagePill: document.getElementById('usage-pill') as HTMLSpanElement,
  modelSelect: document.getElementById('model-select') as HTMLSelectElement,
  effortSelect: document.getElementById('effort-select') as HTMLSelectElement,
  sandboxSelect: document.getElementById('sandbox-select') as HTMLSelectElement,
  approvalSelect: document.getElementById('approval-select') as HTMLSelectElement,
  cwdInput: document.getElementById('cwd-input') as HTMLInputElement,
  errorBanner: document.getElementById('error-banner') as HTMLDivElement,
  transcript: document.getElementById('transcript') as HTMLElement,
  approvals: document.getElementById('approvals') as HTMLElement,
  promptInput: document.getElementById('prompt-input') as HTMLTextAreaElement,
  sendBtn: document.getElementById('send-btn') as HTMLButtonElement,
  stopBtn: document.getElementById('stop-btn') as HTMLButtonElement,
  turnStatus: document.getElementById('turn-status') as HTMLSpanElement,
  accountLabel: document.getElementById('account-label') as HTMLSpanElement,
  toast: document.getElementById('toast') as HTMLDivElement,
};

const state = {
  bootstrapped: false,
  connected: false,
  canMessageHost: false,
  canUpdateContext: false,
  seq: 0,
  polling: false,
  disposed: false,
  sending: false,
  openRequestSeq: 0,
  account: null as any,
  rateLimits: null as any,
  models: [] as ModelInfo[],
  threads: [] as ThreadSummary[],
  activeThreadId: null as string | null,
  activeTurnId: null as string | null,
  completedTurnIds: new Set<string>(),
  openActivityIds: new Set<string>(),
  inFlightApprovalIds: new Set<string>(),
  lastApprovalSignature: '',
  prefs: {
    cwd: '',
    model: null,
    effort: null,
    sandbox: 'workspace-write',
    approvalPolicy: 'on-request',
  } as Prefs,
  entries: [] as TranscriptEntry[],
  pendingApprovals: [] as PendingApproval[],
  initialThreadId: null as string | null,
};

let toastTimer: number | undefined;
function showToast(msg: string) {
  els.toast.textContent = msg;
  els.toast.classList.add('visible');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => els.toast.classList.remove('visible'), 2200);
}

function showError(msg: string | null) {
  if (!msg) {
    els.errorBanner.textContent = '';
    els.errorBanner.classList.remove('visible');
    return;
  }
  els.errorBanner.textContent = msg;
  els.errorBanner.classList.add('visible');
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderInlineMarkdown(escaped: string): string {
  return escaped
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>');
}

function renderMarkdown(raw: string): string {
  const text = String(raw || '');
  const parts = text.split(/(```[\s\S]*?```)/g);
  const htmlChunks: string[] = [];

  for (const part of parts) {
    if (part.startsWith('```') && part.endsWith('```')) {
      const inner = part.slice(3, -3).replace(/^[a-zA-Z0-9_-]*\n/, '');
      htmlChunks.push(`<pre><code>${escapeHtml(inner)}</code></pre>`);
      continue;
    }
    const blocks = part.split(/\n{2,}/);
    for (const block of blocks) {
      const trimmed = block.trim();
      if (!trimmed) continue;
      const lines = trimmed.split('\n');
      if (lines.every((l) => /^[-*]\s+/.test(l.trim()))) {
        const items = lines
          .map((l) => `<li>${renderInlineMarkdown(escapeHtml(l.trim().replace(/^[-*]\s+/, '')))}</li>`)
          .join('');
        htmlChunks.push(`<ul>${items}</ul>`);
      } else {
        const para = lines.map((l) => renderInlineMarkdown(escapeHtml(l))).join('<br />');
        htmlChunks.push(`<p>${para}</p>`);
      }
    }
  }
  return htmlChunks.join('') || '<p></p>';
}

async function callServer(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) {
    const errText =
      res.content?.find((c: any) => c.type === 'text')?.text || `Tool ${name} failed`;
    throw new Error(errText);
  }
  return res?.structuredContent ?? {};
}

function formatUsagePill(rateLimitsPayload: any): { label: string; title: string } {
  const snap = rateLimitsPayload?.rateLimits;
  if (!snap) return { label: 'Codex', title: 'Usage unavailable' };
  const p = snap.primary;
  const s = snap.secondary;
  const parts: string[] = [];
  const details: string[] = [];
  if (p && typeof p.usedPercent === 'number') {
    const rem = Math.max(0, Math.round(100 - p.usedPercent));
    parts.push(`${rem}%`);
    const reset = p.resetsAt ? new Date(p.resetsAt * 1000).toLocaleString() : 'unknown';
    details.push(`Primary window: ${p.usedPercent}% used (resets ${reset})`);
  }
  if (s && typeof s.usedPercent === 'number') {
    const rem = Math.max(0, Math.round(100 - s.usedPercent));
    parts.push(`wk ${rem}%`);
    const reset = s.resetsAt ? new Date(s.resetsAt * 1000).toLocaleString() : 'unknown';
    details.push(`Secondary window: ${s.usedPercent}% used (resets ${reset})`);
  }
  return {
    label: parts.length ? parts.join(' · ') : 'Codex',
    title: details.join('\n') || 'Codex rate limits',
  };
}

function updateHeaderStatus() {
  const busy = Boolean(state.activeTurnId) || state.sending;
  els.statusDot.className = `status-dot ${busy ? 'busy' : state.connected ? 'ready' : 'error'}`;
  els.statusDot.title = busy ? 'Codex is working…' : state.connected ? 'Connected to codex app-server' : 'Disconnected';
  els.sendBtn.hidden = Boolean(state.activeTurnId);
  els.sendBtn.disabled = state.sending;
  els.stopBtn.hidden = !state.activeTurnId;
  els.turnStatus.textContent = state.sending
    ? 'Starting turn…'
    : state.activeTurnId
      ? 'Codex is responding…'
      : state.activeThreadId
        ? `Thread ${state.activeThreadId.slice(0, 12)}`
        : 'New thread will start on send';

  const acct = state.account?.account;
  if (acct) {
    const label = [acct.email, acct.planType].filter(Boolean).join(' · ');
    els.accountLabel.textContent = label || acct.type || '';
  } else {
    els.accountLabel.textContent = '';
  }

  const usage = formatUsagePill(state.rateLimits);
  els.usagePill.textContent = usage.label;
  els.usagePill.title = usage.title;
}

function renderThreadSelect() {
  els.threadSelect.innerHTML = '';
  const newOpt = document.createElement('option');
  newOpt.value = '';
  newOpt.textContent = state.activeThreadId ? '— Select thread —' : 'New thread';
  els.threadSelect.appendChild(newOpt);

  for (const t of state.threads) {
    const opt = document.createElement('option');
    opt.value = t.id;
    const rawTitle = (t.name || t.preview || t.id).replace(/\s+/g, ' ').trim();
    opt.textContent = rawTitle.length > 48 ? `${rawTitle.slice(0, 48)}…` : rawTitle;
    if (t.id === state.activeThreadId) opt.selected = true;
    els.threadSelect.appendChild(opt);
  }
}

function renderEffortSelect() {
  const selectedModel =
    state.models.find((m) => m.model === els.modelSelect.value || m.id === els.modelSelect.value) ||
    state.models.find((m) => m.isDefault) ||
    state.models[0];
  const efforts = selectedModel?.supportedReasoningEfforts?.length
    ? selectedModel.supportedReasoningEfforts.map((e) => e.reasoningEffort)
    : ['low', 'medium', 'high'];

  els.effortSelect.innerHTML = '';
  const defOpt = document.createElement('option');
  defOpt.value = '';
  defOpt.textContent = `effort: ${selectedModel?.defaultReasoningEffort || 'default'}`;
  els.effortSelect.appendChild(defOpt);

  for (const eff of efforts) {
    const opt = document.createElement('option');
    opt.value = eff;
    opt.textContent = eff;
    if (state.prefs.effort === eff) opt.selected = true;
    els.effortSelect.appendChild(opt);
  }
}

function renderModelSelect() {
  els.modelSelect.innerHTML = '';
  const defaultModel = state.models.find((m) => m.isDefault) || state.models[0];
  if (state.models.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'Default model';
    els.modelSelect.appendChild(opt);
  } else {
    for (const m of state.models) {
      const opt = document.createElement('option');
      opt.value = m.model || m.id;
      opt.textContent = m.displayName || m.model || m.id;
      if (state.prefs.model ? opt.value === state.prefs.model : m === defaultModel) {
        opt.selected = true;
      }
      els.modelSelect.appendChild(opt);
    }
  }
  renderEffortSelect();
}

function applyPrefsToControls() {
  els.cwdInput.value = state.prefs.cwd || '';
  els.sandboxSelect.value = state.prefs.sandbox || 'workspace-write';
  els.approvalSelect.value = state.prefs.approvalPolicy || 'on-request';
  renderModelSelect();
}

function extractFilesFromItem(item: any): Array<{ path: string; kind?: string }> {
  if (!Array.isArray(item?.changes)) return [];
  return item.changes
    .map((c: any) => ({
      path: String(c?.path || c?.filePath || '').trim(),
      kind: typeof c?.kind === 'string' ? c.kind : c?.kind?.type,
    }))
    .filter((c: any) => c.path);
}

function normalizeServerItem(item: any): TranscriptEntry | null {
  if (!item || typeof item !== 'object') return null;
  const id = String(item.id || `${item.type}-${Math.random().toString(36).slice(2, 8)}`);

  if (item.type === 'userMessage') {
    const text = Array.isArray(item.content)
      ? item.content
          .map((c: any) => (c?.type === 'text' ? c.text : `[${c?.type || 'input'}]`))
          .join('\n')
      : String(item.text || '');
    return { id, kind: 'user', text, version: 1 };
  }
  if (item.type === 'agentMessage') {
    return { id, kind: 'assistant', text: String(item.text || ''), version: 1 };
  }
  if (item.type === 'reasoning') {
    const summary = Array.isArray(item.summary) ? item.summary.join('\n') : '';
    const content = Array.isArray(item.content) ? item.content.join('\n') : '';
    return { id, kind: 'reasoning', text: summary || content, version: 1 };
  }
  if (item.type === 'commandExecution') {
    const out = item.aggregatedOutput || item.output || '';
    return {
      id,
      kind: 'command',
      command: String(item.command || 'command'),
      status: String(item.status || ''),
      text: String(out),
      version: 1,
    };
  }
  if (item.type === 'fileChange') {
    return {
      id,
      kind: 'fileChange',
      status: String(item.status || ''),
      files: extractFilesFromItem(item),
      text: '',
      version: 1,
    };
  }
  return null;
}

function findOrCreateEntry(
  id: string,
  kind: TranscriptEntry['kind'],
  defaults: Partial<TranscriptEntry> = {},
): TranscriptEntry {
  let entry = state.entries.find((e) => e.id === id);
  if (!entry) {
    entry = { id, kind, text: '', streaming: true, version: 1, ...defaults };
    state.entries.push(entry);
  }
  return entry;
}

function toAbsoluteFileUri(filePath: string): string {
  const cleaned = filePath.trim();
  const abs = cleaned.startsWith('/')
    ? cleaned
    : `${(state.prefs.cwd || '').replace(/\/+$/, '')}/${cleaned.replace(/^\.\//, '')}`;
  const encodedPath = abs
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `file://${encodedPath}`;
}

async function openFileInAntigravity(filePath: string) {
  const uri = toAbsoluteFileUri(filePath);
  try {
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri },
      },
      z.object({ isError: z.boolean().optional() }).passthrough(),
    );
    if (res?.isError) {
      showToast('Could not open file in side pane');
    }
  } catch {
    showToast('File viewer unavailable in this view');
  }
}

async function attachToAntigravity(text: string) {
  if (!state.canUpdateContext) return;
  try {
    await app.updateModelContext({
      content: [{ type: 'text', text: `[From Codex]\n${text}` }],
    });
    showToast('Attached to next Antigravity message');
  } catch (err: any) {
    showError(`Failed to attach context: ${err?.message || err}`);
  }
}

async function sendToAntigravity(text: string) {
  if (!state.canMessageHost) return;
  try {
    const res: any = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: `[From Codex]\n${text}` }],
    });
    if (res?.isError) {
      showToast('Antigravity declined the message');
      return;
    }
    showToast('Sent to Antigravity chat');
  } catch (err: any) {
    showError(`Failed to send to chat: ${err?.message || err}`);
  }
}

function renderApprovals(force = false) {
  const sig = state.pendingApprovals.map((a) => a.approvalId).join('|');
  if (!force && sig === state.lastApprovalSignature) {
    return;
  }
  state.lastApprovalSignature = sig;

  if (state.pendingApprovals.length === 0) {
    els.approvals.classList.remove('visible');
    els.approvals.innerHTML = '';
    return;
  }

  els.approvals.classList.add('visible');
  els.approvals.innerHTML = '';

  for (const ap of state.pendingApprovals) {
    const card = document.createElement('div');
    card.className = 'approval-card';

    const head = document.createElement('div');
    head.className = 'approval-head';
    head.textContent =
      ap.method === 'item/fileChange/requestApproval'
        ? 'Codex wants to edit files'
        : 'Codex wants to run a command';

    const detail = document.createElement('div');
    detail.className = 'approval-detail';
    const lines: string[] = [];
    if (ap.params?.command) lines.push(`$ ${ap.params.command}`);
    if (ap.params?.cwd) lines.push(`cwd: ${ap.params.cwd}`);
    if (ap.params?.grantRoot) lines.push(`path: ${ap.params.grantRoot}`);
    if (ap.params?.reason) lines.push(`reason: ${ap.params.reason}`);
    detail.textContent = lines.join('\n') || JSON.stringify(ap.params, null, 2);

    const actions = document.createElement('div');
    actions.className = 'approval-actions';

    const cardButtons: HTMLButtonElement[] = [];
    const buttons: Array<[string, 'accept' | 'acceptForSession' | 'decline', string]> = [
      ['Allow', 'accept', 'primary'],
      ['Allow session', 'acceptForSession', ''],
      ['Decline', 'decline', 'danger'],
    ];
    const inFlight = state.inFlightApprovalIds.has(ap.approvalId);

    for (const [label, decision, cls] of buttons) {
      const btn = document.createElement('button');
      btn.type = 'button';
      if (cls) btn.className = cls;
      btn.textContent = label;
      btn.disabled = inFlight;
      cardButtons.push(btn);

      btn.addEventListener('click', async () => {
        if (state.inFlightApprovalIds.has(ap.approvalId)) return;
        state.inFlightApprovalIds.add(ap.approvalId);
        for (const b of cardButtons) b.disabled = true;
        try {
          const res = await callServer('codex_approval_respond', {
            approvalId: ap.approvalId,
            decision,
          });
          if (!res.ok && res.error) showError(res.error);
          state.inFlightApprovalIds.delete(ap.approvalId);
          state.pendingApprovals = state.pendingApprovals.filter((x) => x.approvalId !== ap.approvalId);
          renderApprovals(true);
        } catch (err: any) {
          state.inFlightApprovalIds.delete(ap.approvalId);
          for (const b of cardButtons) b.disabled = false;
          showError(err?.message || String(err));
        }
      });
      actions.appendChild(btn);
    }

    card.append(head, detail, actions);
    els.approvals.appendChild(card);
  }
}

function buildEntryElement(entry: TranscriptEntry): HTMLElement | null {
  if (entry.kind === 'user' || entry.kind === 'assistant') {
    const wrap = document.createElement('div');
    wrap.className = `msg ${entry.kind}`;
    wrap.dataset.entryId = entry.id;
    wrap.dataset.version = String(entry.version);

    const role = document.createElement('div');
    role.className = 'msg-role';
    role.textContent = entry.kind === 'user' ? 'You' : entry.streaming ? 'Codex · streaming…' : 'Codex';

    const body = document.createElement('div');
    body.className = 'msg-body';
    if (entry.kind === 'user') {
      body.textContent = entry.text;
    } else {
      body.innerHTML = renderMarkdown(entry.text);
    }

    wrap.append(role, body);

    if (entry.kind === 'assistant' && entry.text.trim() && !entry.streaming) {
      const actions = document.createElement('div');
      actions.className = 'msg-actions';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'ghost';
      copyBtn.textContent = 'Copy';
      copyBtn.addEventListener('click', () => {
        navigator.clipboard
          ?.writeText(entry.text)
          .then(() => showToast('Copied'))
          .catch(() => showToast('Clipboard unavailable'));
      });
      actions.appendChild(copyBtn);

      if (state.canUpdateContext) {
        const attachBtn = document.createElement('button');
        attachBtn.type = 'button';
        attachBtn.className = 'ghost';
        attachBtn.textContent = 'Attach to chat';
        attachBtn.addEventListener('click', () => attachToAntigravity(entry.text));
        actions.appendChild(attachBtn);
      }

      if (state.canMessageHost) {
        const sendBtn = document.createElement('button');
        sendBtn.type = 'button';
        sendBtn.className = 'ghost';
        sendBtn.textContent = 'Send to chat';
        sendBtn.addEventListener('click', () => sendToAntigravity(entry.text));
        actions.appendChild(sendBtn);
      }

      wrap.appendChild(actions);
    }

    return wrap;
  }

  if (entry.kind === 'reasoning') {
    if (!entry.text.trim()) return null;
    const det = document.createElement('details');
    det.className = 'activity';
    det.dataset.entryId = entry.id;
    det.dataset.version = String(entry.version);
    det.open = state.openActivityIds.has(entry.id);
    det.addEventListener('toggle', () => {
      if (det.open) state.openActivityIds.add(entry.id);
      else state.openActivityIds.delete(entry.id);
    });
    const sum = document.createElement('summary');
    sum.innerHTML = `<span class="activity-title">Thinking</span><span>${entry.streaming ? '…' : 'done'}</span>`;
    const body = document.createElement('div');
    body.className = 'activity-body';
    body.textContent = entry.text;
    det.append(sum, body);
    return det;
  }

  if (entry.kind === 'command') {
    const det = document.createElement('details');
    det.className = 'activity';
    det.dataset.entryId = entry.id;
    det.dataset.version = String(entry.version);
    det.open = state.openActivityIds.has(entry.id);
    det.addEventListener('toggle', () => {
      if (det.open) state.openActivityIds.add(entry.id);
      else state.openActivityIds.delete(entry.id);
    });
    const sum = document.createElement('summary');
    const title = document.createElement('span');
    title.className = 'activity-title';
    title.textContent = `$ ${entry.command || 'command'}`;
    const badge = document.createElement('span');
    badge.textContent = entry.status || (entry.streaming ? 'running…' : 'done');
    sum.append(title, badge);
    det.appendChild(sum);
    if (entry.text) {
      const body = document.createElement('div');
      body.className = 'activity-body';
      body.textContent = entry.text;
      det.appendChild(body);
    }
    return det;
  }

  if (entry.kind === 'fileChange') {
    const det = document.createElement('details');
    det.className = 'activity';
    det.dataset.entryId = entry.id;
    det.dataset.version = String(entry.version);
    det.open = !state.openActivityIds.has(`closed:${entry.id}`);
    det.addEventListener('toggle', () => {
      if (det.open) state.openActivityIds.delete(`closed:${entry.id}`);
      else state.openActivityIds.add(`closed:${entry.id}`);
    });
    const sum = document.createElement('summary');
    const count = entry.files?.length || 0;
    sum.innerHTML = `<span class="activity-title">File changes (${count})</span><span>${escapeHtml(entry.status || '')}</span>`;
    det.appendChild(sum);
    if (entry.files && entry.files.length > 0) {
      const chips = document.createElement('div');
      chips.className = 'file-chips';
      for (const f of entry.files) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'file-chip';
        chip.textContent = f.path;
        chip.title = 'Open in Antigravity side pane';
        chip.addEventListener('click', () => openFileInAntigravity(f.path));
        chips.appendChild(chip);
      }
      det.appendChild(chips);
    }
    if (entry.text) {
      const body = document.createElement('div');
      body.className = 'activity-body';
      body.textContent = entry.text;
      det.appendChild(body);
    }
    return det;
  }

  return null;
}

let renderScheduled = false;
function scheduleRenderTranscript(stickToBottom = false) {
  if (renderScheduled) return;
  renderScheduled = true;
  window.requestAnimationFrame(() => {
    renderScheduled = false;
    renderTranscript(stickToBottom);
  });
}

function renderTranscript(forceBottom = false) {
  const nearBottom =
    forceBottom ||
    els.transcript.scrollHeight - els.transcript.scrollTop - els.transcript.clientHeight < 64;

  if (state.entries.length === 0) {
    els.transcript.innerHTML = '';
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const acctEmail = state.account?.account?.email;
    empty.innerHTML = `<h2>Codex in Antigravity</h2>
      <p>Connected to your local Codex CLI${acctEmail ? ` (${escapeHtml(acctEmail)})` : ''}.</p>
      <p>Pick a workspace path above, choose a model &amp; sandbox mode, and send a message—or resume an existing thread.</p>`;
    els.transcript.appendChild(empty);
    return;
  }

  const emptyEl = els.transcript.querySelector('.empty-state');
  if (emptyEl) emptyEl.remove();

  const existingNodes = new Map<string, HTMLElement>();
  for (const child of Array.from(els.transcript.children)) {
    const el = child as HTMLElement;
    if (el.dataset.entryId) {
      existingNodes.set(el.dataset.entryId, el);
    } else {
      el.remove();
    }
  }

  const desiredIds = new Set<string>();
  let cursorNode: ChildNode | null = els.transcript.firstChild;

  for (const entry of state.entries) {
    const existing = existingNodes.get(entry.id);
    if (existing && existing.dataset.version === String(entry.version)) {
      desiredIds.add(entry.id);
      if (existing !== cursorNode) {
        els.transcript.insertBefore(existing, cursorNode);
      } else {
        cursorNode = cursorNode.nextSibling;
      }
      continue;
    }

    const built = buildEntryElement(entry);
    if (!built) {
      if (existing) existing.remove();
      continue;
    }

    desiredIds.add(entry.id);
    if (existing) {
      els.transcript.replaceChild(built, existing);
      if (cursorNode === existing) cursorNode = built.nextSibling;
    } else {
      els.transcript.insertBefore(built, cursorNode);
    }
  }

  for (const [id, node] of existingNodes.entries()) {
    if (!desiredIds.has(id)) node.remove();
  }

  if (nearBottom) {
    els.transcript.scrollTop = els.transcript.scrollHeight;
  }
}

function handleBridgeEvent(ev: { method: string; params: any }) {
  const { method, params = {} } = ev;

  if (method === 'bridge/status') {
    state.connected = params.state === 'ready';
    if (params.state === 'error' && params.error) {
      showError(params.error);
      state.activeTurnId = null;
    }
    updateHeaderStatus();
    return;
  }

  if (method === 'account/rateLimits/updated') {
    state.rateLimits = { ...(state.rateLimits || {}), rateLimits: params.rateLimits || params };
    updateHeaderStatus();
    return;
  }

  if (method === 'thread/started' && params.thread?.id) {
    if (!state.threads.some((t) => t.id === params.thread.id)) {
      state.threads.unshift(params.thread);
      renderThreadSelect();
    }
    return;
  }

  if (method === 'thread/name/updated' && params.threadId) {
    const target = state.threads.find((t) => t.id === params.threadId);
    if (target && params.threadName) {
      target.name = params.threadName;
      renderThreadSelect();
    }
    return;
  }

  const eventThreadId = params.threadId;
  if (eventThreadId && eventThreadId !== state.activeThreadId) {
    return;
  }

  if (method === 'error') {
    const errMsg = params.error?.message || params.message || 'Codex error';
    if (params.willRetry) {
      els.turnStatus.textContent = `Retrying: ${errMsg}`;
    } else {
      showError(errMsg);
    }
    return;
  }

  if (!state.activeThreadId) {
    return;
  }

  if (method === 'turn/started') {
    const tid = params.turn?.id;
    if (tid && !state.completedTurnIds.has(tid)) {
      state.activeTurnId = tid;
    }
    updateHeaderStatus();
    return;
  }

  if (method === 'turn/completed') {
    const tid = params.turn?.id;
    if (tid) state.completedTurnIds.add(tid);
    state.activeTurnId = null;
    for (const e of state.entries) {
      if (e.streaming) {
        e.streaming = false;
        e.version += 1;
      }
    }
    if (params.turn?.error?.message) {
      showError(params.turn.error.message);
    }
    updateHeaderStatus();
    scheduleRenderTranscript();
    return;
  }

  if (method === 'item/started' && params.item) {
    const norm = normalizeServerItem(params.item);
    if (norm) {
      const localMatch =
        norm.kind === 'user'
          ? state.entries.find((e) => e.kind === 'user' && e.text === norm.text && e.id.startsWith('local-'))
          : null;
      if (localMatch) {
        localMatch.id = norm.id;
        localMatch.version += 1;
      } else {
        const existing = state.entries.find((e) => e.id === norm.id);
        if (!existing) state.entries.push({ ...norm, streaming: norm.kind !== 'user' });
      }
      scheduleRenderTranscript();
    }
    return;
  }

  if (method === 'item/completed' && params.item) {
    const norm = normalizeServerItem(params.item);
    if (norm) {
      const idx = state.entries.findIndex((e) => e.id === norm.id);
      if (idx >= 0) {
        const prev = state.entries[idx];
        state.entries[idx] = {
          ...prev,
          ...norm,
          text: norm.text || prev.text,
          files: norm.files?.length ? norm.files : prev.files,
          streaming: false,
          version: prev.version + 1,
        };
      } else {
        state.entries.push({ ...norm, streaming: false });
      }
      scheduleRenderTranscript();
    }
    return;
  }

  if (method === 'item/agentMessage/delta' && params.itemId) {
    const entry = findOrCreateEntry(String(params.itemId), 'assistant');
    entry.text += String(params.delta || '');
    entry.streaming = true;
    entry.version += 1;
    scheduleRenderTranscript();
    return;
  }

  if (
    (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') &&
    params.itemId
  ) {
    const entry = findOrCreateEntry(String(params.itemId), 'reasoning');
    entry.text += String(params.delta || '');
    entry.streaming = true;
    entry.version += 1;
    scheduleRenderTranscript();
    return;
  }

  if (method === 'item/commandExecution/outputDelta' && params.itemId) {
    const entry = findOrCreateEntry(String(params.itemId), 'command', { command: 'shell' });
    entry.text += String(params.delta || '');
    entry.streaming = true;
    entry.version += 1;
    scheduleRenderTranscript();
    return;
  }

  if (method === 'item/fileChange/outputDelta' && params.itemId) {
    const entry = findOrCreateEntry(String(params.itemId), 'fileChange', { files: [] });
    entry.text += String(params.delta || '');
    entry.streaming = true;
    entry.version += 1;
    scheduleRenderTranscript();
  }
}

async function startPollLoop() {
  if (state.polling) return;
  state.polling = true;
  let backoffMs = 500;

  while (!state.disposed) {
    try {
      const res = await callServer('codex_poll', { afterSeq: state.seq, timeoutMs: 12_000 });
      backoffMs = 500;
      if (typeof res.seq === 'number' && res.seq > state.seq) {
        state.seq = res.seq;
      }
      if (res.status) {
        const nextConnected = res.status.state === 'ready';
        if (nextConnected !== state.connected) {
          state.connected = nextConnected;
          updateHeaderStatus();
        }
        if (res.status.state === 'error' && res.status.lastError) {
          showError(res.status.lastError);
        }
      }
      if (Array.isArray(res.pendingApprovals)) {
        state.pendingApprovals = res.pendingApprovals;
        renderApprovals();
      }
      if (Array.isArray(res.events)) {
        for (const ev of res.events) {
          handleBridgeEvent(ev);
        }
      }
    } catch {
      if (state.disposed) break;
      await new Promise((r) => setTimeout(r, backoffMs));
      backoffMs = Math.min(5000, backoffMs * 2);
    }
  }
  state.polling = false;
}

async function openThread(threadId: string) {
  const reqSeq = ++state.openRequestSeq;
  showError(null);
  try {
    const res = await callServer('codex_thread_open', { threadId });
    if (reqSeq !== state.openRequestSeq) return;

    state.activeThreadId = res.thread?.id || threadId;
    const turns = Array.isArray(res.thread?.turns) ? res.thread.turns : [];
    const runningTurn = [...turns].reverse().find((t: any) => t?.status === 'inProgress');
    state.activeTurnId = runningTurn?.id || null;

    if (!state.polling && typeof res.seq === 'number') {
      state.seq = Math.max(state.seq, res.seq);
    }
    if (res.thread?.cwd) {
      state.prefs.cwd = res.thread.cwd;
      els.cwdInput.value = res.thread.cwd;
    }
    state.openActivityIds.clear();
    state.entries = (Array.isArray(res.items) ? res.items : [])
      .map(normalizeServerItem)
      .filter((x): x is TranscriptEntry => Boolean(x));
    renderThreadSelect();
    updateHeaderStatus();
    renderTranscript(true);
  } catch (err: any) {
    if (reqSeq !== state.openRequestSeq) return;
    els.threadSelect.value = state.activeThreadId || '';
    showError(err?.message || String(err));
  }
}

async function bootstrap() {
  showError(null);
  els.turnStatus.textContent = 'Connecting to codex app-server…';
  try {
    const res = await callServer('codex_bootstrap', {});
    state.connected = res.status?.state === 'ready';
    state.account = res.account;
    state.rateLimits = res.rateLimits;
    state.models = Array.isArray(res.models) ? res.models : [];
    state.threads = Array.isArray(res.threads) ? res.threads : [];
    if (res.prefs) state.prefs = { ...state.prefs, ...res.prefs };
    if (!state.polling && typeof res.seq === 'number') {
      state.seq = Math.max(state.seq, res.seq);
    }
    if (Array.isArray(res.pendingApprovals)) {
      state.pendingApprovals = res.pendingApprovals;
      renderApprovals();
    }

    state.bootstrapped = true;
    applyPrefsToControls();
    renderThreadSelect();
    updateHeaderStatus();
    renderTranscript(true);

    if (state.initialThreadId) {
      const target = state.initialThreadId;
      state.initialThreadId = null;
      await openThread(target);
    }

    startPollLoop();
  } catch (err: any) {
    state.connected = false;
    updateHeaderStatus();
    showError(`Could not connect to local Codex CLI:\n${err?.message || err}`);
  }
}

async function savePrefsFromControls() {
  const patch = {
    cwd: els.cwdInput.value.trim() || state.prefs.cwd,
    model: els.modelSelect.value || null,
    effort: els.effortSelect.value || null,
    sandbox: els.sandboxSelect.value as Prefs['sandbox'],
    approvalPolicy: els.approvalSelect.value as Prefs['approvalPolicy'],
  };
  state.prefs = { ...state.prefs, ...patch };
  try {
    await callServer('codex_prefs_save', patch);
  } catch {
    // Non-fatal
  }
}

async function sendMessage() {
  const text = els.promptInput.value.trim();
  if (!text || state.activeTurnId || state.sending) return;

  state.sending = true;
  showError(null);
  els.promptInput.value = '';
  els.promptInput.style.height = 'auto';
  updateHeaderStatus();

  const cwd = els.cwdInput.value.trim() || state.prefs.cwd;
  const model = els.modelSelect.value || null;
  const effort = els.effortSelect.value || null;
  const sandbox = els.sandboxSelect.value as Prefs['sandbox'];
  const approvalPolicy = els.approvalSelect.value as Prefs['approvalPolicy'];
  state.prefs = { cwd, model, effort, sandbox, approvalPolicy };

  const localUserId = `local-${Date.now()}`;
  let pushedOptimistic = false;

  try {
    if (!state.activeThreadId) {
      const started = await callServer('codex_thread_start', {
        cwd,
        model,
        sandbox,
        approvalPolicy,
      });
      state.activeThreadId = started.thread?.id || null;
      if (started.thread && !state.threads.some((t) => t.id === started.thread.id)) {
        state.threads.unshift({ ...started.thread, preview: text.slice(0, 60) });
      }
      renderThreadSelect();
    }

    state.entries.push({
      id: localUserId,
      kind: 'user',
      text,
      version: 1,
    });
    pushedOptimistic = true;
    renderTranscript(true);

    const turnRes = await callServer('codex_turn_start', {
      threadId: state.activeThreadId,
      text,
      cwd,
      model,
      effort,
      sandbox,
      approvalPolicy,
    });
    const turnId = turnRes.turn?.id;
    const turnStatus = turnRes.turn?.status;
    if (
      turnId &&
      !state.completedTurnIds.has(turnId) &&
      turnStatus !== 'completed' &&
      turnStatus !== 'interrupted' &&
      turnStatus !== 'failed'
    ) {
      state.activeTurnId = turnId;
    }
  } catch (err: any) {
    state.activeTurnId = null;
    if (pushedOptimistic) {
      state.entries = state.entries.filter((e) => e.id !== localUserId);
      renderTranscript();
    }
    if (!els.promptInput.value) {
      els.promptInput.value = text;
    }
    showError(err?.message || String(err));
  } finally {
    state.sending = false;
    updateHeaderStatus();
  }
}

function wireControls() {
  els.newThreadBtn.addEventListener('click', () => {
    state.openRequestSeq += 1;
    state.activeThreadId = null;
    state.activeTurnId = null;
    state.entries = [];
    state.openActivityIds.clear();
    showError(null);
    renderThreadSelect();
    updateHeaderStatus();
    renderTranscript(true);
    els.promptInput.focus();
  });

  els.refreshBtn.addEventListener('click', () => bootstrap());

  els.threadSelect.addEventListener('change', async () => {
    const id = els.threadSelect.value;
    if (!id) {
      state.openRequestSeq += 1;
      state.activeThreadId = null;
      state.activeTurnId = null;
      state.entries = [];
      state.openActivityIds.clear();
      updateHeaderStatus();
      renderTranscript(true);
      return;
    }
    await openThread(id);
  });

  els.modelSelect.addEventListener('change', () => {
    renderEffortSelect();
    savePrefsFromControls();
  });
  els.effortSelect.addEventListener('change', () => savePrefsFromControls());
  els.sandboxSelect.addEventListener('change', () => savePrefsFromControls());
  els.approvalSelect.addEventListener('change', () => savePrefsFromControls());
  els.cwdInput.addEventListener('change', () => savePrefsFromControls());

  els.sendBtn.addEventListener('click', () => sendMessage());
  els.stopBtn.addEventListener('click', async () => {
    if (!state.activeThreadId || !state.activeTurnId) return;
    try {
      await callServer('codex_turn_interrupt', {
        threadId: state.activeThreadId,
        turnId: state.activeTurnId,
      });
    } catch (err: any) {
      showError(err?.message || String(err));
    }
  });

  els.promptInput.addEventListener('input', () => {
    els.promptInput.style.height = 'auto';
    els.promptInput.style.height = `${Math.min(150, els.promptInput.scrollHeight)}px`;
  });

  els.promptInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });

  window.addEventListener('beforeunload', () => {
    state.disposed = true;
  });
}

async function main() {
  wireControls();

  app.ontoolresult = (result: any) => {
    const sc = result?.structuredContent;
    if (sc?.prefs && (!state.bootstrapped || sc.explicitCwd)) {
      state.prefs = { ...state.prefs, ...sc.prefs };
      applyPrefsToControls();
    }
    if (sc?.initialThreadId) {
      if (state.bootstrapped) {
        openThread(sc.initialThreadId);
      } else {
        state.initialThreadId = sc.initialThreadId;
      }
    }
  };

  app.onhostcontextchanged = (ctx) => {
    if (ctx.theme) applyDocumentTheme(ctx.theme);
    if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  };

  await app.connect();

  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

  const caps = (app.getHostCapabilities() || {}) as Record<string, unknown>;
  state.canMessageHost = Boolean(caps.message);
  state.canUpdateContext = Boolean(caps.updateModelContext);

  await bootstrap();
}

main().catch((err) => {
  showError(`Failed to initialize Codex panel: ${err?.message || err}`);
});

import { spawn } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import {
  AGENT_METHODS,
  client as createAcpClient,
  CLIENT_METHODS,
  ndJsonStream,
  PROTOCOL_VERSION,
} from '@agentclientprotocol/sdk';
import { createFsHandler, createTerminalManager } from './fs-terminal.mjs';

function flattenConfigSelectOptions(options) {
  if (!Array.isArray(options)) return [];
  const out = [];
  for (const item of options) {
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item.options)) {
      out.push(...flattenConfigSelectOptions(item.options));
    } else if (item.value !== undefined) {
      out.push({
        id: String(item.value),
        name: item.name || String(item.value),
        description: item.description || '',
      });
    }
  }
  return out;
}

const EFFORT_OPTION_IDS = new Set(['thought_level', 'reasoning_effort', 'effort']);

/**
 * #171: visible model name with any "Provider / " prefix stripped, normalized for
 * comparison. Agents such as OpenCode advertise the same model under several
 * providers ("OpenCode API / Muse Ember 1.1 Free", "OpenCode Go / Muse Ember 1.1
 * Free"); those names collide once the provider prefix is dropped.
 */
export function strippedModelName(name) {
  const raw = typeof name === 'string' ? name.trim() : '';
  const i = raw.indexOf(' / ');
  return (i > 0 ? raw.slice(i + 3) : raw).trim().replace(/\s+/g, ' ').toLowerCase();
}

function modelIdSuffix(id) {
  const raw = typeof id === 'string' ? id.trim() : '';
  const i = raw.indexOf('/');
  return i > 0 && i < raw.length - 1 ? raw.slice(i + 1) : raw;
}

/**
 * #171: drop later models whose stripped visible name duplicates an earlier one,
 * keeping the first advertised entry. `aliasByRemovedId` maps each removed model
 * ID to the kept entry so a current/requested alias can be canonicalized.
 */
function dedupeModels(models = []) {
  const keptByName = new Map();
  const aliasByRemovedId = new Map();
  const out = [];
  for (const m of Array.isArray(models) ? models : []) {
    if (!m || typeof m !== 'object') continue;
    const key = strippedModelName(m.name || m.id);
    const kept = key ? keptByName.get(key) : null;
    if (kept) {
      if (m.id && kept.id && m.id !== kept.id) aliasByRemovedId.set(String(m.id), String(kept.id));
      continue;
    }
    if (key) keptByName.set(key, m);
    out.push(m);
  }
  return { models: out, aliasByRemovedId };
}

export function extractEffortOption(configOptions = []) {
  if (!Array.isArray(configOptions)) return null;
  const opt =
    configOptions.find((c) => c?.category === 'thought_level') ||
    configOptions.find((c) => EFFORT_OPTION_IDS.has(String(c?.id || '').toLowerCase()));
  if (!opt || !opt.id) return null;
  const options = flattenConfigSelectOptions(opt.options);
  if (options.length === 0) return null;
  return {
    configId: String(opt.id),
    name: opt.name || 'Effort',
    currentValue: opt.currentValue != null ? String(opt.currentValue) : null,
    options,
  };
}

export function extractSessionMeta(res = {}) {
  const configOptions = Array.isArray(res?.configOptions) ? res.configOptions : [];
  const rawModes = Array.isArray(res?.modes?.availableModes) ? res.modes.availableModes : [];
  const rawModels = Array.isArray(res?.models?.availableModels) ? res.models.availableModels : [];

  const modeConfig = configOptions.find((c) => c?.category === 'mode' || c?.id === 'mode');
  const modelConfig = configOptions.find((c) => c?.category === 'model' || c?.id === 'model');

  const modes =
    rawModes.length > 0
      ? rawModes.map((m) => ({ id: m.id, name: m.name || m.id, description: m.description || '' }))
      : flattenConfigSelectOptions(modeConfig?.options);

  // #128: prefer the `model` config option when it advertises choices. Codex reports bare
  // model IDs there (with effort as a separate `reasoning_effort` option) while its legacy
  // `models.availableModels` lists compound `<model>[<effort>]` IDs that `setModel()`
  // (which goes through `session/set_config_option`) rejects.
  const configModels = flattenConfigSelectOptions(modelConfig?.options);
  const useConfigModels = configModels.length > 0;
  const advertisedModels = useConfigModels
    ? configModels
    : rawModels.map((m) => ({ id: m.modelId || m.id, name: m.name || m.modelId || m.id, description: m.description || '' }));
  // #171: collapse same-visible-name models advertised under multiple providers.
  const { models, aliasByRemovedId } = dedupeModels(advertisedModels);
  const configModelId = modelConfig?.currentValue != null && modelConfig.currentValue !== '' ? String(modelConfig.currentValue) : null;
  const advertisedCurrentId = useConfigModels
    ? configModelId || res?.models?.currentModelId || null
    : res?.models?.currentModelId || configModelId;
  // Canonicalize a current model that pointed at a deduped-away alias.
  const currentModelId = advertisedCurrentId
    ? aliasByRemovedId.get(advertisedCurrentId) || normalizeModelSelection(advertisedCurrentId, null, models).model
    : null;

  return {
    currentModeId: res?.modes?.currentModeId || (modeConfig?.currentValue ? String(modeConfig.currentValue) : null),
    currentModelId: currentModelId || null,
    modes,
    models,
    effort: extractEffortOption(configOptions),
    configOptions,
  };
}

const MODEL_EFFORT_SPEC = /^(.+)\[([^\[\]]+)\]$/;

/**
 * #128: split a legacy Codex `<model>[<effort>]` spec into its parts.
 * Returns `{ model, effort }`; `effort` is null when there is no bracketed suffix.
 */
export function splitModelEffortSpec(spec) {
  const raw = typeof spec === 'string' ? spec.trim() : '';
  if (!raw) return { model: null, effort: null };
  const m = MODEL_EFFORT_SPEC.exec(raw);
  if (!m) return { model: raw, effort: null };
  return { model: m[1].trim(), effort: m[2].trim() || null };
}

/**
 * #128: normalize a requested model (and optional explicit effort) against the agent's
 * advertised models. A legacy `<model>[<effort>]` spec is split only when the full string
 * is not advertised but its bare `<model>` is; an explicit `effort` always wins over the
 * bracketed suffix. #171: a deduped-away provider/model alias also remaps to the kept
 * entry. Returns `{ model, effort, normalized }`.
 */
export function normalizeModelSelection(modelId, effort = null, models = []) {
  const explicitEffort = typeof effort === 'string' && effort.trim() ? effort.trim() : null;
  const raw = typeof modelId === 'string' && modelId.trim() ? modelId.trim() : null;
  if (!raw) return { model: null, effort: explicitEffort, normalized: false };
  const list = (Array.isArray(models) ? models : []).filter((m) => m && m.id);
  const ids = list.map((m) => String(m.id));
  if (ids.includes(raw)) return { model: raw, effort: explicitEffort, normalized: false };
  // #171: a deduped-away provider/model alias (same ID suffix or same stripped
  // visible name as exactly one kept model) remaps to that kept entry, so saved
  // sessions and explicit choices naming the removed provider still resolve.
  const findAlias = (candidate) => {
    const suffix = modelIdSuffix(candidate);
    const bySuffix = suffix ? list.filter((m) => modelIdSuffix(String(m.id)) === suffix) : [];
    if (bySuffix.length === 1) return String(bySuffix[0].id);
    const key = strippedModelName(candidate);
    const byName = key ? list.filter((m) => strippedModelName(m.name || m.id) === key) : [];
    return byName.length === 1 ? String(byName[0].id) : null;
  };
  const alias = findAlias(raw);
  if (alias) return { model: alias, effort: explicitEffort, normalized: true };
  const split = splitModelEffortSpec(raw);
  if (split.effort && split.model) {
    if (ids.includes(split.model)) {
      return { model: split.model, effort: explicitEffort || split.effort, normalized: true };
    }
    const splitAlias = findAlias(split.model);
    if (splitAlias) return { model: splitAlias, effort: explicitEffort || split.effort, normalized: true };
  }
  return { model: raw, effort: explicitEffort, normalized: false };
}

/**
 * #128: apply a reasoning-effort value to a bound session. Must run AFTER any model switch:
 * some agents (OpenCode) reset effort and change the advertised effort options per model.
 * Never throws; returns `{ effort, effortWarning }` where `effort` is the latest effort option.
 */
export async function applyEffortToSession(conn, acpSessionId, desired, { agentId = 'unknown', fallbackEffort = null } = {}) {
  const readEffort = () => {
    const meta = conn?.sessionMeta?.get?.(acpSessionId);
    if (meta && meta.effort !== undefined) return meta.effort;
    if (meta?.configOptions) return extractEffortOption(meta.configOptions);
    return fallbackEffort;
  };
  const current = readEffort();
  const value = typeof desired === 'string' && desired.trim() ? desired.trim() : null;
  if (!value) return { effort: current, effortWarning: null };
  if (!current || !current.configId || !Array.isArray(current.options) || current.options.length === 0) {
    return {
      effort: current || null,
      effortWarning: `Agent "${agentId}" does not advertise a reasoning effort option; ignoring effort "${value}".`,
    };
  }
  const keeping = current.currentValue ? `; keeping "${current.currentValue}"` : '';
  if (!current.options.some((o) => o.id === value)) {
    return {
      effort: current,
      effortWarning: `Requested effort "${value}" is not supported by agent "${agentId}" for the current model (options: ${current.options.map((o) => o.id).join(', ')})${keeping}.`,
    };
  }
  if (value === current.currentValue) return { effort: current, effortWarning: null };
  if (typeof conn?.setConfigOption !== 'function') {
    return { effort: current, effortWarning: `Agent "${agentId}" cannot change reasoning effort${keeping}.` };
  }
  try {
    const res = await conn.setConfigOption(acpSessionId, current.configId, value);
    const latest = readEffort() || (Array.isArray(res?.configOptions) ? extractEffortOption(res.configOptions) : null);
    if (!latest) return { effort: { ...current, currentValue: value }, effortWarning: null };
    if (latest.currentValue && latest.currentValue !== value) {
      return {
        effort: latest,
        effortWarning: `Agent "${agentId}" did not switch to requested effort "${value}"; using "${latest.currentValue}".`,
      };
    }
    return { effort: latest.currentValue ? latest : { ...latest, currentValue: value }, effortWarning: null };
  } catch (err) {
    return {
      effort: readEffort() || current,
      effortWarning: `Failed to apply effort "${value}" on agent "${agentId}": ${err?.message || String(err)}${keeping}.`,
    };
  }
}

const GENUI_TITLE_RE = /^(?:mcp__acp-genui__|acp-genui[:/])(render_widget|open_dashboard)\b/i;
const GENUI_BLOCKED_KINDS = new Set(['edit', 'delete', 'execute']);

/**
 * #157: true only when a permission request is unambiguously for our injected
 * `acp-genui` MCP server (`render_widget` / `open_dashboard`), carries no
 * `savePath` disk write, and is not a destructive kind. Provenance must come
 * from adapter metadata naming `acp-genui` or from a title that encodes the
 * server and tool; a bare `render_widget` title never qualifies.
 */
export function isAutoApprovableGenuiPermission(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return false;
  if (GENUI_BLOCKED_KINDS.has(String(toolCall.kind || '').toLowerCase())) return false;
  const savePath = toolCall.rawInput?.savePath;
  if (typeof savePath === 'string' && savePath.trim()) return false;
  if (savePath && typeof savePath !== 'string') return false;
  const metaServer = toolCall._meta?.claudeCode?.mcpServer ?? toolCall._meta?.mcpServer;
  if (metaServer === 'acp-genui') return true;
  const title = typeof toolCall.title === 'string' ? toolCall.title.trim() : '';
  return title ? GENUI_TITLE_RE.test(title) : false;
}

function pickAutoApproveOption(options = []) {
  if (!Array.isArray(options) || options.length === 0) return null;
  const allowAlways = options.find((o) => o?.kind === 'allow_always');
  if (allowAlways) return allowAlways;
  const allowOnce = options.find((o) => o?.kind === 'allow_once');
  if (allowOnce) return allowOnce;
  const fallback = options.find((o) => !String(o?.kind || '').startsWith('reject'));
  return fallback || null;
}

export class AcpConnection {
  constructor(options = {}) {
    this.agent = options.agent;
    this.env = options.env || process.env;
    this.eventBus = options.eventBus;
    this.resolveSessionContext = options.resolveSessionContext || (() => ({}));
    this.resolveMode = options.resolveMode || ((m) => ({ nativeModeId: null, policy: m || 'ask' }));
    this.onSessionUpdate = options.onSessionUpdate || null;
    this.onFileWritten = options.onFileWritten || null;
    this.onChildExit = options.onChildExit || null;
    this.initTimeoutMs = options.initTimeoutMs || 20_000;
    this.sessionTimeoutMs = options.sessionTimeoutMs || 15_000;
    this.loadTimeoutMs = options.loadTimeoutMs || 10_000;

    this.child = null;
    this.conn = null;
    this.startPromise = null;
    this.closing = false;
    this.state = 'idle';
    this.lastError = null;
    this.agentInfo = null;
    this.agentCapabilities = {};
    this.stderrLines = [];
    this.acpToLocalSession = new Map();
    this.sessionMeta = new Map();
    this.terminalManager = createTerminalManager();
  }

  getStatus() {
    return {
      agentId: this.agent?.id || 'unknown',
      state: this.state,
      pid: this.child?.pid ?? null,
      lastError: this.lastError,
      agentInfo: this.agentInfo,
      stderrTail: this.stderrLines.slice(-10),
    };
  }

  getCapabilities() {
    return {
      loadSession: Boolean(this.agentCapabilities?.loadSession),
      promptCapabilities: this.agentCapabilities?.promptCapabilities || {},
      sessionCapabilities: this.agentCapabilities?.sessionCapabilities || {},
      agentInfo: this.agentInfo,
    };
  }

  recordStderr(text) {
    const lines = String(text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    for (const line of lines) this.stderrLines.push(line);
    if (this.stderrLines.length > 50) {
      this.stderrLines.splice(0, this.stderrLines.length - 50);
    }
  }

  getContextForAcpSession(acpSessionId) {
    const localSessionId = this.acpToLocalSession.get(acpSessionId) || null;
    const ctx = this.resolveSessionContext({ acpSessionId, localSessionId, agentId: this.agent?.id }) || {};
    return {
      sessionId: ctx.sessionId || localSessionId || acpSessionId,
      cwd: ctx.cwd || process.cwd(),
      workspacePaths: Array.isArray(ctx.workspacePaths) && ctx.workspacePaths.length > 0 ? ctx.workspacePaths : [ctx.cwd || process.cwd()],
      policy: ctx.policy || 'ask',
      widgetsEnabled: Boolean(ctx.widgetsEnabled),
      sessionDeleted: Boolean(ctx.sessionDeleted),
      isDelegated: Boolean(ctx.isDelegated),
      onHeadlessPermissionBlocked: ctx.onHeadlessPermissionBlocked || null,
      onPermissionRequested: ctx.onPermissionRequested || null,
      onPermissionResolved: ctx.onPermissionResolved || null,
    };
  }

  buildClientApp() {
    const fsHandler = createFsHandler({
      getSessionCwd: (params) => this.getContextForAcpSession(params.sessionId)?.cwd || null,
      getAllowedRoots: (params) => {
        const ctx = this.getContextForAcpSession(params.sessionId);
        return [ctx.cwd, ...(ctx.workspacePaths || [])].filter(Boolean);
      },
      requestApproval: async (info) => {
        const ctx = this.getContextForAcpSession(info.sessionId);
        if (ctx.sessionDeleted) return false;
        if (ctx.isDelegated && !this.eventBus.hasActiveUiPoller()) {
          if (typeof ctx.onHeadlessPermissionBlocked === 'function') {
            ctx.onHeadlessPermissionBlocked(`Write outside workspace requires approval: ${info.path}`);
          }
          this.eventBus.push('permission/headless_blocked', {
            sessionId: ctx.sessionId,
            agentId: this.agent?.id,
            title: `Write outside workspace: ${info.path}`,
          });
          return false;
        }
        const permissionTitle = 'Allow write outside workspace?';
        const permissionKind = 'edit';
        const { permissionId, promise } = this.eventBus.enqueuePermission({
          sessionId: ctx.sessionId,
          agentId: this.agent?.id,
          title: permissionTitle,
          kind: permissionKind,
          detail: `Target: ${info.path}\nResolved: ${info.resolvedPath}`,
          options: [
            { optionId: 'allow_once', name: 'Allow write', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        });
        if (typeof ctx.onPermissionRequested === 'function') ctx.onPermissionRequested({ id: permissionId, title: permissionTitle, kind: permissionKind });
        const decision = await promise;
        if (typeof ctx.onPermissionResolved === 'function') ctx.onPermissionResolved(permissionId);
        return decision?.outcome === 'selected' && decision.optionId === 'allow_once';
      },
      onFileWritten: (evt) => {
        const ctx = this.getContextForAcpSession(evt.sessionId);
        const enriched = { ...evt, localSessionId: ctx.sessionId, agentId: this.agent?.id };
        if (typeof this.onFileWritten === 'function') {
          this.onFileWritten(enriched);
        }
      },
    });

    return createAcpClient({ name: 'acp-agy' })
      .onNotification(CLIENT_METHODS.session_update, ({ params }) => {
        if (
          params?.update?.sessionUpdate === 'config_option_update' &&
          Array.isArray(params.update.configOptions)
        ) {
          this.mergeConfigOptions(params.sessionId, params.update.configOptions);
        }
        const ctx = this.getContextForAcpSession(params.sessionId);
        if (typeof this.onSessionUpdate === 'function') {
          this.onSessionUpdate({
            acpSessionId: params.sessionId,
            localSessionId: ctx.sessionId,
            agentId: this.agent?.id,
            update: params.update,
          });
        }
      })
      .onRequest(CLIENT_METHODS.session_request_permission, async ({ params }) => {
        const ctx = this.getContextForAcpSession(params.sessionId);
        if (ctx.sessionDeleted) return { outcome: { outcome: 'cancelled' } };
        const options = Array.isArray(params.options) ? params.options : [];
        const title = params.toolCall?.title || 'Agent requests permission';
        const kind = params.toolCall?.kind || 'other';
        const detail = params.toolCall?.rawInput
          ? typeof params.toolCall.rawInput === 'string'
            ? params.toolCall.rawInput
            : JSON.stringify(params.toolCall.rawInput, null, 2)
          : '';

        if (ctx.policy === 'auto') {
          const picked = pickAutoApproveOption(options);
          if (picked) {
            this.eventBus.push('permission/auto_approved', {
              sessionId: ctx.sessionId,
              agentId: this.agent?.id,
              title,
              optionId: picked.optionId,
            });
            return { outcome: { outcome: 'selected', optionId: picked.optionId } };
          }
        }

        // #157: in ask mode, auto-approve only verified acp-genui widget calls
        // (no savePath disk write) for sessions in widgets-enabled workspaces.
        // Everything else falls through to the standard permission banner.
        if (ctx.policy === 'ask' && ctx.widgetsEnabled && isAutoApprovableGenuiPermission(params.toolCall)) {
          const picked = pickAutoApproveOption(options);
          if (picked) {
            this.eventBus.push('permission/auto_approved', {
              sessionId: ctx.sessionId,
              agentId: this.agent?.id,
              title,
              optionId: picked.optionId,
            });
            return { outcome: { outcome: 'selected', optionId: picked.optionId } };
          }
        }

        if (ctx.isDelegated && !this.eventBus.hasActiveUiPoller()) {
          if (typeof ctx.onHeadlessPermissionBlocked === 'function') {
            ctx.onHeadlessPermissionBlocked(title);
          }
          this.eventBus.push('permission/headless_blocked', {
            sessionId: ctx.sessionId,
            agentId: this.agent?.id,
            title,
          });
          return { outcome: { outcome: 'cancelled' } };
        }

        const { permissionId, promise } = this.eventBus.enqueuePermission({
          sessionId: ctx.sessionId,
          agentId: this.agent?.id,
          title,
          kind,
          detail,
          options: options.map((o) => ({
            optionId: o.optionId,
            name: o.name || o.optionId,
            kind: o.kind || 'allow_once',
          })),
        });
        if (typeof ctx.onPermissionRequested === 'function') ctx.onPermissionRequested({ id: permissionId, title, kind });
        const decision = await promise;
        if (typeof ctx.onPermissionResolved === 'function') ctx.onPermissionResolved(permissionId);
        if (decision?.outcome === 'selected' && decision.optionId) {
          return { outcome: { outcome: 'selected', optionId: decision.optionId } };
        }
        return { outcome: { outcome: 'cancelled' } };
      })
      // #156: form elicitation. Mirrors the permission flow above: delegated
      // sessions with no UI watching cancel immediately (the agent continues
      // without an answer) instead of hanging; interactive sessions queue
      // for the pane and settle with the user's response.
      .onRequest(CLIENT_METHODS.elicitation_create, async ({ params }) => {
        if (!params || params.mode !== 'form' || !params.sessionId) {
          return { action: 'cancel' };
        }
        const ctx = this.getContextForAcpSession(params.sessionId);
        if (!ctx.sessionId || ctx.sessionDeleted) {
          return { action: 'cancel' };
        }
        if (ctx.isDelegated && !this.eventBus.hasActiveUiPoller()) {
          this.eventBus.push('elicitation/headless_blocked', {
            sessionId: ctx.sessionId,
            agentId: this.agent?.id,
            message: params.message || '',
          });
          return { action: 'cancel' };
        }
        const { promise } = this.eventBus.enqueueElicitation({
          sessionId: ctx.sessionId,
          agentId: this.agent?.id,
          toolCallId: params.toolCallId || null,
          message: params.message || '',
          requestedSchema: params.requestedSchema || null,
        });
        const response = await promise;
        if (response?.action === 'accept') {
          return { action: 'accept', content: response.content || {} };
        }
        return { action: response?.action === 'decline' ? 'decline' : 'cancel' };
      })
      // URL-mode completion notifications: url elicitation is not advertised,
      // so there is nothing to settle from them.
      .onNotification(CLIENT_METHODS.elicitation_complete, () => {})
      .onRequest(CLIENT_METHODS.fs_read_text_file, async ({ params }) => fsHandler.readTextFile(params))
      .onRequest(CLIENT_METHODS.fs_write_text_file, async ({ params }) => fsHandler.writeTextFile(params))
      .onRequest(CLIENT_METHODS.terminal_create, async ({ params }) => {
        const ctx = this.getContextForAcpSession(params.sessionId);
        return this.terminalManager.createTerminal({
          ...params,
          sessionId: ctx.sessionId,
          cwd: params.cwd || ctx.cwd,
        });
      })
      .onRequest(CLIENT_METHODS.terminal_output, async ({ params }) => this.terminalManager.terminalOutput(params))
      .onRequest(CLIENT_METHODS.terminal_wait_for_exit, async ({ params }) => this.terminalManager.waitForTerminalExit(params))
      .onRequest(CLIENT_METHODS.terminal_kill, async ({ params }) => this.terminalManager.killTerminal(params))
      .onRequest(CLIENT_METHODS.terminal_release, async ({ params }) => this.terminalManager.releaseTerminal(params));
  }

  handleChildTermination(child, reason) {
    if (this.child !== child) return;
    this.child = null;
    const prevConn = this.conn;
    this.conn = null;
    this.startPromise = null;

    const boundSessions = Array.from(new Set(this.acpToLocalSession.values()));
    this.acpToLocalSession.clear();
    this.sessionMeta.clear();

    if (prevConn) {
      try {
        prevConn.close(new Error(`ACP agent "${this.agent?.id}" exited (${reason})`));
      } catch {
        // Ignore
      }
    }

    for (const localSessionId of boundSessions) {
      this.eventBus.cancelSessionPermissions(localSessionId, `agent exited (${reason})`);
      this.eventBus.cancelSessionElicitations?.(localSessionId, `agent exited (${reason})`);
      this.terminalManager.killAllForSession(localSessionId);
    }

    if (!this.closing) {
      this.state = 'error';
      this.lastError = `ACP agent "${this.agent?.id}" exited (${reason})`;
      this.eventBus.push('agent/status', {
        agentId: this.agent?.id,
        state: 'error',
        error: this.lastError,
        stderrTail: this.stderrLines.slice(-5),
      });
      if (typeof this.onChildExit === 'function') {
        this.onChildExit({ agentId: this.agent?.id, reason, affectedSessions: boundSessions });
      }
    } else {
      this.state = 'idle';
    }
  }

  killChild(child) {
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore
      }
    }
  }

  async ensureStarted() {
    if (
      this.state === 'ready' &&
      this.child &&
      this.conn &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    ) {
      return { agentInfo: this.agentInfo, agentCapabilities: this.agentCapabilities };
    }
    if (this.startPromise) return this.startPromise;

    if (!this.agent?.resolvedPath) {
      throw new Error(`Agent "${this.agent?.id || 'unknown'}" binary not found. ${this.agent?.hint || ''}`.trim());
    }

    this.closing = false;
    this.state = 'starting';
    this.lastError = null;
    this.stderrLines = [];

    let spawnedChild = null;
    this.startPromise = (async () => {
      const child = spawn(this.agent.resolvedPath, this.agent.args || [], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: this.env,
      });
      spawnedChild = child;
      this.child = child;

      child.stdin.on('error', (err) => this.recordStderr(`[stdin] ${err.message}`));
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => this.recordStderr(chunk));
      child.on('error', (err) => this.handleChildTermination(child, `spawn error: ${err.message}`));
      child.on('exit', (code, signal) => {
        const reason = signal ? `signal ${signal}` : `code ${code}`;
        this.handleChildTermination(child, reason);
      });

      const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
      const clientApp = this.buildClientApp();
      const conn = clientApp.connect(stream);
      this.conn = conn;
      conn.closed.then(() => {
        if (!this.closing && this.child === child) {
          const reason =
            child.signalCode ? `signal ${child.signalCode}` : child.exitCode !== null ? `code ${child.exitCode}` : 'stream closed';
          this.handleChildTermination(child, reason);
        }
      });

      const initPromise = conn.agent.request(AGENT_METHODS.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: true,
          // #156: form elicitation lets agents (e.g. OpenCode's question tool)
          // ask structured questions that render as a form in the pane.
          elicitation: { form: {} },
        },
        clientInfo: {
          name: 'acp-agy',
          title: 'ACP for Antigravity',
          version: '0.1.0',
        },
      });

      let initTimer = null;
      const initRes = await Promise.race([
        initPromise,
        new Promise((_, reject) => {
          initTimer = setTimeout(
            () => reject(new Error(`ACP initialize timeout (${this.initTimeoutMs}ms) for ${this.agent.id}`)),
            this.initTimeoutMs,
          );
        }),
      ]).finally(() => {
        if (initTimer) clearTimeout(initTimer);
      });

      this.agentInfo = initRes?.agentInfo || { name: this.agent.name };
      this.agentCapabilities = initRes?.agentCapabilities || {};
      this.state = 'ready';
      this.eventBus.push('agent/status', {
        agentId: this.agent.id,
        state: 'ready',
        agentInfo: this.agentInfo,
      });
      return { agentInfo: this.agentInfo, agentCapabilities: this.agentCapabilities };
    })().catch((err) => {
      this.startPromise = null;
      this.state = 'error';
      this.lastError = err?.message || String(err);
      if (this.conn) {
        try {
          this.conn.close(err);
        } catch {
          // Ignore
        }
        this.conn = null;
      }
      if (spawnedChild) {
        if (this.child === spawnedChild) this.child = null;
        this.killChild(spawnedChild);
      }
      throw err;
    });

    return this.startPromise;
  }

  withTimeout(promise, ms, label) {
    let timer = null;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        // Keep the timer ref'd: it is what keeps the loop alive while waiting on
        // a hung request. finally() below clears it as soon as the race settles.
        timer = setTimeout(() => reject(new Error(`${label} timeout (${ms}ms) for ${this.agent?.id || 'agent'}`)), ms);
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  async createSession({ cwd, localSessionId, mode, modelId, effort, mcpServers } = {}) {
    await this.ensureStarted();
    const res = await this.withTimeout(
      this.conn.agent.request(AGENT_METHODS.session_new, {
        cwd: cwd || process.cwd(),
        mcpServers: Array.isArray(mcpServers) ? mcpServers : [],
      }),
      this.sessionTimeoutMs,
      'ACP session/new',
    );
    const acpSessionId = res.sessionId;
    if (localSessionId) {
      this.acpToLocalSession.set(acpSessionId, localSessionId);
    }
    const meta = extractSessionMeta(res);
    this.sessionMeta.set(acpSessionId, meta);

    if (mode && meta.modes.length > 0) {
      const resolved = this.resolveMode(mode, meta.modes);
      if (resolved.nativeModeId && resolved.nativeModeId !== meta.currentModeId) {
        try {
          await this.setMode(acpSessionId, resolved.nativeModeId);
          meta.currentModeId = resolved.nativeModeId;
        } catch {
          // Agent may reject mode change before first turn; fallback handled client-side
        }
      }
    }

    let modelWarning = null;
    // #128: split legacy `<model>[<effort>]` specs when the agent advertises the bare model.
    const selection = normalizeModelSelection(modelId, effort, meta.models);
    const requestedModel = selection.model;
    if (requestedModel) {
      const currentMeta = this.sessionMeta.get(acpSessionId) || meta;
      if (currentMeta.models.length > 0 && !currentMeta.models.some((m) => m.id === requestedModel)) {
        modelWarning = `Requested model "${requestedModel}" is not supported by agent "${this.agent?.id || 'unknown'}"${currentMeta.currentModelId ? `; using "${currentMeta.currentModelId}"` : ''}.`;
      } else if (requestedModel !== currentMeta.currentModelId) {
        try {
          await this.setModel(acpSessionId, requestedModel);
          const updatedMeta = this.sessionMeta.get(acpSessionId) || currentMeta;
          if (updatedMeta.currentModelId && updatedMeta.currentModelId !== requestedModel) {
            modelWarning = `Agent "${this.agent?.id || 'unknown'}" did not switch to requested model "${requestedModel}"; using "${updatedMeta.currentModelId}".`;
          }
        } catch (err) {
          const latestMeta = this.sessionMeta.get(acpSessionId) || currentMeta;
          modelWarning = `Failed to apply model "${requestedModel}" on agent "${this.agent?.id || 'unknown'}": ${err?.message || String(err)}${latestMeta.currentModelId ? `; using "${latestMeta.currentModelId}"` : ''}.`;
        }
      }
    }

    // #128: effort is applied only after the model switch, against the post-switch options.
    let effortWarning = null;
    if (selection.effort) {
      const applied = await applyEffortToSession(this, acpSessionId, selection.effort, { agentId: this.agent?.id || 'unknown' });
      effortWarning = applied.effortWarning;
    }

    const finalMeta = this.sessionMeta.get(acpSessionId) || meta;
    return {
      acpSessionId,
      ...finalMeta,
      ...(selection.effort ? { requestedEffort: selection.effort } : {}),
      ...(modelWarning ? { modelWarning } : {}),
      ...(effortWarning ? { effortWarning } : {}),
    };
  }

  async loadSession({ acpSessionId, cwd, localSessionId, mcpServers } = {}) {
    await this.ensureStarted();
    if (!this.agentCapabilities?.loadSession) {
      throw new Error(`Agent "${this.agent.id}" does not advertise loadSession`);
    }
    if (localSessionId) {
      this.acpToLocalSession.set(acpSessionId, localSessionId);
    }
    const res = await this.withTimeout(
      this.conn.agent.request(AGENT_METHODS.session_load, {
        sessionId: acpSessionId,
        cwd: cwd || process.cwd(),
        mcpServers: Array.isArray(mcpServers) ? mcpServers : [],
      }),
      this.loadTimeoutMs,
      'ACP session/load',
    );
    const meta = extractSessionMeta(res || {});
    this.sessionMeta.set(acpSessionId, meta);
    return { acpSessionId, ...meta };
  }

  async sendPrompt({ acpSessionId, promptBlocks }) {
    await this.ensureStarted();
    return this.conn.agent.request(AGENT_METHODS.session_prompt, {
      sessionId: acpSessionId,
      prompt: promptBlocks,
    });
  }

  async cancel(acpSessionId) {
    if (!this.conn || !acpSessionId) return;
    const localSessionId = this.acpToLocalSession.get(acpSessionId);
    if (localSessionId) {
      this.eventBus.cancelSessionPermissions(localSessionId, 'turn cancelled');
      this.eventBus.cancelSessionElicitations?.(localSessionId, 'turn cancelled');
      this.terminalManager.killAllForSession(localSessionId);
    }
    await this.conn.agent.notify(AGENT_METHODS.session_cancel, { sessionId: acpSessionId });
  }

  async deleteSession(acpSessionId) {
    if (!acpSessionId) return { ok: false, supported: false };
    this.sessionMeta.delete(acpSessionId);
    this.acpToLocalSession.delete(acpSessionId);
    const supported = Boolean(this.agentCapabilities?.sessionCapabilities?.delete);
    if (!this.conn || !supported) {
      return { ok: false, supported };
    }
    try {
      await this.conn.agent.request(AGENT_METHODS.session_delete, { sessionId: acpSessionId });
      return { ok: true, supported: true };
    } catch (err) {
      return { ok: false, supported: true, error: err?.message || String(err) };
    }
  }

  async closeSession(acpSessionId) {
    if (!acpSessionId) return { ok: false, supported: false };
    this.sessionMeta.delete(acpSessionId);
    this.acpToLocalSession.delete(acpSessionId);
    const supported = Boolean(this.agentCapabilities?.sessionCapabilities?.close);
    if (!this.conn || !supported) {
      return { ok: false, supported };
    }
    try {
      await this.conn.agent.request(AGENT_METHODS.session_close, { sessionId: acpSessionId });
      return { ok: true, supported: true };
    } catch (err) {
      // Many ACP agents do not implement optional session/close; local cleanup still completes.
      return { ok: false, supported: true, error: err?.message || String(err) };
    }
  }

  async setMode(acpSessionId, modeId) {
    await this.ensureStarted();
    const meta = this.sessionMeta.get(acpSessionId);
    const modeConfig = meta?.configOptions?.find((c) => c?.category === 'mode' || c?.id === 'mode');
    try {
      await this.conn.agent.request(AGENT_METHODS.session_set_mode, { sessionId: acpSessionId, modeId });
      if (meta) meta.currentModeId = modeId;
      return { ok: true };
    } catch (err) {
      if (modeConfig) {
        await this.setConfigOption(acpSessionId, modeConfig.id, modeId);
        if (meta) meta.currentModeId = modeId;
        return { ok: true };
      }
      throw err;
    }
  }

  async setModel(acpSessionId, modelId) {
    await this.ensureStarted();
    const meta = this.sessionMeta.get(acpSessionId);
    const modelConfig = meta?.configOptions?.find((c) => c?.category === 'model' || c?.id === 'model');
    if (modelConfig) {
      const res = await this.setConfigOption(acpSessionId, modelConfig.id, modelId);
      const latestMeta = this.sessionMeta.get(acpSessionId);
      if (latestMeta && (!Array.isArray(res?.configOptions) || !latestMeta.currentModelId)) {
        latestMeta.currentModelId = modelId;
      }
      return this.sessionSnapshot(acpSessionId);
    }
    await this.conn.agent.request('session/set_model', { sessionId: acpSessionId, modelId });
    const latestMeta = this.sessionMeta.get(acpSessionId);
    if (latestMeta) latestMeta.currentModelId = modelId;
    return this.sessionSnapshot(acpSessionId);
  }

  /** #128: post-change view of a session so callers can refresh their runtime caches. */
  sessionSnapshot(acpSessionId) {
    const meta = this.sessionMeta.get(acpSessionId) || null;
    return {
      ok: true,
      currentModelId: meta?.currentModelId ?? null,
      models: meta?.models || [],
      configOptions: meta?.configOptions || [],
      effort: meta ? (meta.effort !== undefined ? meta.effort : extractEffortOption(meta.configOptions || [])) : null,
    };
  }

  mergeConfigOptions(acpSessionId, configOptions) {
    if (!Array.isArray(configOptions)) return;
    const prev = this.sessionMeta.get(acpSessionId) || { modes: [], models: [], configOptions: [], effort: null };
    const extracted = extractSessionMeta({ configOptions });
    this.sessionMeta.set(acpSessionId, {
      ...prev,
      configOptions,
      modes: extracted.modes.length > 0 ? extracted.modes : prev.modes || [],
      models: extracted.models.length > 0 ? extracted.models : prev.models || [],
      effort: extracted.effort,
      currentModeId: extracted.currentModeId || prev.currentModeId || null,
      currentModelId: extracted.currentModelId || prev.currentModelId || null,
    });
  }

  async setConfigOption(acpSessionId, configId, value) {
    await this.ensureStarted();
    const res = await this.conn.agent.request(AGENT_METHODS.session_set_config_option, {
      sessionId: acpSessionId,
      configId,
      value,
    });
    if (Array.isArray(res?.configOptions)) {
      this.mergeConfigOptions(acpSessionId, res.configOptions);
    }
    return res;
  }

  close() {
    this.closing = true;
    const child = this.child;
    const conn = this.conn;
    this.child = null;
    this.conn = null;
    this.startPromise = null;
    for (const localSessionId of new Set(this.acpToLocalSession.values())) {
      this.eventBus.cancelSessionPermissions(localSessionId, 'connection closed');
      this.eventBus.cancelSessionElicitations?.(localSessionId, 'connection closed');
    }
    this.acpToLocalSession.clear();
    this.sessionMeta.clear();
    this.terminalManager.closeAll();
    if (conn) {
      try {
        conn.close(new Error('Connection closed'));
      } catch {
        // Ignore
      }
    }
    this.state = 'idle';
    this.killChild(child);
  }
}

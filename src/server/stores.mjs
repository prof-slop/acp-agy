import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { isEphemeralWorktreePath } from './ephemeral-workspace.mjs';
import { canonicalPath, isSamePath } from './worktrees.mjs';
import { sanitizeRateLimits } from './rate-limits.mjs';
import { readPendingHeadlessDrops, removeHeadlessDropsForSession } from './headless-runs.mjs';
import { normalizePresetsByCwd } from './workspace-presets.mjs';
import { sanitizeReviewSource } from './review-link.mjs';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '.superpowers',
  'dist',
  '.next',
  'build',
  'coverage',
  '.cache',
  '.turbo',
]);

/** #79: true when every query character appears in order (fuzzy @-picker candidates). */
function isSubsequence(needle, haystack) {
  let at = 0;
  for (const ch of needle) {
    at = haystack.indexOf(ch, at);
    if (at < 0) return false;
    at += 1;
  }
  return true;
}

function compileGitignorePattern(rawLine) {
  let line = String(rawLine || '').replace(/\r$/, '');
  if (!line.trim() || line.trimStart().startsWith('#')) return null;
  let negated = false;
  if (line.startsWith('!')) {
    negated = true;
    line = line.slice(1);
  }
  if (line.startsWith('\\#') || line.startsWith('\\!')) {
    line = line.slice(1);
  }
  line = line.replace(/\s+$/, '');
  if (!line) return null;

  const dirOnly = line.endsWith('/');
  if (dirOnly) line = line.slice(0, -1);
  if (!line) return null;

  const anchored = line.startsWith('/');
  if (anchored) line = line.slice(1);
  const hasSlash = anchored || line.includes('/');

  let reStr = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '*' && line[i + 1] === '*') {
      if (line[i + 2] === '/') {
        reStr += '(?:.*/)?';
        i += 3;
      } else {
        reStr += '.*';
        i += 2;
      }
    } else if (ch === '*') {
      reStr += '[^/]*';
      i += 1;
    } else if (ch === '?') {
      reStr += '[^/]';
      i += 1;
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      reStr += `\\${ch}`;
      i += 1;
    } else {
      reStr += ch;
      i += 1;
    }
  }
  return { negated, dirOnly, hasSlash, regex: new RegExp(`^${reStr}$`) };
}

function createGitignoreMatcher(gitignoreText) {
  const rules = String(gitignoreText || '')
    .split('\n')
    .map(compileGitignorePattern)
    .filter(Boolean);
  if (rules.length === 0) return () => false;

  return (relPath, baseName, isDir) => {
    let ignored = false;
    for (const rule of rules) {
      if (rule.dirOnly && !isDir) continue;
      const target = rule.hasSlash ? relPath : baseName;
      if (rule.regex.test(target)) {
        ignored = !rule.negated;
      }
    }
    return ignored;
  };
}

function normalizeNonEmpty(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function writeJsonAtomic(filePath, data, { compact = false } = {}) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, compact ? JSON.stringify(data) : JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, filePath);
}

function statSignature(filePath) {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

function readJsonSafe(filePath, fallback, onDiskRead) {
  try {
    if (!existsSync(filePath)) return fallback;
    if (typeof onDiskRead === 'function') onDiskRead(filePath);
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

// #157: per-workspace Generative UI widgets opt-in. Only boolean `true`
// entries are stored (absent = disabled); keys are path-resolved and the map
// is bounded to 64 workspaces with the oldest entries evicted first.
export const MAX_WIDGET_WORKSPACES = 64;

export function normalizeWidgetsByCwd(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = new Map();
  for (const [key, value] of Object.entries(raw)) {
    if (value !== true) continue;
    const cleaned = normalizeNonEmpty(key);
    if (!cleaned) continue;
    const resolved = path.resolve(cleaned);
    entries.delete(resolved);
    entries.set(resolved, true);
    while (entries.size > MAX_WIDGET_WORKSPACES) {
      entries.delete(entries.keys().next().value);
    }
  }
  return Object.fromEntries(entries);
}

export function createPrefsStore(dataDir, { onDiskRead } = {}) {
  const filePath = path.join(dataDir, 'prefs.json');
  const defaults = {
    agent: 'claude',
    mode: 'ask',
    modelsByAgent: {},
    effortByKey: {},
    presetsByCwd: {},
    widgetsEnabledByCwd: {},
    cwd: null,
    pinnedCwd: null,
  };
  let cachedSig = undefined;
  let cachedPrefs = null;

  function load() {
    const sig = statSignature(filePath);
    if (sig === cachedSig && cachedPrefs !== null) {
      return {
        ...cachedPrefs,
        modelsByAgent: { ...cachedPrefs.modelsByAgent },
        effortByKey: { ...cachedPrefs.effortByKey },
        presetsByCwd: normalizePresetsByCwd(cachedPrefs.presetsByCwd),
        widgetsEnabledByCwd: normalizeWidgetsByCwd(cachedPrefs.widgetsEnabledByCwd),
      };
    }
    if (sig === null) {
      cachedSig = null;
      cachedPrefs = { ...defaults, modelsByAgent: {}, effortByKey: {}, presetsByCwd: {}, widgetsEnabledByCwd: {} };
      return { ...cachedPrefs, modelsByAgent: {}, effortByKey: {}, presetsByCwd: {}, widgetsEnabledByCwd: {} };
    }
    const parsed = readJsonSafe(filePath, null, onDiskRead);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      cachedSig = sig;
      cachedPrefs = { ...defaults, modelsByAgent: {}, effortByKey: {}, presetsByCwd: {}, widgetsEnabledByCwd: {} };
      return { ...cachedPrefs, modelsByAgent: {}, effortByKey: {}, presetsByCwd: {}, widgetsEnabledByCwd: {} };
    }
    const rawModels = parsed.modelsByAgent && typeof parsed.modelsByAgent === 'object' && !Array.isArray(parsed.modelsByAgent)
      ? parsed.modelsByAgent
      : {};
    const modelsByAgent = {};
    for (const [k, v] of Object.entries(rawModels)) {
      const cleaned = normalizeNonEmpty(v);
      if (k && cleaned) modelsByAgent[k] = cleaned;
    }
    const rawEffort = parsed.effortByKey && typeof parsed.effortByKey === 'object' && !Array.isArray(parsed.effortByKey)
      ? parsed.effortByKey
      : {};
    const effortByKey = {};
    for (const [k, v] of Object.entries(rawEffort)) {
      const cleaned = normalizeNonEmpty(v);
      if (k && cleaned) effortByKey[k] = cleaned;
    }
    const normalized = {
      agent: normalizeNonEmpty(parsed.agent) || defaults.agent,
      mode: normalizeNonEmpty(parsed.mode) || defaults.mode,
      modelsByAgent,
      effortByKey,
      presetsByCwd: normalizePresetsByCwd(parsed.presetsByCwd),
      widgetsEnabledByCwd: normalizeWidgetsByCwd(parsed.widgetsEnabledByCwd),
      cwd: normalizeNonEmpty(parsed.cwd),
      pinnedCwd: normalizeNonEmpty(parsed.pinnedCwd),
    };
    cachedSig = sig;
    cachedPrefs = normalized;
    return {
      ...normalized,
      modelsByAgent: { ...normalized.modelsByAgent },
      effortByKey: { ...normalized.effortByKey },
      presetsByCwd: normalizePresetsByCwd(normalized.presetsByCwd),
      widgetsEnabledByCwd: normalizeWidgetsByCwd(normalized.widgetsEnabledByCwd),
    };
  }

  function save(patch = {}) {
    const current = load();
    const nextModels = { ...current.modelsByAgent };
    if (patch.modelsByAgent && typeof patch.modelsByAgent === 'object') {
      for (const [k, v] of Object.entries(patch.modelsByAgent)) {
        if (!k) continue;
        const cleaned = normalizeNonEmpty(v);
        if (cleaned) nextModels[k] = cleaned;
        else delete nextModels[k];
      }
    }
    const nextEffort = { ...current.effortByKey };
    if (patch.effortByKey && typeof patch.effortByKey === 'object') {
      for (const [k, v] of Object.entries(patch.effortByKey)) {
        if (!k) continue;
        const cleaned = normalizeNonEmpty(v);
        if (cleaned) nextEffort[k] = cleaned;
        else delete nextEffort[k];
      }
    }
    const next = {
      agent: patch.agent !== undefined ? (normalizeNonEmpty(patch.agent) || current.agent) : current.agent,
      mode: patch.mode !== undefined ? (normalizeNonEmpty(patch.mode) || current.mode) : current.mode,
      modelsByAgent: nextModels,
      effortByKey: nextEffort,
      presetsByCwd:
        patch.presetsByCwd !== undefined ? normalizePresetsByCwd(patch.presetsByCwd) : current.presetsByCwd || {},
      widgetsEnabledByCwd:
        patch.widgetsEnabledByCwd !== undefined
          ? normalizeWidgetsByCwd(patch.widgetsEnabledByCwd)
          : normalizeWidgetsByCwd(current.widgetsEnabledByCwd),
      cwd: patch.cwd !== undefined ? normalizeNonEmpty(patch.cwd) : current.cwd,
      pinnedCwd: patch.pinnedCwd !== undefined ? normalizeNonEmpty(patch.pinnedCwd) : current.pinnedCwd,
    };
    writeJsonAtomic(filePath, next);
    cachedPrefs = {
      ...next,
      modelsByAgent: { ...next.modelsByAgent },
      effortByKey: { ...next.effortByKey },
      presetsByCwd: normalizePresetsByCwd(next.presetsByCwd),
      widgetsEnabledByCwd: normalizeWidgetsByCwd(next.widgetsEnabledByCwd),
    };
    cachedSig = statSignature(filePath);
    return next;
  }

  return { load, save, dataDir };
}

export function createWorkspaceStore(
  dataDir,
  prefsStore,
  fallbackCwd = os.homedir(),
  { fileCacheTtlMs = 5_000, onFileScan } = {},
) {
  const hookFilePath = path.join(dataDir, 'active-workspace.json');
  let cachedMtimeMs = -1;
  let cachedHook = null;
  // #123: in-memory temporary directory switch (e.g. clicking a Recent workspace)
  // that never persists to prefs.pinnedCwd and yields on the next conversation/project change.
  let temporaryCwd = null;
  // #126: per-conversation state for side panes bound to an Antigravity
  // conversation (`_meta["antigravity.google/conversation_id"]`). In memory only:
  //   convoOverrides: conversationId -> { cwd, pinned } (folder picked in that pane)
  //   convoFallbacks: conversationId -> { cwd, workspacePaths } frozen copy of the
  //     global workspace for a conversation the hook has not recorded yet, so a
  //     turn in another conversation never moves this pane.
  const convoOverrides = new Map();
  const convoFallbacks = new Map();
  const MAX_CONVO_STATE = 200;
  const fileListCache = new Map();
  const inflightFileScans = new Map();

  function getHookWorkspace() {
    try {
      if (!existsSync(hookFilePath)) {
        cachedMtimeMs = -1;
        cachedHook = null;
        return null;
      }
      const stat = statSync(hookFilePath);
      if (stat.mtimeMs === cachedMtimeMs && cachedHook !== null) {
        return cachedHook;
      }
      const parsed = JSON.parse(readFileSync(hookFilePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        cachedMtimeMs = stat.mtimeMs;
        cachedHook = null;
        return null;
      }
      const durablePaths = (list) => (Array.isArray(list)
        ? list.map(normalizeNonEmpty).filter((p) => p && !isEphemeralWorktreePath(p))
        : []);
      const reportedCwd = normalizeNonEmpty(parsed.cwd);
      // A record written by a subagent describes its throwaway worktree: keep only the durable history.
      const stale = isEphemeralWorktreePath(reportedCwd);
      const workspacePaths = stale ? [] : durablePaths(parsed.workspacePaths);
      const cwd = stale ? null : reportedCwd || workspacePaths[0] || null;
      const recentWorkspaces = durablePaths(parsed.recentWorkspaces);
      const conversations = {};
      if (parsed.conversations && typeof parsed.conversations === 'object' && !Array.isArray(parsed.conversations)) {
        for (const [id, entry] of Object.entries(parsed.conversations)) {
          const key = normalizeNonEmpty(id);
          const entryCwd = normalizeNonEmpty(entry?.cwd);
          if (!key || !entryCwd || isEphemeralWorktreePath(entryCwd)) continue;
          const paths = durablePaths(entry.workspacePaths);
          conversations[key] = {
            cwd: entryCwd,
            workspacePaths: paths.length > 0 ? paths : [entryCwd],
            updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : null,
          };
        }
      }
      cachedMtimeMs = stat.mtimeMs;
      cachedHook = cwd || recentWorkspaces.length > 0 || Object.keys(conversations).length > 0
        ? {
            cwd,
            canonicalCwd: cwd ? canonicalPath(cwd) : null,
            workspacePaths: workspacePaths.length > 0 || !cwd ? workspacePaths : [cwd],
            conversationId: cwd ? normalizeNonEmpty(parsed.conversationId) : null,
            updatedAt: cwd && typeof parsed.updatedAt === 'number' ? parsed.updatedAt : null,
            recentWorkspaces,
            conversations,
          }
        : null;
      return cachedHook;
    } catch {
      cachedMtimeMs = -1;
      cachedHook = null;
      return null;
    }
  }

  function listRecentWorkspaces(prefs = prefsStore.load(), hook = getHookWorkspace(), { includeGlobalOverrides = true } = {}) {
    const out = [];
    const seen = new Set();
    const add = (p, { manual = false } = {}) => {
      const cleaned = normalizeNonEmpty(p);
      if (cleaned && !seen.has(cleaned) && (manual || !isEphemeralWorktreePath(cleaned))) {
        seen.add(cleaned);
        out.push(cleaned);
      }
    };
    if (includeGlobalOverrides) {
      add(prefs.pinnedCwd, { manual: true });
      add(temporaryCwd, { manual: true });
    }
    add(hook?.cwd);
    for (const p of hook?.recentWorkspaces || []) add(p);
    add(prefs.cwd);
    return out.slice(0, 10);
  }

  function boundedSet(map, key, value) {
    map.delete(key);
    map.set(key, value);
    while (map.size > MAX_CONVO_STATE) map.delete(map.keys().next().value);
  }

  // #126: the hook's record for one conversation. A pre-#126 file has no
  // `conversations` map, but its top-level record still describes the
  // conversation named in `conversationId`.
  function conversationEntry(hook, conversationId) {
    const entry = hook?.conversations?.[conversationId];
    if (entry) return entry;
    if (hook?.cwd && hook.conversationId === conversationId) {
      return { cwd: hook.cwd, workspacePaths: hook.workspacePaths, updatedAt: hook.updatedAt };
    }
    return null;
  }

  function getConversationState(conversationId) {
    const prefs = prefsStore.load();
    const hook = getHookWorkspace();
    const entry = conversationEntry(hook, conversationId);
    let base = entry;
    if (entry) {
      convoFallbacks.delete(conversationId);
    } else {
      // Unknown conversation: fall back to the global workspace as it was when
      // this pane first asked, and never write it into the durable map.
      base = convoFallbacks.get(conversationId) || null;
      if (!base && hook?.cwd) {
        base = { cwd: hook.cwd, workspacePaths: hook.workspacePaths, updatedAt: hook.updatedAt };
        boundedSet(convoFallbacks, conversationId, base);
      }
    }
    const override = convoOverrides.get(conversationId) || null;
    const hookCwd = base?.cwd || null;
    const cwd = override?.cwd || hookCwd || prefs.cwd || normalizeNonEmpty(fallbackCwd) || os.homedir();
    const workspacePaths = override ? [override.cwd] : base?.workspacePaths?.length ? base.workspacePaths : [cwd];
    const recent = [];
    for (const p of [override?.cwd, hookCwd, ...listRecentWorkspaces(prefs, hook, { includeGlobalOverrides: false })]) {
      if (p && !recent.includes(p)) recent.push(p);
    }
    return {
      cwd,
      canonicalCwd: cwd ? canonicalPath(cwd) : null,
      workspacePaths,
      conversationId: override ? null : conversationId,
      pinned: Boolean(override?.pinned),
      autoSynced: !override && Boolean(hookCwd),
      hookCwd,
      recentWorkspaces: recent.slice(0, 10),
      updatedAt: base?.updatedAt ?? null,
      ownerConversationId: conversationId,
      conversationKnown: Boolean(entry),
    };
  }

  function getActiveState({ conversationId } = {}) {
    const convo = normalizeNonEmpty(conversationId);
    if (convo) return getConversationState(convo);
    const prefs = prefsStore.load();
    const hook = getHookWorkspace();
    const pinned = Boolean(prefs.pinnedCwd);
    const temporary = !pinned && Boolean(temporaryCwd);
    const hookCwd = hook?.cwd || null;
    const cwd = prefs.pinnedCwd || temporaryCwd || hookCwd || prefs.cwd || normalizeNonEmpty(fallbackCwd) || os.homedir();
    const workspacePaths = pinned
      ? [prefs.pinnedCwd]
      : temporary
        ? [temporaryCwd]
        : hook?.workspacePaths?.length
          ? hook.workspacePaths
          : [cwd];
    return {
      cwd,
      canonicalCwd: cwd ? canonicalPath(cwd) : null,
      workspacePaths,
      conversationId: pinned || temporary ? null : (hook?.conversationId || null),
      pinned,
      autoSynced: !pinned && !temporary && Boolean(hookCwd),
      hookCwd,
      recentWorkspaces: listRecentWorkspaces(prefs, hook),
      updatedAt: hook?.updatedAt ?? null,
    };
  }

  // #126: every override accepts `{ conversationId }`; with one, only that
  // conversation's pane changes and the global pin/prefs are left alone.
  function setManualPin(cwd, { conversationId } = {}) {
    const convo = normalizeNonEmpty(conversationId);
    const cleaned = normalizeNonEmpty(cwd);
    if (convo) {
      if (cleaned) boundedSet(convoOverrides, convo, { cwd: path.resolve(cleaned), pinned: true });
      return getActiveState({ conversationId: convo });
    }
    if (!cleaned) return getActiveState();
    temporaryCwd = null;
    prefsStore.save({ pinnedCwd: path.resolve(cleaned) });
    return getActiveState();
  }

  function clearManualPin({ conversationId } = {}) {
    const convo = normalizeNonEmpty(conversationId);
    if (convo) {
      convoOverrides.delete(convo);
      return getActiveState({ conversationId: convo });
    }
    temporaryCwd = null;
    prefsStore.save({ pinnedCwd: null });
    return getActiveState();
  }

  function setTemporaryWorkspace(cwd, { conversationId } = {}) {
    const convo = normalizeNonEmpty(conversationId);
    const cleaned = normalizeNonEmpty(cwd);
    if (convo) {
      if (cleaned) {
        const resolved = path.resolve(cleaned);
        convoOverrides.delete(convo);
        const { hookCwd } = getActiveState({ conversationId: convo });
        if (!hookCwd || path.resolve(hookCwd) !== resolved) {
          boundedSet(convoOverrides, convo, { cwd: resolved, pinned: false });
        }
      }
      return getActiveState({ conversationId: convo });
    }
    if (!cleaned) return getActiveState();
    const resolved = path.resolve(cleaned);
    if (prefsStore.load().pinnedCwd) {
      prefsStore.save({ pinnedCwd: null });
    }
    const hook = getHookWorkspace();
    temporaryCwd = hook?.cwd && path.resolve(hook.cwd) === resolved ? null : resolved;
    return getActiveState();
  }

  function clearTemporaryWorkspace({ conversationId } = {}) {
    const convo = normalizeNonEmpty(conversationId);
    if (convo) {
      if (convoOverrides.get(convo)?.pinned === false) convoOverrides.delete(convo);
      return getActiveState({ conversationId: convo });
    }
    temporaryCwd = null;
    return getActiveState();
  }

  async function scanWorkspaceFiles(root) {
    if (typeof onFileScan === 'function') onFileScan(root);
    let gitignoreText = '';
    try {
      gitignoreText = await readFile(path.join(root, '.gitignore'), 'utf8');
    } catch {
      gitignoreText = '';
    }
    const isIgnored = createGitignoreMatcher(gitignoreText);
    const files = [];
    const stack = [''];
    let scanned = 0;
    const maxScan = 2000;

    while (stack.length > 0 && scanned < maxScan) {
      const relDir = stack.pop();
      const absDir = relDir ? path.join(root, relDir) : root;
      let entries;
      try {
        entries = await readdir(absDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (scanned >= maxScan) break;
        scanned += 1;
        const name = entry.name;
        const relPath = relDir ? `${relDir}/${name}` : name;
        if (entry.isDirectory()) {
          if (IGNORED_DIRS.has(name) || isIgnored(relPath, name, true)) continue;
          // #79: directories are selectable in the @ picker; trailing slash marks their kind.
          const dirPath = `${relPath}/`;
          files.push({ relPath: dirPath, lowerRel: dirPath.toLowerCase(), lowerBase: name.toLowerCase(), dir: true });
          stack.push(relPath);
        } else if (entry.isFile() || entry.isSymbolicLink()) {
          if (isIgnored(relPath, name, false)) continue;
          files.push({
            relPath,
            lowerRel: relPath.toLowerCase(),
            lowerBase: name.toLowerCase(),
          });
        }
      }
    }
    return files;
  }

  async function getCachedWorkspaceFiles(root) {
    const resolved = path.resolve(root);
    const now = Date.now();
    const cached = fileListCache.get(resolved);
    if (cached && now - cached.ts < fileCacheTtlMs) {
      return cached.files;
    }
    let inflight = inflightFileScans.get(resolved);
    if (!inflight) {
      inflight = scanWorkspaceFiles(resolved)
        .then((files) => {
          fileListCache.set(resolved, { files, ts: Date.now() });
          return files;
        })
        .finally(() => {
          inflightFileScans.delete(resolved);
        });
      inflightFileScans.set(resolved, inflight);
    }
    return inflight;
  }

  async function searchFiles(cwd, query = '', limit = 30) {
    const root = normalizeNonEmpty(cwd);
    if (!root || !existsSync(root)) return [];
    const maxResults = Math.max(1, Math.min(100, Number(limit) || 30));
    const q = String(query || '').trim().toLowerCase();
    const files = await getCachedWorkspaceFiles(root);
    const matches = [];

    for (const file of files) {
      if (!q) {
        matches.push({ relPath: file.relPath, dir: Boolean(file.dir), score: 3 });
      } else if (file.lowerBase === q) {
        matches.push({ relPath: file.relPath, dir: Boolean(file.dir), score: 0 });
      } else if (file.lowerBase.startsWith(q)) {
        matches.push({ relPath: file.relPath, dir: Boolean(file.dir), score: 1 });
      } else if (file.lowerBase.includes(q)) {
        matches.push({ relPath: file.relPath, dir: Boolean(file.dir), score: 2 });
      } else if (file.lowerRel.includes(q)) {
        matches.push({ relPath: file.relPath, dir: Boolean(file.dir), score: 3 });
      } else if (isSubsequence(q, file.lowerBase) || isSubsequence(q, file.lowerRel)) {
        // #79: loose subsequence candidates are re-ranked by the UI's fuzzy scorer.
        matches.push({ relPath: file.relPath, dir: Boolean(file.dir), score: 4 });
      }
    }

    matches.sort(
      (a, b) =>
        a.score - b.score ||
        Number(Boolean(a.dir)) - Number(Boolean(b.dir)) ||
        a.relPath.length - b.relPath.length ||
        a.relPath.localeCompare(b.relPath),
    );
    return matches.slice(0, maxResults).map((m) => m.relPath);
  }

  return {
    getActiveState,
    getHookWorkspace,
    setManualPin,
    clearManualPin,
    setTemporaryWorkspace,
    clearTemporaryWorkspace,
    listRecentWorkspaces,
    searchFiles,
  };
}

// #179: `origin` is set once at creation; legacy records derive it from lastSource.
function normalizeOrigin(value) {
  return value === 'gemini' || value === 'user' ? value : null;
}

function normalizeLastTurn(value) {
  if (!value || typeof value !== 'object') return null;
  if (!['done', 'failed', 'cancelled'].includes(value.status)) return null;
  const num = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);
  return {
    status: value.status,
    startedAt: num(value.startedAt),
    endedAt: num(value.endedAt),
    filesEdited: Math.max(0, Math.floor(num(value.filesEdited))),
  };
}

function normalizeSessionRecord(record) {
  const origin = normalizeOrigin(record.origin) || (record.lastSource === 'gemini' ? 'gemini' : 'user');
  // A hard exit skips hub.close(). Never claim a live sibling's turn failed.
  const pending = record.pendingTurn;
  if (Number.isInteger(pending?.pid) && pending.pid > 0 && Number.isFinite(pending.startedAt)) {
    try {
      process.kill(pending.pid, 0);
    } catch (err) {
      if (err.code === 'ESRCH') {
        const lastTurn = { status: 'failed', startedAt: pending.startedAt, endedAt: record.updatedAt, filesEdited: 0 };
        return { ...record, origin, pendingTurn: undefined, lastTurn };
      }
    }
  }
  const lastTurn = normalizeLastTurn(record.lastTurn);
  if (record.origin === origin && record.lastTurn === lastTurn) return record;
  return { ...record, origin, lastTurn };
}

export function createSessionStore(dataDir, { flushDelayMs = 250, onDiskRead } = {}) {
  const indexPath = path.join(dataDir, 'sessions.json');
  const transcriptsDir = path.join(dataDir, 'transcripts');
  const transcriptCache = new Map();
  const transcriptIndexCache = new Map();
  const pendingFlushTimers = new Map();
  // #185: ids deleted in this process lifetime; late appends/flushes for them
  // (a turn finishing after delete) must not recreate orphan transcript files.
  // Explicit creation and ingestion may reuse an id.
  const deletedSessionIds = new Set();
  let deletedHeadlessIds = new Set();
  let cachedIndexSig = undefined;
  let cachedIndex = null;

  function loadIndex() {
    const sig = statSignature(indexPath);
    if (sig === cachedIndexSig && cachedIndex !== null) {
      return cachedIndex;
    }
    if (sig === null) {
      cachedIndexSig = null;
      deletedHeadlessIds = new Set();
      cachedIndex = [];
      return cachedIndex;
    }
    const parsed = readJsonSafe(indexPath, null, onDiskRead);
    cachedIndexSig = sig;
    deletedHeadlessIds = new Set(Array.isArray(parsed?.deletedHeadlessIds) ? parsed.deletedHeadlessIds : []);
    cachedIndex = parsed && Array.isArray(parsed.sessions)
      ? parsed.sessions
          .filter((s) => s && typeof s === 'object' && typeof s.sessionId === 'string')
          .map(normalizeSessionRecord)
      : [];
    return cachedIndex;
  }

  function saveIndex(sessions) {
    cachedIndex = sessions;
    writeJsonAtomic(indexPath, {
      sessions,
      ...(deletedHeadlessIds.size ? { deletedHeadlessIds: [...deletedHeadlessIds] } : {}),
    });
    cachedIndexSig = statSignature(indexPath);
  }

  function isDeletedGhost(sessionId) {
    return deletedSessionIds.has(sessionId) && !loadIndex().some((s) => s.sessionId === sessionId);
  }

  function transcriptPath(sessionId) {
    const safeId = String(sessionId).replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.join(transcriptsDir, `${safeId}.json`);
  }

  function clearFlushTimer(sessionId) {
    const timer = pendingFlushTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      pendingFlushTimers.delete(sessionId);
    }
  }

  function flushTranscript(sessionId) {
    clearFlushTimer(sessionId);
    if (isDeletedGhost(sessionId)) return;
    if (!transcriptCache.has(sessionId)) return;
    writeJsonAtomic(transcriptPath(sessionId), {
      sessionId,
      updatedAt: Date.now(),
      items: transcriptCache.get(sessionId),
    }, { compact: true }); // #201: transcripts are large and rewritten often; skip indentation.
  }

  function flushAll() {
    for (const sessionId of Array.from(pendingFlushTimers.keys())) {
      flushTranscript(sessionId);
    }
  }

  function scheduleFlush(sessionId) {
    if (pendingFlushTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      pendingFlushTimers.delete(sessionId);
      flushTranscript(sessionId);
    }, flushDelayMs);
    timer.unref?.();
    pendingFlushTimers.set(sessionId, timer);
  }

  function list(cwd = null) {
    const all = loadIndex();
    const target = normalizeNonEmpty(cwd) ? path.resolve(cwd) : null;
    const filtered = target
      ? all.filter(
          (s) =>
            path.resolve(s.cwd || '') === target ||
            Boolean(s.worktreeRepoRoot && isSamePath(s.worktreeRepoRoot, target)),
        )
      : all.slice();
    return filtered.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function get(sessionId) {
    const id = normalizeNonEmpty(sessionId);
    if (!id) return null;
    return loadIndex().find((s) => s.sessionId === id) || null;
  }

  function create(input = {}) {
    const now = Date.now();
    const session = {
      sessionId: normalizeNonEmpty(input.sessionId) || `sess_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      acpSessionId: normalizeNonEmpty(input.acpSessionId),
      agentId: normalizeNonEmpty(input.agentId) || 'claude',
      cwd: normalizeNonEmpty(input.cwd) ? path.resolve(input.cwd) : os.homedir(),
      conversationId: normalizeNonEmpty(input.conversationId),
      title: normalizeNonEmpty(input.title) || 'New session',
      modelId: normalizeNonEmpty(input.modelId),
      modeId: normalizeNonEmpty(input.modeId) || 'ask',
      effortConfigId: normalizeNonEmpty(input.effortConfigId),
      effortValue: normalizeNonEmpty(input.effortValue),
      ...(sanitizeReviewSource(input.reviewSource) ? { reviewSource: sanitizeReviewSource(input.reviewSource) } : {}),
      ...(input.isolateProcess ? { isolateProcess: true } : {}),
      // #158: shell created without an ACP bind; binds lazily on first prompt.
      ...(input.bindDeferred ? { bindDeferred: true } : {}),
      ...(normalizeNonEmpty(input.worktreePath) ? { worktreePath: path.resolve(input.worktreePath) } : {}),
      ...(normalizeNonEmpty(input.worktreeBranch) ? { worktreeBranch: normalizeNonEmpty(input.worktreeBranch) } : {}),
      ...(normalizeNonEmpty(input.worktreeRepoRoot) ? { worktreeRepoRoot: path.resolve(input.worktreeRepoRoot) } : {}),
      ...(normalizeNonEmpty(input.batchId) ? { batchId: normalizeNonEmpty(input.batchId) } : {}),
      createdAt: now,
      updatedAt: now,
      ...(normalizeNonEmpty(input.source) ? { source: normalizeNonEmpty(input.source) } : {}),
      lastSource: normalizeNonEmpty(input.lastSource) || 'user',
      origin: normalizeOrigin(input.origin) || (normalizeNonEmpty(input.lastSource) === 'gemini' ? 'gemini' : 'user'),
      lastTurn: normalizeLastTurn(input.lastTurn),
    };
    const all = loadIndex().filter((s) => s.sessionId !== session.sessionId);
    all.unshift(session);
    deletedHeadlessIds.delete(session.sessionId);
    saveIndex(all);
    deletedSessionIds.delete(session.sessionId);
    saveTranscript(session.sessionId, []);
    return session;
  }

  function update(sessionId, patch = {}) {
    const all = loadIndex();
    const idx = all.findIndex((s) => s.sessionId === sessionId);
    if (idx === -1) return null;
    const current = all[idx];
    const next = {
      ...current,
      acpSessionId: patch.acpSessionId !== undefined ? normalizeNonEmpty(patch.acpSessionId) : current.acpSessionId,
      agentId: patch.agentId !== undefined ? (normalizeNonEmpty(patch.agentId) || current.agentId) : current.agentId,
      cwd: patch.cwd !== undefined && normalizeNonEmpty(patch.cwd) ? path.resolve(patch.cwd) : current.cwd,
      conversationId: patch.conversationId !== undefined ? normalizeNonEmpty(patch.conversationId) : (current.conversationId ?? null),
      title: patch.title !== undefined ? (normalizeNonEmpty(patch.title) || current.title) : current.title,
      modelId: patch.modelId !== undefined ? normalizeNonEmpty(patch.modelId) : current.modelId,
      modeId: patch.modeId !== undefined ? (normalizeNonEmpty(patch.modeId) || current.modeId) : current.modeId,
      effortConfigId: patch.effortConfigId !== undefined ? normalizeNonEmpty(patch.effortConfigId) : (current.effortConfigId ?? null),
      effortValue: patch.effortValue !== undefined ? normalizeNonEmpty(patch.effortValue) : (current.effortValue ?? null),
      isolateProcess:
        patch.isolateProcess !== undefined
          ? (patch.isolateProcess ? true : undefined)
          : current.isolateProcess ? true : undefined,
      ...(patch.reviewSource !== undefined
        ? (sanitizeReviewSource(patch.reviewSource)
            ? { reviewSource: sanitizeReviewSource(patch.reviewSource) }
            : { reviewSource: undefined })
        : (current.reviewSource ? { reviewSource: current.reviewSource } : {})),
      // #76/#87: usage (including optional subscription rateLimits) lives on the record so
      // bootstrap/tab switches restore it; unrelated updates must carry it forward.
      usage:
        patch.usage !== undefined
          ? patch.usage && typeof patch.usage === 'object'
            ? (() => {
                const rl = sanitizeRateLimits(patch.usage.rateLimits);
                return {
                  used: patch.usage.used ?? null,
                  size: patch.usage.size ?? null,
                  costAmount: patch.usage.costAmount ?? null,
                  costCurrency: patch.usage.costCurrency ?? null,
                  ...(rl ? { rateLimits: rl } : {}),
                };
              })()
            : null
          : current.usage,
      ...(patch.source !== undefined
        ? (normalizeNonEmpty(patch.source) ? { source: normalizeNonEmpty(patch.source) } : {})
        : (current.source ? { source: current.source } : {})),
      ...(patch.worktreePath !== undefined
        ? (normalizeNonEmpty(patch.worktreePath) ? { worktreePath: path.resolve(patch.worktreePath) } : {})
        : {}),
      ...(patch.worktreeBranch !== undefined
        ? (normalizeNonEmpty(patch.worktreeBranch) ? { worktreeBranch: normalizeNonEmpty(patch.worktreeBranch) } : {})
        : {}),
      ...(patch.worktreeRepoRoot !== undefined
        ? (normalizeNonEmpty(patch.worktreeRepoRoot) ? { worktreeRepoRoot: path.resolve(patch.worktreeRepoRoot) } : {})
        : {}),
      ...(patch.batchId !== undefined
        ? (normalizeNonEmpty(patch.batchId) ? { batchId: normalizeNonEmpty(patch.batchId) } : {})
        : {}),
      // #158: cleared (explicit undefined, like reviewSource) when the deferred bind happens.
      ...(patch.bindDeferred !== undefined
        ? (patch.bindDeferred ? { bindDeferred: true } : { bindDeferred: undefined })
        : (current.bindDeferred ? { bindDeferred: true } : {})),
      lastSource: patch.lastSource !== undefined ? (normalizeNonEmpty(patch.lastSource) || current.lastSource) : current.lastSource,
      // #179: origin is stable; only an explicit patch changes it.
      origin: normalizeOrigin(patch.origin) || normalizeOrigin(current.origin) || (current.lastSource === 'gemini' ? 'gemini' : 'user'),
      pendingTurn: patch.lastTurn !== undefined ? undefined : patch.pendingTurn ?? current.pendingTurn,
      lastTurn: patch.lastTurn !== undefined ? normalizeLastTurn(patch.lastTurn) : normalizeLastTurn(current.lastTurn),
      updatedAt: Date.now(),
    };
    all[idx] = next;
    saveIndex(all);
    return next;
  }

  function del(sessionId) {
    clearFlushTimer(sessionId);
    transcriptCache.delete(sessionId);
    transcriptIndexCache.delete(sessionId);
    const all = loadIndex();
    const next = all.filter((s) => s.sessionId !== sessionId);
    // A headless continuation can arrive after any session has been deleted.
    deletedHeadlessIds.add(sessionId);
    saveIndex(next);
    removeHeadlessDropsForSession(dataDir, sessionId);
    deletedSessionIds.add(sessionId);
    try {
      rmSync(transcriptPath(sessionId), { force: true });
    } catch {
      // Ignore missing transcript file
    }
    return { ok: next.length !== all.length };
  }

  function ensureTranscriptLoaded(sessionId) {
    let items = transcriptCache.get(sessionId);
    if (!items) {
      const parsed = readJsonSafe(transcriptPath(sessionId), null);
      items = parsed && Array.isArray(parsed.items) ? parsed.items : [];
      transcriptCache.set(sessionId, items);
    }
    let idMap = transcriptIndexCache.get(sessionId);
    if (!idMap) {
      idMap = new Map();
      for (let i = 0; i < items.length; i += 1) {
        if (items[i]?.id) idMap.set(items[i].id, i);
      }
      transcriptIndexCache.set(sessionId, idMap);
    }
    return { items, idMap };
  }

  function readTranscript(sessionId) {
    return ensureTranscriptLoaded(sessionId).items.slice();
  }

  function saveTranscript(sessionId, items) {
    const copy = Array.isArray(items) ? items.slice() : [];
    transcriptCache.set(sessionId, copy);
    const idMap = new Map();
    for (let i = 0; i < copy.length; i += 1) {
      if (copy[i]?.id) idMap.set(copy[i].id, i);
    }
    transcriptIndexCache.set(sessionId, idMap);
    flushTranscript(sessionId);
  }

  function appendItem(sessionId, item, { flush = true, touchIndex = true } = {}) {
    // #185: a late turn-finally append for a deleted session must not resurrect
    // its transcript (cache-free early return; callers still broadcast the event).
    if (isDeletedGhost(sessionId)) return item;
    const { items, idMap } = ensureTranscriptLoaded(sessionId);
    let stored;
    const idx = item?.id ? idMap.get(item.id) : undefined;
    if (idx !== undefined && idx >= 0 && idx < items.length) {
      stored = { ...items[idx], ...item };
      items[idx] = stored;
    } else {
      stored = item;
      const nextIdx = items.length;
      items.push(stored);
      if (item?.id) idMap.set(item.id, nextIdx);
    }
    if (flush) {
      flushTranscript(sessionId);
    } else {
      scheduleFlush(sessionId);
    }
    if (touchIndex) {
      update(sessionId, {});
    }
    return stored;
  }

  // #101: single-writer ingestion of atomic headless-run drop files into
  // sessions.json + transcripts/. Called on hub startup and before read/open/
  // bootstrap operations; never called on hot poll ticks (#15).
  function ingestHeadlessRuns() {
    const pending = readPendingHeadlessDrops(dataDir);
    if (pending.length === 0) return 0;

    const all = loadIndex().slice();
    let ingested = 0;

    for (const { filePath, record } of pending) {
      const recSessionId = normalizeNonEmpty(record.sessionId);
      // A late follow-up for the same local id must not restore deleted history.
      if (!recSessionId || deletedHeadlessIds.has(recSessionId)) continue;
      const recAcpId = normalizeNonEmpty(record.acpSessionId);
      const recAgentId = normalizeNonEmpty(record.agentId) || 'claude';
      const recCwd = normalizeNonEmpty(record.cwd) ? path.resolve(record.cwd) : os.homedir();
      const recCreatedAt = Number(record.createdAt) || Date.now();
      const recUpdatedAt = Number(record.updatedAt) || recCreatedAt;

      let idx = all.findIndex((s) => s.sessionId === recSessionId);
      if (idx === -1 && recAcpId) {
        idx = all.findIndex((s) => s.acpSessionId === recAcpId && s.agentId === recAgentId);
      }

      let targetSessionId = recSessionId;
      if (idx !== -1) {
        const cur = all[idx];
        targetSessionId = cur.sessionId;
        all[idx] = {
          ...cur,
          acpSessionId: recAcpId || cur.acpSessionId || null,
          modelId: normalizeNonEmpty(record.modelId) || cur.modelId || null,
          modeId: normalizeNonEmpty(record.modeId) || cur.modeId || 'auto',
          // #128: keep the headless run's resolved effort instead of dropping it.
          effortConfigId: normalizeNonEmpty(record.effortConfigId) || cur.effortConfigId || null,
          effortValue: normalizeNonEmpty(record.effortValue) || cur.effortValue || null,
          title: cur.title && cur.title !== 'New session' ? cur.title : (normalizeNonEmpty(record.title) || cur.title || 'Headless run'),
          // A headless follow-up does not change where the session was created.
          lastSource: 'headless',
          updatedAt: Math.max(Number(cur.updatedAt) || 0, recUpdatedAt),
        };
      } else {
        all.unshift({
          sessionId: recSessionId,
          acpSessionId: recAcpId,
          agentId: recAgentId,
          cwd: recCwd,
          conversationId: null,
          title: normalizeNonEmpty(record.title) || 'Headless run',
          modelId: normalizeNonEmpty(record.modelId),
          modeId: normalizeNonEmpty(record.modeId) || 'auto',
          effortConfigId: normalizeNonEmpty(record.effortConfigId),
          effortValue: normalizeNonEmpty(record.effortValue),
          createdAt: recCreatedAt,
          updatedAt: recUpdatedAt,
          source: 'headless',
          lastSource: 'headless',
        });
      }

      deletedSessionIds.delete(targetSessionId);
      const items = Array.isArray(record.items) ? record.items.filter((it) => it && typeof it === 'object') : [];
      if (items.length > 0) {
        for (const item of items) {
          appendItem(targetSessionId, item, { flush: false, touchIndex: false });
        }
        flushTranscript(targetSessionId);
      } else if (idx === -1) {
        saveTranscript(targetSessionId, []);
      }

      ingested += 1;
    }

    if (ingested > 0) {
      saveIndex(all);
    }
    for (const { filePath } of pending) {
      try {
        rmSync(filePath, { force: true });
      } catch {
        // Ignore already-removed drop file
      }
    }
    return ingested;
  }

  return {
    list,
    get,
    create,
    update,
    delete: del,
    readTranscript,
    saveTranscript,
    appendItem,
    flushTranscript,
    flushAll,
    ingestHeadlessRuns,
  };
}

// #99: durable per-tab composer drafts and queued follow-up prompts.
// State is loaded from `drafts.json` exactly once at creation and served from
// memory afterwards, so polling never touches the disk (#15). Draft writes are
// debounced (typing must not hammer the disk) and flushed explicitly on tab
// switch / close; queue writes are immediate because they are rare and must
// survive a crash. Every queue restored from disk is flagged `paused`: a queued
// prompt whose originating turn vanished across a restart must never auto-fire.
export function createDraftStore(dataDir, { flushDelayMs = 400, onDiskRead } = {}) {
  const filePath = path.join(dataDir, 'drafts.json');
  const drafts = new Map(); // sessionId -> { text, files, staged, updatedAt }
  const queues = new Map(); // sessionId -> { items, paused }
  let timer = null;

  const parsed = readJsonSafe(filePath, null, onDiskRead);
  if (parsed && typeof parsed === 'object') {
    for (const [sessionId, d] of Object.entries(parsed.drafts || {})) {
      if (d && typeof d === 'object') drafts.set(sessionId, normalizeDraft(d));
    }
    for (const [sessionId, q] of Object.entries(parsed.queues || {})) {
      const items = Array.isArray(q?.items) ? q.items.filter((i) => i && typeof i.text === 'string') : [];
      if (items.length > 0) queues.set(sessionId, { items, paused: true, restored: true });
    }
  }

  function normalizeDraft(d) {
    return {
      text: typeof d.text === 'string' ? d.text : '',
      files: Array.isArray(d.files) ? d.files.filter((f) => typeof f === 'string') : [],
      staged: Boolean(d.staged),
      updatedAt: Number(d.updatedAt) || Date.now(),
    };
  }

  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    writeJsonAtomic(filePath, {
      drafts: Object.fromEntries(drafts),
      queues: Object.fromEntries(Array.from(queues, ([id, q]) => [id, { items: q.items, paused: q.paused }])),
    });
  }

  function scheduleFlush() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, flushDelayMs);
    timer.unref?.();
  }

  return {
    getDraft: (sessionId) => drafts.get(sessionId) || null,
    listDrafts: () => Object.fromEntries(drafts),
    /** Empty text + no files removes the draft. `staged` marks a Gemini drop-off not yet edited by the user. */
    setDraft(sessionId, { text = '', files = [], staged = false } = {}, { immediate = false } = {}) {
      const clean = normalizeDraft({ text, files, staged });
      const existing = drafts.get(sessionId);
      if (!clean.text && clean.files.length === 0) {
        if (!existing) return null;
        drafts.delete(sessionId);
      } else {
        if (existing && existing.text === clean.text && existing.staged === clean.staged
          && existing.files.length === clean.files.length && existing.files.every((f, i) => f === clean.files[i])) {
          return existing;
        }
        drafts.set(sessionId, clean);
      }
      if (immediate) flush();
      else scheduleFlush();
      return drafts.get(sessionId) || null;
    },
    deleteDraft(sessionId) {
      if (!drafts.delete(sessionId)) return;
      scheduleFlush();
    },
    getQueue: (sessionId) => queues.get(sessionId) || null,
    listQueues: () => Object.fromEntries(queues),
    setQueue(sessionId, items, paused = false) {
      if (!items || items.length === 0) {
        if (!queues.delete(sessionId)) return;
      } else {
        queues.set(sessionId, { items: items.slice(), paused: Boolean(paused) });
      }
      flush();
    },
    deleteSession(sessionId) {
      const had = drafts.delete(sessionId) | queues.delete(sessionId);
      if (had) flush();
    },
    flush: () => {
      if (timer) flush();
    },
  };
}

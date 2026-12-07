#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  isEphemeralWorktreePath,
  isHeadlessHookEnv,
  isLinkedGitWorktree,
  isSubagentPayload,
} from '../src/server/ephemeral-workspace.mjs';

const MAX_RECENT = 10;
// #126: per-conversation workspace map, bounded so long-lived installs stay small.
export const MAX_CONVERSATIONS = 200;

function normalizeString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function normalizePathList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const cleaned = normalizeString(item);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

function isIgnoredWorkspacePath(p) {
  return isEphemeralWorktreePath(p) || isLinkedGitWorktree(p);
}

// Keep only well-formed, durable entries from a previously written map.
function sanitizeConversations(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, entry] of Object.entries(raw)) {
    const key = normalizeString(id);
    const cwd = normalizeString(entry?.cwd);
    if (!key || !cwd || isEphemeralWorktreePath(cwd)) continue;
    const paths = normalizePathList(entry.workspacePaths).filter((p) => !isEphemeralWorktreePath(p));
    out[key] = {
      cwd,
      workspacePaths: paths.length > 0 ? paths : [cwd],
      updatedAt: Number(entry.updatedAt) || 0,
    };
  }
  return out;
}

// LRU by updatedAt: newest MAX_CONVERSATIONS entries survive (the one just
// written always does, even on an updatedAt tie).
function trimConversations(map, keepId) {
  const entries = Object.entries(map);
  if (entries.length <= MAX_CONVERSATIONS) return map;
  entries.sort((a, b) => (b[0] === keepId) - (a[0] === keepId) || b[1].updatedAt - a[1].updatedAt);
  return Object.fromEntries(entries.slice(0, MAX_CONVERSATIONS));
}

export function syncWorkspacePayload(payload, dataDir, { env = process.env } = {}) {
  const dir = normalizeString(dataDir);
  if (!dir || !payload || typeof payload !== 'object') return false;

  if (isSubagentPayload(payload) || isHeadlessHookEnv(env)) return false;

  const rawPaths = payload.workspacePaths ?? payload.workspace_paths ?? payload.workspace_roots;
  const reportedPaths = normalizePathList(rawPaths);
  const workspacePaths = reportedPaths.filter((p) => !isIgnoredWorkspacePath(p));
  if (reportedPaths.length > 0 && workspacePaths.length === 0) return false;
  const cwd = normalizeString(payload.cwd) || workspacePaths[0] || null;
  if (!cwd || isIgnoredWorkspacePath(cwd)) return false;

  let conversationId = normalizeString(payload.conversationId ?? payload.conversation_id);
  const filePath = path.join(dir, 'active-workspace.json');

  let existingRecent = [];
  let existingConversations = {};
  try {
    if (existsSync(filePath)) {
      const prev = JSON.parse(readFileSync(filePath, 'utf8'));
      if (Array.isArray(prev?.recentWorkspaces)) {
        existingRecent = normalizePathList(prev.recentWorkspaces);
      }
      if (!conversationId && prev?.cwd === cwd) {
        conversationId = normalizeString(prev.conversationId);
      }
      existingConversations = sanitizeConversations(prev?.conversations);
    }
  } catch {
    existingRecent = [];
    existingConversations = {};
  }

  const updatedAt = Date.now();
  const resolvedPaths = workspacePaths.length > 0 ? workspacePaths : [cwd];

  const recentWorkspaces = [cwd, ...existingRecent.filter((p) => p !== cwd && !isIgnoredWorkspacePath(p))]
    .slice(0, MAX_RECENT);
  const conversations = conversationId
    ? { ...existingConversations, [conversationId]: { cwd, workspacePaths: resolvedPaths, updatedAt } }
    : existingConversations;
  const record = {
    cwd,
    workspacePaths: resolvedPaths,
    conversationId,
    updatedAt,
    recentWorkspaces,
    conversations: trimConversations(conversations, conversationId),
  };

  mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf8');
  renameSync(tmp, filePath);
  return true;
}

function isEntrypoint(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(path.resolve(process.argv[1]));
  } catch {
    return metaUrl === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

const isMain = isEntrypoint(import.meta.url);
if (isMain) {
  try {
    const raw = readFileSync(0, 'utf8').trim();
    if (raw) {
      const payload = JSON.parse(raw);
      const dataDir = process.env.PLUGIN_DATA || process.env.ACP_AGY_DATA_DIR || '';
      syncWorkspacePayload(payload, dataDir);
    }
  } catch {
    // Never fail or block the Antigravity agent loop.
  }
  process.stdout.write('{}\n');
  process.exit(0);
}

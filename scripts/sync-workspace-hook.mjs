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
  try {
    if (existsSync(filePath)) {
      const prev = JSON.parse(readFileSync(filePath, 'utf8'));
      if (Array.isArray(prev?.recentWorkspaces)) {
        existingRecent = normalizePathList(prev.recentWorkspaces);
      }
      if (!conversationId && prev?.cwd === cwd) {
        conversationId = normalizeString(prev.conversationId);
      }
    }
  } catch {
    existingRecent = [];
  }

  const recentWorkspaces = [cwd, ...existingRecent.filter((p) => p !== cwd && !isIgnoredWorkspacePath(p))]
    .slice(0, MAX_RECENT);
  const record = {
    cwd,
    workspacePaths: workspacePaths.length > 0 ? workspacePaths : [cwd],
    conversationId,
    updatedAt: Date.now(),
    recentWorkspaces,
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

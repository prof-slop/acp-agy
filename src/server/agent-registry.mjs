import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const AUTO_PATTERNS = [
  'agent-full-access',
  'full-access',
  'full access',
  'bypasspermissions',
  'bypass',
  'full-auto',
  'full_auto',
  'fullaccess',
  'danger',
  'yolo',
  'dontask',
  'auto',
];
const PLAN_PATTERNS = ['plan', 'read-only', 'readonly', 'architect', 'ask-only'];
const ASK_PATTERNS = [
  'workspace-write',
  'workspace access',
  'default',
  'ask',
  'on-request',
  'accept_edits',
  'acceptedits',
  'code',
  'normal',
];

function isExecutable(filePath) {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return existsSync(filePath);
  }
}

function buildAugmentedPath(pluginRoot, baseEnv, extraSearchDirs = []) {
  const dirs = [
    path.join(pluginRoot, 'node_modules', '.bin'),
    ...extraSearchDirs,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(os.homedir(), '.local', 'bin'),
    ...(String(baseEnv.PATH || '').split(path.delimiter).filter(Boolean)),
  ];
  const out = [];
  const seen = new Set();
  for (const d of dirs) {
    if (d && !seen.has(d)) {
      seen.add(d);
      out.push(d);
    }
  }
  return out;
}

function resolveBinary(command, searchDirs) {
  if (!command || typeof command !== 'string') return null;
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (trimmed.includes(path.sep) || trimmed.startsWith('.')) {
    const abs = path.resolve(trimmed);
    return isExecutable(abs) ? abs : null;
  }
  for (const dir of searchDirs) {
    const candidate = path.join(dir, trimmed);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function loadCustomAgents(dataDir) {
  if (!dataDir) return [];
  const filePath = path.join(dataDir, 'agents.json');
  try {
    if (!existsSync(filePath)) return [];
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || !Array.isArray(parsed.agents)) return [];
    const out = [];
    for (const item of parsed.agents) {
      if (!item || typeof item !== 'object') continue;
      const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : null;
      const command = typeof item.command === 'string' && item.command.trim() ? item.command.trim() : null;
      if (!id || !command) continue;
      out.push({
        id,
        name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id,
        command,
        args: Array.isArray(item.args) ? item.args.map(String) : [],
        env: item.env && typeof item.env === 'object' && !Array.isArray(item.env) ? item.env : {},
        builtIn: false,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function classifyMode(modeId) {
  const lower = String(modeId || '').trim().toLowerCase();
  if (!lower) return 'ask';
  if (AUTO_PATTERNS.some((p) => lower === p || lower.includes(p))) return 'auto';
  if (PLAN_PATTERNS.some((p) => lower === p || lower.includes(p))) return 'plan';
  return 'ask';
}

export function resolveModeForAgent(requestedMode, availableModes = []) {
  const requested = String(requestedMode || 'ask').trim();
  const list = Array.isArray(availableModes) ? availableModes : [];

  const exact = list.find((m) => m && String(m.id || '').toLowerCase() === requested.toLowerCase());
  if (exact) {
    return { nativeModeId: exact.id, policy: classifyMode(exact.id) };
  }

  const canonical = classifyMode(requested);
  const patterns = canonical === 'auto' ? AUTO_PATTERNS : canonical === 'plan' ? PLAN_PATTERNS : ASK_PATTERNS;

  for (const pattern of patterns) {
    const match = list.find((m) => {
      const id = String(m?.id || '').toLowerCase();
      const name = String(m?.name || '').toLowerCase();
      return id === pattern || id.includes(pattern) || name.includes(pattern);
    });
    if (match) {
      return { nativeModeId: match.id, policy: canonical };
    }
  }

  return { nativeModeId: null, policy: canonical };
}

export function createAgentRegistry({ pluginRoot, dataDir, env = process.env, extraSearchDirs = [] } = {}) {
  const root = pluginRoot ? path.resolve(pluginRoot) : process.cwd();
  const searchDirs = buildAugmentedPath(root, env, extraSearchDirs);

  const builtIns = [
    {
      id: 'claude',
      name: 'Claude Code',
      command: 'claude-agent-acp',
      args: [],
      env: {},
      builtIn: true,
      hint: 'Requires local Claude Code login (`claude login`).',
    },
    {
      id: 'codex',
      name: 'Codex',
      command: 'codex-acp',
      args: [],
      env: {},
      builtIn: true,
      hint: 'Requires local Codex CLI login (`codex login`).',
    },
    {
      id: 'opencode',
      name: 'OpenCode',
      command: 'opencode',
      args: ['acp'],
      env: {},
      builtIn: true,
      hint: 'Install OpenCode CLI (`opencode`) to enable.',
    },
    {
      id: 'agy',
      name: 'Antigravity',
      command: 'agy',
      args: ['acp', '--stdio'],
      env: { ACP_AGY_NESTED: '1' },
      builtIn: true,
      hint: 'Install Antigravity CLI (`agy`) to enable.',
    },
  ];

  function hydrate(def) {
    const resolvedPath = resolveBinary(def.command, searchDirs);
    return {
      ...def,
      resolvedPath,
      status: resolvedPath ? 'available' : 'missing',
    };
  }

  function listAgents() {
    const custom = loadCustomAgents(dataDir);
    const byId = new Map();
    for (const def of builtIns) {
      byId.set(def.id, hydrate(def));
    }
    for (const def of custom) {
      byId.set(def.id, hydrate(def));
    }
    return Array.from(byId.values());
  }

  function getAgent(agentId) {
    const id = String(agentId || '').trim();
    return listAgents().find((a) => a.id === id) || null;
  }

  function getSpawnEnv(agentId) {
    const agent = getAgent(agentId);
    return {
      ...env,
      PATH: searchDirs.join(path.delimiter),
      ...(agent?.env || {}),
    };
  }

  return {
    listAgents,
    getAgent,
    getSpawnEnv,
    resolveModeForAgent,
    classifyMode,
  };
}

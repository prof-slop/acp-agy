// #151: named workspace presets for agent/model/effort/mode.
// Presets are scoped by absolute project cwd and never mutate global defaults.
import path from 'node:path';

export const MAX_PRESETS_PER_PROJECT = 12;
export const MAX_PRESET_PROJECTS = 32;
const MAX_NAME = 40;
const MAX_ID = 160;

function clean(value, max) {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

/** A valid preset needs a name and an agent; other selections are optional. */
export function sanitizePreset(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const name = clean(raw.name, MAX_NAME);
  const agentId = clean(raw.agentId, MAX_ID);
  if (!name || !agentId) return null;
  const updatedRaw = Number(raw.updatedAt);
  return {
    name,
    agentId,
    modelId: clean(raw.modelId, MAX_ID),
    modeId: clean(raw.modeId ?? raw.mode, MAX_ID) || 'ask',
    effortConfigId: clean(raw.effortConfigId, MAX_ID),
    effortValue: clean(raw.effortValue, MAX_ID),
    updatedAt: Number.isFinite(updatedRaw) && updatedRaw > 0 ? Math.floor(updatedRaw) : Date.now(),
  };
}

export function sanitizePresetList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    const preset = sanitizePreset(entry);
    if (!preset) continue;
    const key = preset.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(preset);
    if (out.length >= MAX_PRESETS_PER_PROJECT) break;
  }
  return out;
}

function newest(list) {
  return list.reduce((max, p) => Math.max(max, p.updatedAt || 0), 0);
}

/** Bounds the persisted map: sanitizes each list and caps the number of projects. */
export function normalizePresetsByCwd(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = [];
  for (const [key, value] of Object.entries(raw)) {
    const cwd = typeof key === 'string' ? key.trim().slice(0, 4096) : '';
    if (!cwd) continue;
    const list = sanitizePresetList(value);
    if (list.length === 0) continue;
    let resolved = cwd;
    try {
      resolved = path.resolve(cwd);
    } catch {
      // Keep the original key when it cannot be resolved on this platform.
    }
    entries.push([resolved, list]);
  }
  entries.sort((a, b) => newest(b[1]) - newest(a[1]));
  return Object.fromEntries(entries.slice(0, MAX_PRESET_PROJECTS));
}

export function presetsForCwd(map, cwd) {
  const normalized = normalizePresetsByCwd(map);
  if (typeof cwd !== 'string' || !cwd.trim()) return [];
  let target = cwd;
  try {
    target = path.resolve(cwd);
  } catch {
    // Compare the raw string below.
  }
  return (normalized[target] || []).map((p) => ({ ...p }));
}

export function savePresetForCwd(map, cwd, rawPreset) {
  const preset = sanitizePreset(rawPreset);
  if (!preset || typeof cwd !== 'string' || !cwd.trim()) return normalizePresetsByCwd(map);
  let target = cwd;
  try {
    target = path.resolve(cwd);
  } catch {
    // Keep the raw cwd.
  }
  const normalized = normalizePresetsByCwd(map);
  const list = (normalized[target] || []).filter((p) => p.name.toLowerCase() !== preset.name.toLowerCase());
  list.unshift(preset);
  return normalizePresetsByCwd({ ...normalized, [target]: list.slice(0, MAX_PRESETS_PER_PROJECT) });
}

export function removePresetForCwd(map, cwd, name) {
  if (typeof cwd !== 'string' || !cwd.trim() || typeof name !== 'string') return normalizePresetsByCwd(map);
  let target = cwd;
  try {
    target = path.resolve(cwd);
  } catch {
    // Keep the raw cwd.
  }
  const normalized = normalizePresetsByCwd(map);
  const list = (normalized[target] || []).filter((p) => p.name.toLowerCase() !== name.trim().toLowerCase());
  const next = { ...normalized };
  if (list.length === 0) delete next[target];
  else next[target] = list;
  return normalizePresetsByCwd(next);
}

// #128: legacy Codex sessions/prefs may persist a compound `<model>[<effort>]` model ID while
// the agent now advertises bare model IDs (effort lives in its own option). Map such values to
// the advertised bare model so the Model pill never falls back to an unrelated first model.
const MODEL_EFFORT_SPEC = /^(.+)\[([^[\]]+)\]$/;

export function splitModelEffortSpec(spec: string | null | undefined): { model: string | null; effort: string | null } {
  const raw = typeof spec === 'string' ? spec.trim() : '';
  if (!raw) return { model: null, effort: null };
  const m = MODEL_EFFORT_SPEC.exec(raw);
  if (!m) return { model: raw, effort: null };
  return { model: m[1].trim(), effort: m[2].trim() || null };
}

export function normalizeModelId(modelId: string | null | undefined, models: Array<{ id: string }> = []): string | null {
  if (!modelId) return null;
  if (models.length === 0 || models.some((m) => m.id === modelId)) return modelId;
  const split = splitModelEffortSpec(modelId);
  if (split.effort && split.model && models.some((m) => m.id === split.model)) return split.model;
  return modelId;
}

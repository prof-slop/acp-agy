import path from 'node:path';

// #179: short live label of what a running agent is doing ("Running npm test").
const MAX_STEP_LENGTH = 60;
const STEP_THROTTLE_MS = 500;
const VERBS = { execute: 'Running', edit: 'Editing', read: 'Reading', search: 'Searching', fetch: 'Fetching' };

function clip(text) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > MAX_STEP_LENGTH ? `${flat.slice(0, MAX_STEP_LENGTH - 1)}…` : flat;
}

function relativeToCwd(file, cwd) {
  if (!file || !cwd || !path.isAbsolute(file)) return file;
  const rel = path.relative(cwd, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
}

/** Label for a tool row ({ title, toolKind, files, rawInput }). */
export function describeToolStep(tool, cwd) {
  const title = String(tool?.title || '').trim();
  const verb = VERBS[tool?.toolKind];
  if (!verb) return clip(title || 'Working');
  let target = '';
  if (tool.toolKind === 'execute') {
    const cmd = tool.rawInput?.command;
    target = typeof cmd === 'string' && cmd.trim() ? cmd : title;
  } else if (tool.toolKind === 'edit' || tool.toolKind === 'read') {
    const file = Array.isArray(tool.files) && tool.files.length ? tool.files[tool.files.length - 1] : null;
    target = file ? relativeToCwd(file, cwd) : title;
  } else {
    target = tool.rawInput?.pattern || tool.rawInput?.query || title;
  }
  // Titles often already start with the verb ("Running npm test"); don't double it.
  target = String(target).trim().replace(new RegExp(`^${verb}\\s+`, 'i'), '');
  return clip(target ? `${verb} ${target}` : verb);
}

/**
 * Set `turn.step` and broadcast `turn/step`, at most once per throttle window.
 * The latest label is always delivered by a trailing timer, so the final state is not lost.
 */
export function createStepReporter({ eventBus, throttleMs = STEP_THROTTLE_MS }) {
  function emit(turn) {
    turn.stepTimer = null;
    turn.stepEmittedAt = Date.now();
    turn.stepPending = false;
    eventBus.push('turn/step', { sessionId: turn.sessionId, turnId: turn.turnId, step: turn.step ?? null });
  }
  function set(turn, label) {
    const step = label ? clip(label) : null;
    if (turn.step === step) return;
    turn.step = step;
    const wait = (turn.stepEmittedAt || 0) + throttleMs - Date.now();
    if (wait <= 0 && !turn.stepTimer) {
      emit(turn);
    } else if (!turn.stepTimer) {
      turn.stepPending = true;
      turn.stepTimer = setTimeout(() => emit(turn), Math.max(0, wait));
      turn.stepTimer.unref?.();
    }
  }
  function flush(turn) {
    if (turn.stepTimer) clearTimeout(turn.stepTimer);
    if (turn.stepPending) emit(turn);
    turn.stepTimer = null;
    turn.stepPending = false;
  }
  return { set, flush };
}

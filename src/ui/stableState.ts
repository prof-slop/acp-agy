// #199: reference-stability helpers. Every poll/SSE response carries freshly
// parsed arrays (backgroundRuns, pendingPermissions, ...) even when nothing in
// them changed; handing those straight to state or to memoized children makes
// the whole pane re-render on every streamed delta batch.

/** Nesting depth past which values are treated as different (keeps cyclic data safe). */
const MAX_DEPTH = 8;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function same(a: unknown, b: unknown, depth: number): boolean {
  if (Object.is(a, b)) return true;
  if (depth > MAX_DEPTH) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!same(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  if (a instanceof Set) {
    if (!(b instanceof Set) || a.size !== b.size) return false;
    for (const v of a) if (!b.has(v)) return false;
    return true;
  }
  if (isPlainObject(a)) {
    if (!isPlainObject(b)) return false;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(b, key) || !same(a[key], b[key], depth + 1)) return false;
    }
    return true;
  }
  // Functions, class instances, DOM nodes, ...: identity only.
  return false;
}

/** Structural equality for plain JSON-like data (arrays, plain objects, Sets of primitives). */
export function sameData(a: unknown, b: unknown): boolean {
  return same(a, b, 0);
}

/** Returns `prev` when `next` holds the same data, so React can bail out. */
export function keepIfEqual<T>(prev: T, next: T): T {
  return sameData(prev, next) ? prev : next;
}

/** True when both arrays hold the same element references in the same order. */
export function sameElements(a: readonly unknown[] | null | undefined, b: readonly unknown[] | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

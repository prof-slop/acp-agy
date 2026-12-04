/**
 * Pure keyboard-navigation logic for menus (#22).
 * Returns the index of the item that should receive focus after `key`,
 * skipping disabled items. Returns -1 when no item is focusable, and
 * `current` unchanged for keys that are not navigation keys.
 */
export function nextIndex(current: number, key: string, count: number, disabled: boolean[]): number {
  const enabled = (i: number) => !disabled[i];
  let any = false;
  for (let i = 0; i < count; i += 1) {
    if (enabled(i)) {
      any = true;
      break;
    }
  }
  if (!any) return -1;

  if (key === 'Home') {
    for (let i = 0; i < count; i += 1) if (enabled(i)) return i;
  }
  if (key === 'End') {
    for (let i = count - 1; i >= 0; i -= 1) if (enabled(i)) return i;
  }
  if (key === 'ArrowDown' || key === 'ArrowUp') {
    const step = key === 'ArrowDown' ? 1 : -1;
    let i = current;
    if (i < 0 || i >= count) i = step === 1 ? -1 : count;
    for (let n = 0; n < count; n += 1) {
      i = (i + step + count) % count;
      if (enabled(i)) return i;
    }
  }
  return current;
}

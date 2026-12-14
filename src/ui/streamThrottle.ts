import { useEffect, useRef, useState } from 'react';

/**
 * #200: how often a streaming reply re-renders its markdown. The server
 * coalesces deltas every ~40 ms, so without a throttle a long reply would be
 * re-parsed and its whole HTML replaced ~25 times a second.
 */
export const STREAM_RENDER_INTERVAL_MS = 100;

export interface ThrottleClock {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

const defaultClock: ThrottleClock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Leading + trailing throttle: the first request after a quiet period flushes
 * immediately; further requests inside `intervalMs` collapse into one trailing
 * flush at the end of the window.
 */
export function createTrailingThrottle(intervalMs: number, onFlush: () => void, clock: ThrottleClock = defaultClock) {
  let last = -Infinity;
  let timer: unknown = null;
  const flush = () => {
    timer = null;
    last = clock.now();
    onFlush();
  };
  return {
    request() {
      if (timer !== null) return;
      const wait = last + intervalMs - clock.now();
      if (wait <= 0) flush();
      else timer = clock.setTimer(flush, wait);
    },
    cancel() {
      if (timer === null) return;
      clock.clearTimer(timer);
      timer = null;
    },
  };
}

/**
 * Returns `value` throttled to one update per `intervalMs` while `active`;
 * returns `value` as-is (no delay) as soon as `active` is false.
 */
export function useThrottledWhile<T>(value: T, active: boolean, intervalMs = STREAM_RENDER_INTERVAL_MS): T {
  const [shown, setShown] = useState(value);
  const latestRef = useRef(value);
  latestRef.current = value;
  const throttleRef = useRef<ReturnType<typeof createTrailingThrottle> | null>(null);
  if (!throttleRef.current) {
    throttleRef.current = createTrailingThrottle(intervalMs, () => setShown(() => latestRef.current));
  }

  useEffect(() => () => throttleRef.current?.cancel(), []);

  useEffect(() => {
    if (!active) {
      throttleRef.current?.cancel();
      return;
    }
    if (!Object.is(shown, value)) throttleRef.current?.request();
  }, [value, active, shown]);

  return active ? shown : value;
}

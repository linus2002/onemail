import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * A function whose identity never changes but always runs the latest `fn` given (for handlers passed to memoized
 * children: they don't re-render just because the parent made a new closure). Only call it from event handlers and
 * effects, never while rendering.
 */
export function useStable<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  useLayoutEffect(() => { ref.current = fn; });
  return useCallback((...args: A) => ref.current(...args), []);
}

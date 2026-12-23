import { useRef, type RefObject } from 'react'

/**
 * The newest value of something an effect needs but must not run again for. A dialog's focus is set once,
 * on opening: when its `onClose` was a new function on each update of the page behind it, every update took
 * the focus out of the box being typed in (BUG-223).
 */
export function useNewest<T>(value: T): RefObject<T> {
  const newest = useRef(value)
  newest.current = value
  return newest
}

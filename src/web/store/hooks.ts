/**
 * React 19 hooks for Octo Studio:
 * - useStudioState: subscribes cleanly to the normalized StudioStore.
 * - useQuery: abortable async query that cancels stale in-flight fetches when deps change.
 * - useMutation: abortable mutation state tracker.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ApiError } from './api-client.ts'
import type { StudioState, StudioStore } from './sse-store.ts'

export function useStudioState(store: StudioStore): StudioState {
  return useSyncExternalStore(store.subscribe, store.getState, store.getState)
}

export interface QueryState<T> {
  readonly data: T | undefined
  readonly loading: boolean
  readonly error: string | null
  readonly reload: () => void
}

function toErrorCode(err: unknown): string {
  if (err instanceof ApiError) return err.code
  if (err instanceof Error && err.message) return err.message
  return 'unknown_error'
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const name = (err as { name?: unknown }).name
  return name === 'AbortError'
}

export function useQuery<T>(
  fetcher: (signal: AbortSignal) => Promise<T>,
  deps: readonly unknown[],
  options: { enabled?: boolean } = {},
): QueryState<T> {
  const enabled = options.enabled !== false
  const [data, setData] = useState<T | undefined>(undefined)
  const [loading, setLoading] = useState<boolean>(enabled)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const fetcherRef = useRef(fetcher)
  fetcherRef.current = fetcher

  const reload = useCallback(() => {
    setTick((prev) => prev + 1)
  }, [])

  useEffect(() => {
    if (!enabled) {
      setLoading(false)
      setError(null)
      return
    }
    const controller = new AbortController()
    let active = true
    setLoading(true)
    setError(null)
    Promise.resolve()
      .then(() => fetcherRef.current(controller.signal))
      .then(
        (value) => {
          if (!active || controller.signal.aborted) return
          setData(value)
          setLoading(false)
        },
        (err) => {
          if (!active || controller.signal.aborted || isAbortError(err)) return
          setError(toErrorCode(err))
          setLoading(false)
        },
      )
    return () => {
      active = false
      controller.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, tick, ...deps])

  return { data, loading, error, reload }
}

export interface MutationState<TInput, TResult> {
  readonly mutate: (input: TInput) => Promise<TResult>
  readonly pending: boolean
  readonly error: string | null
  readonly data: TResult | undefined
  readonly reset: () => void
}

export function useMutation<TInput, TResult>(
  fn: (input: TInput, signal: AbortSignal) => Promise<TResult>,
): MutationState<TInput, TResult> {
  const fnRef = useRef(fn)
  fnRef.current = fn
  const abortRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)

  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [data, setData] = useState<TResult | undefined>(undefined)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      abortRef.current?.abort()
    }
  }, [])

  const reset = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = null
    setPending(false)
    setError(null)
    setData(undefined)
  }, [])

  const mutate = useCallback(async (input: TInput): Promise<TResult> => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    setPending(true)
    setError(null)
    try {
      const result = await fnRef.current(input, controller.signal)
      if (mountedRef.current && !controller.signal.aborted) {
        setData(result)
        setPending(false)
      }
      return result
    } catch (err) {
      if (mountedRef.current && !controller.signal.aborted && !isAbortError(err)) {
        setError(toErrorCode(err))
        setPending(false)
      }
      throw err
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null
      }
    }
  }, [])

  return { mutate, pending, error, data, reset }
}

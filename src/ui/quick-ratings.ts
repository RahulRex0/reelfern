import { useEffect, useRef, useState } from 'react'
import type { SearchResult } from '../shared/types'
import { RequestError, useProfile } from './shared'

interface Rating {
  movie: SearchResult
  score: number
}
interface Failure extends Rating {
  message: string
  retryable: boolean
}

// Keep writes alive across dashboard tabs. The deck advances before the first
// network round trip, but only acknowledged edits count as rated.
export function useQuickRatings(count: (key: 'rate') => void) {
  const { post, status, reload, signOut, ratingWrites } = useProfile()
  // Bridge the short gap between a successful write and the next status response.
  const [waitingOn, setWaitingOn] = useState<typeof status>()
  const current = useRef(status)
  const awaitingStatus = waitingOn === status
  useEffect(() => {
    current.current = status
    if (!awaitingStatus) return
    const timeout = window.setTimeout(() => setWaitingOn(undefined), 5000)
    return () => window.clearTimeout(timeout)
  }, [status, awaitingStatus])
  const queue = useRef<Rating[]>([])
  const excluded = useRef(new Set<number>())
  const [pending, setPending] = useState(0)
  const [saved, setSaved] = useState<{ count: number; last?: Rating }>({ count: 0 })
  const [failures, setFailures] = useState<Failure[]>([])
  const refresh = useRef<number | undefined>(undefined)

  useEffect(() => {
    return () => {
      queue.current = []
      window.clearTimeout(refresh.current)
    }
  }, [])

  useEffect(() => {
    if (!pending) return
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [pending])

  async function drain() {
    // Write in order so bursts don't race one another or a later manual edit.
    while (queue.current.length) {
      const { movie, score } = queue.current[0]
      const target = !status.fixture && movie.id ? { id: movie.id } : { tmdb: movie.tmdb }
      try {
        await post('edit', { ...target, score, origin: 'popular' })
        if (!queue.current.length) return
        count('rate')
        setWaitingOn(current.current)
        setSaved(({ count }) => ({ count: count + 1, last: { movie, score } }))
      } catch (error) {
        if (!queue.current.length) return
        if (error instanceof RequestError && error.code === 401) {
          queue.current = []
          signOut()
          return
        }
        const message = error instanceof Error ? error.message : 'Could not save this rating.'
        const retryable = !(error instanceof RequestError && error.code === 422)
        setFailures((items) => [...items, { movie, score, message, retryable }])
      }
      queue.current.shift()
      setPending(queue.current.length)
    }
    // The new movie count also refreshes the library. Let rapid taps share a read.
    refresh.current = window.setTimeout(reload, 250)
  }

  function save(movie: SearchResult, score: number) {
    if (excluded.current.has(movie.tmdb)) return
    excluded.current.add(movie.tmdb)
    window.clearTimeout(refresh.current)
    queue.current.push({ movie, score })
    setPending(queue.current.length)
    if (queue.current.length === 1) ratingWrites.current = drain()
  }

  function dismiss({ movie }: Failure) {
    setFailures((items) => items.filter((item) => item.movie.tmdb !== movie.tmdb))
  }
  function retry(failure: Failure) {
    dismiss(failure)
    excluded.current.delete(failure.movie.tmdb)
    save(failure.movie, failure.score)
  }

  return { excluded, awaitingStatus, pending, saved, failures, save, dismiss, retry }
}
export type QuickRatings = ReturnType<typeof useQuickRatings>

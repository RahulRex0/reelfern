import { createContext, useCallback, useContext, useEffect, useRef } from 'react'
import { reasonKind } from '../engine/captions'
import type { FeedbackCount } from '../shared/feedback'
import type { SavedPick } from '../shared/types'
import { api, useProfile } from './shared'

export const Feedback = createContext<(key: FeedbackCount) => void>(() => {})

// Batch aggregate counts by profile session. No titles or per-card IDs leave the page.
export function useFeedback() {
  const {
    status: { csrf, fixture },
  } = useProfile()
  const pending = useRef<Partial<Record<FeedbackCount, number>>>({})
  const timer = useRef<number | undefined>(undefined)
  const flush = useCallback(() => {
    window.clearTimeout(timer.current)
    timer.current = undefined
    const counts = pending.current
    if (!Object.keys(counts).length) return
    pending.current = {}
    void api('feedback', { event: 'counts', counts }, csrf).catch(() => {})
  }, [csrf])
  useEffect(() => {
    const visibility = () => {
      if (document.hidden) flush()
    }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', flush)
    return () => {
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [flush])
  return useCallback(
    (key: FeedbackCount) => {
      if (fixture) return
      const total = (pending.current[key] ?? 0) + 1
      pending.current[key] = total
      if (total >= 100) flush()
      else timer.current ??= window.setTimeout(flush, 2000)
    },
    [fixture, flush],
  )
}

// Leaving the website differs from switching back to Ratings to add another movie.
export function usePreviewFeedback(row: string, films: SavedPick[], saving: boolean) {
  const { status } = useProfile()
  const { csrf, fixture, lastUpdate, mode, buildingRecommendations } = status
  const count = useContext(Feedback)
  const panel = useRef<HTMLElement>(null)
  const seen = useRef(new Map<string, ReturnType<typeof reasonKind>>())
  const previewed = useRef(false)
  const building = useRef(false)
  const key = (movie: SavedPick) => JSON.stringify([mode, row, movie.id])
  function impression(movie: SavedPick) {
    const id = key(movie)
    const previous = seen.current.get(id)
    if (previous) return previous
    const kind = reasonKind(movie.reason)
    seen.current.set(id, kind)
    count(`show_${kind}`)
    return kind
  }
  useEffect(() => {
    if (fixture || !buildingRecommendations || previewed.current) return
    let away = false
    const report = (event: 'building' | 'left') => void api('feedback', { event }, csrf).catch(() => {})
    function leave() {
      if (building.current && !away) report('left')
      away = true
    }
    function visibility() {
      if (document.hidden) return leave()
      away = false
      if (!building.current) {
        building.current = true
        report('building')
      }
    }
    visibility()
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('pagehide', leave)
    return () => {
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('pagehide', leave)
    }
  }, [fixture, csrf, buildingRecommendations])

  // One impression per card per published row during a My rows visit. A status
  // poll can replace every movie object and should never count as a second view.
  useEffect(() => {
    if (fixture || !panel.current || !window.IntersectionObserver) return
    const cards = [...panel.current.querySelectorAll('.picks article')]
    const observer = new IntersectionObserver(
      (entries) => {
        if (document.hidden) return
        for (const entry of entries) {
          const film = films[cards.indexOf(entry.target)]
          if (!film || !entry.isIntersecting || entry.intersectionRatio < 0.5) continue
          impression(film)
          if (
            mode === 'personalized' &&
            lastUpdate &&
            !saving &&
            !buildingRecommendations &&
            !previewed.current
          ) {
            previewed.current = true
            void api('feedback', { event: 'preview', published: lastUpdate }, csrf).catch(() => {
              previewed.current = false
            })
          }
        }
      },
      { threshold: 0.5 },
    )
    function observe() {
      observer.disconnect()
      if (!document.hidden) for (const card of cards) observer.observe(card)
    }
    observe()
    document.addEventListener('visibilitychange', observe)
    return () => {
      observer.disconnect()
      document.removeEventListener('visibilitychange', observe)
    }
  })
  return { panel, hidden: (movie: SavedPick) => count(`hide_${impression(movie)}`) }
}

import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, unwrap } from '../../api/client'
import { connectGame, type Notice } from '../../realtime/gameConnection'
import { applyEvent, type Applied, type RulesNotice, type Snapshot } from './gameEvents'

export interface GameState {
  snapshot: Snapshot | undefined
  error: ApiError | undefined
  rulesNotice: RulesNotice | undefined
  dismissRulesNotice: () => void
  /**
   * Alerts and notices for this screen, newest last (wins, detections, private notices). Passing notices
   * go on their own after {@link PassingNoticeMs}; the host's detections when the next ball is called.
   */
  messages: { type: string; data: unknown; at: number }[]
  dismissMessage: (at: number) => void
  /** For a passing notice's element: hovering or focusing it pauses its countdown, so it can be read. */
  holdProps: (at: number) => HoldProps
  refresh: () => Promise<void>
  /** Updates the snapshot locally from a command's reply (e.g. a player's own new marks). */
  patch: (change: (snapshot: Snapshot) => Snapshot) => void
}

export interface HoldProps {
  onMouseEnter: () => void
  onMouseLeave: () => void
  onFocus: () => void
  onBlur: () => void
}

/** A passing notice's countdown: the time left is kept while it is held (hovered or focused). */
interface Countdown {
  timer: ReturnType<typeof setTimeout> | undefined
  endsAt: number
  left: number
  holds: number
}

/** How long to gather events that need a refetch before fetching once. */
const RefetchDelayMs = 150

/** How long "Ava had a Bingo!", "Ben left the game" and the like stay before they go on their own. */
export const PassingNoticeMs = 12_000
const passing = new Set(['WinAwarded', 'ParticipantRemoved', 'ParticipantLeft'])
/** Events after which a detection is out of date: the next ball (it may add more), or the round's end. */
const clearsDetections = new Set(['BallCalled', 'RoundEnded', 'CardsCleared'])

/**
 * A game as this screen sees it: the snapshot, kept current from the event stream (docs/05), with a
 * refetch after a gap or reconnect, or after events the snapshot can't absorb. Bursts of such events
 * share one refetch.
 */
export function useGame(code: string, token: string | undefined): GameState {
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [error, setError] = useState<ApiError>()
  const [rulesNotice, setRulesNotice] = useState<RulesNotice>()
  const [messages, setMessages] = useState<GameState['messages']>([])
  const latest = useRef<Snapshot | undefined>(undefined)
  const refetchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const countdowns = useRef(new Map<number, Countdown>())

  const dismissMessage = useCallback((at: number) => {
    clearTimeout(countdowns.current.get(at)?.timer)
    countdowns.current.delete(at)
    setMessages((list) => list.filter((m) => m.at !== at))
  }, [])

  const run = useCallback(
    (at: number, countdown: Countdown) => {
      countdown.endsAt = Date.now() + countdown.left
      countdown.timer = setTimeout(() => {
        dismissMessage(at)
      }, countdown.left)
    },
    [dismissMessage],
  )

  const load = useCallback(async (): Promise<Snapshot> => {
    const loaded = await unwrap(
      api.GET('/api/sessions/{code}/snapshot', {
        params: { path: { code } },
        headers: { Authorization: `Bearer ${token ?? ''}` },
      }),
    )
    latest.current = loaded
    setSnapshot(loaded)
    return loaded
  }, [code, token])

  const refresh = useCallback(async () => {
    try {
      await load()
      setError(undefined)
    } catch (e) {
      setError(e instanceof ApiError ? e : ApiError.from(0, undefined))
    }
  }, [load])

  useEffect(() => {
    if (!token) {
      return
    }

    const lifetime = { stopped: false }
    // A function, not the field, so the checks after each await read the current value.
    const isStopped = () => lifetime.stopped
    let stop: (() => Promise<void>) | undefined
    const running = countdowns.current
    const scheduleRefetch = () => {
      clearTimeout(refetchTimer.current)
      refetchTimer.current = setTimeout(() => void refresh(), RefetchDelayMs)
    }
    const note = (message: { type: string; data: unknown }) => {
      const at = Date.now() + Math.random()
      setMessages((list) => [...list, { ...message, at }])
      if (passing.has(message.type)) {
        const countdown = { timer: undefined, endsAt: 0, left: PassingNoticeMs, holds: 0 }
        running.set(at, countdown)
        run(at, countdown)
      }
    }

    void (async () => {
      try {
        const first = await load()
        if (isStopped()) return
        const connection = await connectGame({
          code,
          token,
          seq: first.game.seq,
          onEvent: (event) => {
            if (!latest.current) return
            const applied: Applied = applyEvent(latest.current, event)
            latest.current = applied.snapshot
            setSnapshot(applied.snapshot)
            if (applied.rulesNotice) setRulesNotice(applied.rulesNotice)
            else if (event.type === 'BallCalled') setRulesNotice(undefined) // the notice lasts until the next ball (FR-47)
            if (clearsDetections.has(event.type))
              setMessages((list) => list.filter((m) => m.type !== 'WinDetected')) // FR-19
            if (applied.alert) note(applied.alert)
            if (applied.refetch) scheduleRefetch()
          },
          onNotice: (notice: Notice) => {
            note(notice)
            scheduleRefetch()
          },
          resync: async () => (await load()).game.seq,
        })
        if (isStopped()) await connection.stop()
        else stop = connection.stop
      } catch (e) {
        if (!isStopped()) setError(e instanceof ApiError ? e : ApiError.from(0, undefined))
      }
    })()

    return () => {
      lifetime.stopped = true
      clearTimeout(refetchTimer.current)
      running.forEach((countdown) => {
        clearTimeout(countdown.timer)
      })
      running.clear()
      void stop?.()
    }
  }, [code, token, load, refresh, run])

  // Hover and focus count separately: leaving with the pointer while OK has focus still holds it.
  const holdProps = useCallback(
    (at: number): HoldProps => {
      const hold = () => {
        const countdown = countdowns.current.get(at)
        if (!countdown || countdown.holds++ > 0) return
        clearTimeout(countdown.timer)
        countdown.left = Math.max(0, countdown.endsAt - Date.now())
      }
      const release = () => {
        const countdown = countdowns.current.get(at)
        if (!countdown || countdown.holds === 0) return
        if (--countdown.holds === 0) run(at, countdown)
      }
      return { onMouseEnter: hold, onMouseLeave: release, onFocus: hold, onBlur: release }
    },
    [run],
  )

  return {
    snapshot,
    error,
    rulesNotice,
    dismissRulesNotice: () => {
      setRulesNotice(undefined)
    },
    messages,
    dismissMessage,
    holdProps,
    refresh,
    patch: (change) => {
      if (!latest.current) return
      latest.current = change(latest.current)
      setSnapshot(latest.current)
    },
  }
}

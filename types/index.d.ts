export type Meter = { percent?: number; resetsAt?: string }

export type Usage = {
  session: Meter
  weekly: Meter
}

// This session's own: context fill as a percentage, cost in US dollars.
export type SessionFigures = { context?: number; cost?: number }

// The prompt cache's deadline in epoch ms, and the whole seconds left; null before the first answer.
export type Cache = { expiresAt: number | null; secondsLeft: number | null }

declare module 'claude-code' {
  interface PluginState {
    'usage-bars': {
      usage: Usage | null
      session: SessionFigures
      isHidden: boolean
      cache: Cache
      carried: number
      keepWarm: boolean
    }
  }
}

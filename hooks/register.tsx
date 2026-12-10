import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionRateLimit, Timer } from 'claude-code'

import type { Cache, Meter, SessionFigures, Usage } from '../types'

const usage = atom({ plugin: 'usage-bars', key: 'usage' } as const, null)

// Hidden with /usage_bars: stays hidden until the command shows it again.
// This session's own figures: its context fill and what it has cost so far.
const sessionFigures = atom({ plugin: 'usage-bars', key: 'session' } as const, {} as SessionFigures)

const isHidden = atom({ plugin: 'usage-bars', key: 'isHidden' } as const, false)

// Keep warm: re-send the conversation shortly before the cache expires, so the
// read restarts its hour. On unless turned off; the choice is kept in the store.
const keepWarm = atom({ plugin: 'usage-bars', key: 'keepWarm' } as const, true)

// What the conversations this window cleared had cost, added to the shown cost.
const carried = atom({ plugin: 'usage-bars', key: 'carried' } as const, 0)

// When the prompt cache runs out: an hour after the last answer, as each request
// that reads the cache restarts its timer. Null before the first answer.
const cache = atom(
  { plugin: 'usage-bars', key: 'cache' } as const,
  {
    expiresAt: null,
    secondsLeft: null,
  } as Cache,
)

// The limits are the account's, not the session's: the last reading is kept in
// the store so a new session draws it before its own first response arrives.
const STORE_KEY = 'lastLimits'
const REFRESH_MS = 60_000

// A /clear goes on under a new session id with its cost back at 0. The cost so far
// waits under PENDING_KEY until the next session claims it, then lives in CARRIED_KEY
// under that session's id, so a resume of it shows the same total.
const PENDING_KEY = 'pendingCarry'
const CARRIED_KEY = 'carriedCost'
// A carry left longer than this belongs to no session: never claimed by a stranger.
const CLAIM_MS = 2 * 60 * 1000
const CARRIED_KEEP = 50

// Claude Code on a subscription writes its prompt cache with the 1-hour lifetime.
const CACHE_TTL_MS = 60 * 60 * 1000
const CACHE_WARN_S = 20 * 60
const CACHE_ALERT_S = 10 * 60

const KEEP_WARM_KEY = 'keepWarm'
// Pinged this long before expiry; a failed ping is tried again a minute later.
const PING_BEFORE_S = 5 * 60
const PING_RETRY_MS = 60_000
// Past this long without a real answer the pings stop, so a forgotten window
// doesn't spend all night: the next answer starts them again.
const KEEP_WARM_MAX_IDLE_MS = 8 * 60 * 60 * 1000
const PING_PROMPT =
  'Automated cache keep-alive from the usage-bars mod, not from the person. Reply with only: ok'

const BAR_WIDTH = 14
const BAR_HEIGHT = 6

const EMPTY: Usage = { session: {}, weekly: {} }

// One accent per window, as session-band gives each stat its own; amber and red
// take over near the limit.
const CONTEXT = '#4fb3a9'
const SESSION = '#8b8cf8'
const WEEKLY = '#5fa8d3'
const MONEY = '#4caf6e'
const CACHE = '#c98bd3'
// The cost's icon, drawn at the height of the text beside it.
const COST_ICON = 14
const MONEY_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24"><circle cx="12" cy="12" r="10" fill="none" stroke="${MONEY}" stroke-width="2"/><text x="12" y="16.5" text-anchor="middle" font-family="-apple-system,sans-serif" font-size="13" font-weight="600" fill="${MONEY}">$</text></svg>`
const WARN = '#e2a94e'
const ALERT = '#e0846b'
const MUTED = '#8a8f8c'
// MUTED at 0.3 opacity: the empty part of each bar.
const TRACK = 'rgba(138,143,140,0.3)'

// Density by the band's width in cells, so the row shrinks instead of wrapping:
// 0 everything; 1 no labels; 2 no bars or cost either. Each is the least bodyColumns it needs.
const TIER_MIN = [90, 64] as const
const tierFor = (columns: number) => {
  const i = TIER_MIN.findIndex(min => columns >= min)
  return i === -1 ? TIER_MIN.length : i
}

// The desktop draws an SVG only at a fixed pixel width (neither an empty Box nor
// a widthless SVG stretches to fill), so the bar is one pill sized per tier.
const PILL_WIDTHS = [56, 40] as const

// A rounded track with its filled part, rounded at both ends.
function pill(percent: number | undefined, color: string, width: number): string {
  const r = BAR_HEIGHT / 2
  const share = Math.min(percent ?? 0, 100) / 100
  const fill = share > 0 ? Math.max(BAR_HEIGHT, share * width) : 0
  const filled =
    fill > 0
      ? `<rect width="${fill.toFixed(1)}" height="${BAR_HEIGHT}" rx="${r}" fill="${color}"/>`
      : ''

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${BAR_HEIGHT}" viewBox="0 0 ${width} ${BAR_HEIGHT}"><rect width="${width}" height="${BAR_HEIGHT}" rx="${r}" fill="${TRACK}"/>${filled}</svg>`
}

// Null when the reading carries neither window (off a subscription, or before
// the first response), so an empty reading never wipes a good one.
function toUsage(rateLimits: SessionRateLimit[]): Usage | null {
  const limit = (kind: string): Meter => {
    const found = rateLimits.find(r => r.kind === kind)

    return found ? { percent: found.percentUsed, resetsAt: found.resetsAt } : {}
  }
  const figures = { session: limit('five_hour'), weekly: limit('seven_day') }

  return figures.session.percent === undefined && figures.weekly.percent === undefined
    ? null
    : figures
}

function isUsage(value: unknown): value is Usage {
  return typeof value === 'object' && value !== null && 'session' in value && 'weekly' in value
}

// A window whose reset time has passed starts over at 0%, until a reading says otherwise.
function current(m: Meter, now: number): Meter {
  return m.resetsAt !== undefined && Date.parse(m.resetsAt) <= now ? { percent: 0 } : m
}

function bar(percent: number): string {
  const filled = Math.round((Math.min(percent, 100) / 100) * BAR_WIDTH)

  return '█'.repeat(filled) + '░'.repeat(BAR_WIDTH - filled)
}

// The window's accent, or amber then red as it nears the limit.
function colorFor(percent: number | undefined, accent: string): string {
  if (percent === undefined) return MUTED
  if (percent >= 90) return ALERT
  if (percent >= 70) return WARN
  return accent
}

// The cache's accent, then amber and red as its time runs out.
function cacheColor(secondsLeft: number | null): string {
  if (secondsLeft === null) return MUTED
  if (secondsLeft <= CACHE_ALERT_S) return ALERT
  if (secondsLeft <= CACHE_WARN_S) return WARN
  return CACHE
}

const pad = (n: number) => String(n).padStart(2, '0')

// Counts down once a second; writes only when the shown second changes.
async function tickCache($: EngineInterface) {
  const { expiresAt, secondsLeft } = await read($, cache)
  if (expiresAt === null) return

  const left = Math.max(0, Math.floor((expiresAt - (await $.clock.now())) / 1000))
  if (left !== secondsLeft) {
    await update($, cache, c => ({ ...c, secondsLeft: left }))
  }
}

function resetIn(resetsAt: string | undefined, now: number): string {
  if (!resetsAt) return ''
  const minutes = Math.max(0, Math.round((Date.parse(resetsAt) - now) / 60000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.round(hours / 24)}d`
}

type Pending = { usd: number; savedAt: number }

function isPending(value: unknown): value is Pending {
  return typeof value === 'object' && value !== null && 'usd' in value && 'savedAt' in value
}

async function carriedMap($: EngineInterface): Promise<Record<string, number>> {
  const map = await $.store.get(CARRIED_KEY)
  return typeof map === 'object' && map !== null ? (map as Record<string, number>) : {}
}

// This session's carried cost: its own saved entry, or a fresh /clear's carry it claims.
async function claimCarry($: EngineInterface) {
  const id = await $.session.id()
  const map = await carriedMap($)

  if (map[id] === undefined) {
    const pending = await $.store.get(PENDING_KEY)
    if (isPending(pending) && (await $.clock.now()) - pending.savedAt < CLAIM_MS) {
      const ids = [...Object.keys(map), id].slice(-CARRIED_KEEP)
      const next = Object.fromEntries(ids.map(k => [k, k === id ? pending.usd : map[k]]))
      await $.store.set(CARRIED_KEY, next)
      await $.store.delete(PENDING_KEY)
      map[id] = pending.usd
    }
  }

  const usd = map[id] ?? 0
  if (usd !== (await read($, carried))) await update($, carried, () => usd)
}

async function save($: EngineInterface, figures: Usage) {
  await update($, usage, () => figures)
  await $.store.set(STORE_KEY, figures)
}

// Reads the live figures; falls back to the saved ones, then to empty meters,
// so the band always has something to draw. Each call also redraws the countdowns.
async function refresh($: EngineInterface) {
  const reading = await $.session.usage()
  await update($, sessionFigures, previous => ({
    context: reading.context.percent ?? previous.context,
    cost: reading.cost?.usd ?? previous.cost,
  }))

  await claimCarry($).catch(() => {})

  const live = toUsage(reading.rateLimits)

  if (live !== null) {
    await save($, live)
    return
  }

  const saved = await $.store.get(STORE_KEY)
  await update($, usage, previous => ({ ...(previous ?? (isUsage(saved) ? saved : EMPTY)) }))
}

// A main-thread turn is running: its own requests keep the cache warm.
let isBusy = false
let isPinging = false
let lastPingTry = 0
let lastAnswerAt = 0

async function restartCacheHour($: EngineInterface, from: number) {
  await update($, cache, () => ({
    expiresAt: from + CACHE_TTL_MS,
    secondsLeft: CACHE_TTL_MS / 1000,
  }))
}

// Once a second: count down, and with keep warm on, ping when five minutes are left.
async function tick($: EngineInterface) {
  await tickCache($)

  const { secondsLeft } = await read($, cache)
  const now = await $.clock.now()
  if (
    !(await read($, keepWarm)) ||
    isBusy ||
    isPinging ||
    secondsLeft === null ||
    secondsLeft === 0 ||
    secondsLeft > PING_BEFORE_S ||
    now - lastPingTry < PING_RETRY_MS ||
    now - lastAnswerAt > KEEP_WARM_MAX_IDLE_MS
  ) {
    return
  }

  isPinging = true
  lastPingTry = now
  try {
    // The fork re-sends the conversation as the main thread last sent it: a cache
    // read, which restarts the entry's hour, plus a one-word reply.
    const reply = await $.model.fork({ prompt: PING_PROMPT })
    if (reply.isAnswered || reply.reason === 'empty-reply') {
      await restartCacheHour($, now)
    } else if (reply.reason === 'nothing-to-fork') {
      await update($, cache, () => ({ expiresAt: null, secondsLeft: null }))
    }
  } finally {
    isPinging = false
  }
}

async function setKeepWarm($: EngineInterface, isOn: boolean) {
  await update($, keepWarm, () => isOn)
  await $.store.set(KEEP_WARM_KEY, isOn)
}

export const register: Register = on => {
  let timer: Timer | undefined
  let cacheTimer: Timer | undefined
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    await refresh($).catch(() => update($, usage, previous => previous ?? EMPTY))

    timer?.cancel()
    timer = $.clock.every(REFRESH_MS, () => void refresh($).catch(() => {}))
    cacheTimer?.cancel()
    cacheTimer = $.clock.every(1000, () => void tick($).catch(() => {}))
    lastAnswerAt = await $.clock.now()
    const savedKeepWarm = (await $.store.get(KEEP_WARM_KEY)) !== false
    await update($, keepWarm, () => savedKeepWarm)

    await $.command.register({
      name: 'usage_bars',
      description: 'Show or hide the usage bars; `warm` turns keeping the cache warm on or off',
    })

    return result
  })

  on('command.run', { command: 'usage_bars' }, async ($, e) => {
    if (e.args.trim() === 'warm') {
      const isOn = !(await read($, keepWarm))
      await setKeepWarm($, isOn)

      return { text: isOn ? 'Keeping the cache warm.' : 'No longer keeping the cache warm.' }
    }

    const hidden = !(await read($, isHidden))
    await update($, isHidden, () => hidden)

    return { text: hidden ? 'Usage bars hidden.' : 'Usage bars shown.' }
  })

  // The main thread's answer just read and rewrote the cache: its hour starts again.
  // A subagent's requests carry their own prefix, so they leave this timer alone.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined && !isPinging) isBusy = true
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)

    if (e.agentId === undefined && !isPinging) {
      const now = await $.clock.now()
      await restartCacheHour($, now)
      isBusy = false
      lastAnswerAt = now
    }

    return result
  })

  // A /clear ends this conversation: its cost so far, with what it carried, waits
  // for the next one; that one starts with a cold cache.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      const total = (await read($, carried)) + ((await read($, sessionFigures)).cost ?? 0)
      await $.store.set(PENDING_KEY, { usd: total, savedAt: await $.clock.now() })
      await update($, carried, () => total)
      await update($, sessionFigures, previous => ({ ...previous, cost: 0 }))
      await update($, cache, () => ({ expiresAt: null, secondsLeft: null }))
    }

    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    await update($, sessionFigures, previous => ({
      context: e.context.percent ?? previous.context,
      cost: e.cost?.usd ?? previous.cost,
    }))

    // The first reading after a /clear claims the cost it carried.
    await claimCarry($).catch(() => {})

    const live = toUsage(e.rateLimits)

    if (live !== null) {
      await save($, live)
    }

    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || (await read($, isHidden))) {
      return next(e)
    }

    // Before any reading lands the band still draws, with empty meters.
    const figures = (await read($, usage)) ?? EMPTY
    const own = await read($, sessionFigures)
    // This conversation's cost plus what the ones it cleared had cost.
    const carriedUsd = await read($, carried)
    const cost =
      own.cost === undefined && carriedUsd === 0 ? undefined : (own.cost ?? 0) + carriedUsd
    const { secondsLeft } = await read($, cache)
    const isKeepingWarm = await read($, keepWarm)
    const elements = $.ui.resolve(e)
    const { Box, Button, Text } = elements
    const Svg = e.surface !== 'terminal' && 'Svg' in elements ? elements.Svg : undefined
    const now = await $.clock.now()
    const tier = tierFor(e.props.bodyColumns)

    // Desktop: a fixed-width rounded pill, PILL_WIDTHS by tier.
    // Terminal: a block-character bar. (A Box is sized in rows and columns, never pixels.)
    const track = (m: Meter, color: string) => {
      if (Svg === undefined) {
        return (
          <Text color={color}>
            {m.percent === undefined ? '░'.repeat(BAR_WIDTH) : bar(m.percent)}
          </Text>
        )
      }

      const width = PILL_WIDTHS[tier] ?? PILL_WIDTHS[1]
      const alt = m.percent === undefined ? 'no reading yet' : `${Math.round(m.percent)}% used`

      return (
        <Svg source={pill(m.percent, color, width)} alt={alt} width={width} height={BAR_HEIGHT} />
      )
    }

    // One window on one line: its name in bold in the bar's colour, the bar, the
    // share in bold, the reset dimmed. Where the bars are dropped, the initial alone.
    const meter = (label: string, reading: Meter, accent: string) => {
      const m = current(reading, now)
      const color = colorFor(m.percent, accent)
      const reset = resetIn(m.resetsAt, now)
      const share = m.percent === undefined ? '—' : `${Math.round(m.percent)}%`

      return (
        <Box
          key={label}
          flexGrow={1}
          flexShrink={0}
          flexDirection="row"
          flexWrap="nowrap"
          alignItems="center"
        >
          {/* The bar sits in a nested group, never beside an empty Box: so placed,
              the desktop drops it (an SVG in a nested row is what it draws). */}
          <Box flexDirection="row" flexWrap="nowrap" alignItems="center" gap="xs">
            <Text bold color={color}>
              {tier <= 1 ? label : label[0]}
            </Text>
            {tier <= 1 ? track(m, color) : null}
            <Text bold color={m.percent !== undefined && m.percent >= 70 ? color : undefined}>
              {share}
            </Text>
            {reset ? <Text dimColor>{reset}</Text> : null}
          </Box>
        </Box>
      )
    }

    // The cache's time left as a bar that drains over its hour, and mm:ss. While a
    // turn runs the cache is in use, so the bar stays full.
    const cacheMeter = () => {
      const isWarm = e.props.isWorking && secondsLeft !== null
      const color = isWarm ? CACHE : cacheColor(secondsLeft)
      const percent = isWarm
        ? 100
        : secondsLeft === null
          ? undefined
          : (secondsLeft * 1000 * 100) / CACHE_TTL_MS
      const text = isWarm
        ? 'warm'
        : secondsLeft === null
          ? '—'
          : secondsLeft === 0
            ? 'cold'
            : `${pad(Math.floor(secondsLeft / 60))}:${pad(secondsLeft % 60)}`

      return (
        <Box
          key="Cache"
          flexGrow={1}
          flexShrink={0}
          flexDirection="row"
          flexWrap="nowrap"
          alignItems="center"
        >
          <Box flexDirection="row" flexWrap="nowrap" alignItems="center" gap="xs">
            <Text bold color={color}>
              Cache
            </Text>
            {track({ percent }, color)}
            <Text bold color={color === CACHE ? undefined : color}>
              {text}
            </Text>
            <Button
              key="keepWarm"
              plain
              dimColor={!isKeepingWarm}
              onPress={() => void setKeepWarm($, !isKeepingWarm)}
            >
              {isKeepingWarm ? <Text color={CACHE}>↻</Text> : '↻'}
            </Button>
          </Box>
        </Box>
      )
    }

    // A dim bar between sections, as session-band separates its figures. Each
    // section is as wide as its contents (flexShrink 0), so none runs under a bar.
    const divider = (key: string) => (
      <Box key={key} flexShrink={0}>
        {/* The bars' track colour on the desktop; the terminal reads no rgba. */}
        {Svg ? <Text color={TRACK}>|</Text> : <Text dimColor>|</Text>}
      </Box>
    )

    return (
      <Box
        flexDirection="row"
        flexWrap="nowrap"
        alignItems="center"
        columnGap={1}
        overflow="hidden"
        paddingX={1}
      >
        {tier <= 1 ? cacheMeter() : null}
        {tier <= 1 ? divider('d4') : null}
        {meter('Context', { percent: own.context }, CONTEXT)}
        {divider('d1')}
        {meter('Session', figures.session, SESSION)}
        {divider('d2')}
        {meter('Week', figures.weekly, WEEKLY)}
        {tier <= 1 && cost !== undefined ? divider('d3') : null}
        {tier <= 1 && cost !== undefined ? (
          <Box flexDirection="row" flexWrap="nowrap" alignItems="center" gap="xs" flexShrink={0}>
            {Svg ? (
              <Svg source={MONEY_ICON} alt="session cost" width={COST_ICON} height={COST_ICON} />
            ) : null}
            <Text bold color={MONEY}>{`$${cost.toFixed(2)}`}</Text>
          </Box>
        ) : null}
      </Box>
    )
  })
}

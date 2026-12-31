// How the pane words things: one place, so the live view, a chat's replay and
// the history view all say a duration, a model or a tool the same way.

// What may follow '://' as a machine's name. Anything else there means the URL
// was not understood, and none of it is kept.
const URL_HOST_RE = /^(?:\[[0-9A-Fa-f:.]*\]|[\p{L}\p{N}_.-]*)(?::[0-9]*)?$/u
// To the next space, by one list of spaces for Python and JavaScript.
const URL_REST_RE = /:\/\/[^\s\x1c-\x1f\x85\ufeff]*/g

/**
 * What follows a URL's '://', without its user info, query and fragment. A URL
 * may sit in another's path, and a list without spaces reads as one.
 */
function urlRest(rest: string): string {
  const whole = rest.replace(/\\/g, '/')
  const end = whole.search(/[?#]/)
  const cut = end < 0 ? whole.length : end
  const lastAt = whole.lastIndexOf('@')
  const path = whole.slice(0, cut)
  let out = ''
  let pos = 0
  for (;;) {
    const slash = path.indexOf('/', pos)
    const stop = slash < 0 ? cut : slash
    const where = path.slice(pos, stop)
    const host = where.slice(where.lastIndexOf('@') + 1)
    const name = host.startsWith('[') ? host : host.replace(/[.,;:!)>\]}'"`…]+$/, '')
    // An '@' further on, after what reads as 'user:123' or with no '/' before
    // it: a password held the '/', '?' or '#' that seemed to end the name.
    const isSplit = lastAt >= stop && (slash < 0 || (where.includes(':') && !where.includes('@')))
    if (!URL_HOST_RE.test(name) || isSplit) return `${out}…`
    const inner = slash < 0 ? -1 : path.indexOf('://', slash + 1)
    if (inner < 0) return out + host + path.slice(stop)
    out += host + path.slice(stop, inner + 3)
    pos = inner + 3
  }
}

/**
 * Text with the user info, query and fragment taken off every URL in it: the
 * parts that carry passwords and tokens. The same rule as `strip_urls` in
 * scripts/index_history.py.
 */
export const stripUrls = (s: string): string =>
  s.includes('://') ? s.replace(URL_REST_RE, url => `://${urlRest(url.slice(3))}`) : s

/** Text cut to fit, its URLs stripped: strip before any other cut. */
export const clip = (text: string, n: number): string => {
  const s = stripUrls(text)
  return s.length > n ? `${s.slice(0, Math.max(1, n - 1))}…` : s
}

export const esc = (s: string): string =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

export const plural = (n: number, one: string, many = `${one}s`): string =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`

/** 950 → 950, 19_400 → 19k, 1_000_000 → 1M, 1_250_000 → 1.3M. */
export function fmtTokens(n: number): string {
  if (n >= 1_000_000) {
    const m = n / 1_000_000
    return `${m >= 10 || Math.abs(m - Math.round(m)) < 0.05 ? Math.round(m) : m.toFixed(1)}M`
  }
  if (n >= 10_000) return `${Math.round(n / 1000)}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return `${Math.round(n)}`
}

/** A span of time: 8s, 4m 05s, 2h 13m, 3d 4h. */
export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`
  if (s < 86_400) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`
  return `${Math.floor(s / 86_400)}d ${Math.floor((s % 86_400) / 3600)}h`
}

/** A playhead: 3:07, 1:02:45. */
export function fmtClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/** How long ago: just now, 12s ago, 4m ago, 3h ago, 2d ago. */
export function fmtAgo(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 5) return 'just now'
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86_400)}d ago`
}

/** A sum worth showing: nothing under a cent, which would only be noise. */
export function fmtCost(usd: number): string {
  if (usd < 0.005) return ''
  return usd < 1 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(usd < 100 ? 2 : 0)}`
}

/** claude-haiku-5-5 → Haiku 5.5; claude-3-5-sonnet-20241022 → Sonnet 3.5. */
export function fmtModel(id?: string): string {
  if (!id) return ''
  const bare = id.replace(/^claude-/, '').replace(/-\d{8}$/, '').replace(/\[.*\]$/, '')
  const family = /(opus|sonnet|haiku|fable|mythos)/.exec(bare)?.[1]
  if (!family) return bare
  const nums = bare.replace(family, '').split('-').filter(p => /^\d+$/.test(p))
  const version = nums.slice(0, 2).join('.')
  return `${family[0]!.toUpperCase()}${family.slice(1)}${version ? ` ${version}` : ''}`
}

/** An effort as it reads beside a model: `high`, or a thinking budget as `8k budget`. */
export function fmtEffort(effort?: string | number): string {
  if (effort === undefined || effort === '') return ''
  if (typeof effort === 'number') return `${effort >= 1000 ? `${Math.round(effort / 1000)}k` : effort} budget`
  return effort
}

/** Model and effort as one item: `Opus 5.5 high`; either alone when the other is missing. */
export const fmtModelEffort = (model?: string, effort?: string | number): string =>
  [fmtModel(model), fmtEffort(effort)].filter(Boolean).join(' ')

/** mcp__ccd_turn__wrap_up → wrap_up; Bash stays Bash. */
export function fmtTool(name: string): string {
  if (name.startsWith('mcp__')) {
    const parts = name.split('__')
    return parts[parts.length - 1] || name
  }
  return name
}

/** Tool calls that are the engine's plumbing, not work worth a row. */
export const isNoiseTool = (name: string): boolean =>
  name === 'SubagentHandback' || name.endsWith('__update_plan') || name.endsWith('__wrap_up')

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** A day counted from 1970-01-01, as the index stores it: Nov 19, 2026. */
export function fmtDay(day: number, withYear = true): string {
  const d = new Date(Date.UTC(1970, 0, 1 + day))
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}${withYear ? `, ${d.getUTCFullYear()}` : ''}`
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export function fmtWeekday(day: number): string {
  return WEEKDAYS[new Date(Date.UTC(1970, 0, 1 + day)).getUTCDay()]!
}

/** A moment, in the machine's own time zone: Nov 19, 2:52 PM. */
export function fmtMoment(ms: number, withSeconds = false): string {
  const d = new Date(ms)
  const h = d.getHours()
  const time = `${h % 12 === 0 ? 12 : h % 12}:${String(d.getMinutes()).padStart(2, '0')}${
    withSeconds ? `:${String(d.getSeconds()).padStart(2, '0')}` : ''
  } ${h < 12 ? 'AM' : 'PM'}`
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${time}`
}

/** The time of day alone, in the machine's own time zone: 2:52 PM. */
export function fmtTime(ms: number): string {
  const d = new Date(ms)
  const h = d.getHours()
  return `${h % 12 === 0 ? 12 : h % 12}:${String(d.getMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
}

/** A list's day heading: Today, Yesterday, else Tue, Nov 24 (with the year when it is not this one's). */
export function fmtDayHeading(day: number, today: number): string {
  if (day === today) return 'Today'
  if (day === today - 1) return 'Yesterday'
  const year = (d: number) => new Date(Date.UTC(1970, 0, 1 + d)).getUTCFullYear()
  return `${fmtWeekday(day)}, ${fmtDay(day, year(day) !== year(today))}`
}

/** The local calendar day of a moment, counted as the index counts days. */
export function dayOf(ms: number): number {
  const d = new Date(ms)
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000)
}

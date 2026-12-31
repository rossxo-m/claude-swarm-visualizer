// What the pane reads from disk: the index of past chats and one chat's
// replay, both written by scripts/index_history.py, and the shapes the
// drawings want from them. Loaded files are kept in module variables, which a
// reload drops and the next draw reads again.

import type { ToolKind } from './graph'
import type { EngineInterface } from 'claude-code'

import type { Activity } from '../types'

import { dayOf, parseTidy } from './format'
import { PALETTE, OTHER_COLOR, colorKeyOf, colorOfAgentKey, MAIN_COLOR } from './graph'
import { GOLD, pack } from './layout'

/** One bar of a chat's timeline. */
export type Lane = {
  label: string
  start: number
  end: number
  color: string
  /** Moments of its tool calls. */
  ticks: readonly number[]
}

export type SessionRow = {
  id: string
  title: string
  project: string
  start: number
  end: number
  agents: number
  tools: number
  out: number
  kinds: Record<string, number>
  models: string[]
  /** Per local day: [day, tool calls, agents started]. */
  act: [number, number, number][]
  /** The chat that started this one. */
  parent?: string
  /** The chat this one was forked from. */
  fork?: string
  /** Chats this one sent messages to, and how many. */
  msgs?: [string, number][]
  /** Which tool the chat ran in; an index from before Codex was read has none. */
  tool?: ToolKind
  /** The machine it ran on, and the account it ran under (the desktop app's, else the folder it was found in). */
  host?: string
  account?: string
  /** The desktop app's sidebar section it sits in; one name across accounts. */
  section?: string
  /** Pinned in the desktop app's sidebar. */
  pinned?: boolean
  /** The desktop app's last word on it: archived, completed, blocked, review_ready. */
  state?: string
  /** What it waits on from the person, when blocked. */
  needs?: string
  /** A side chat the desktop app started beside another. */
  side?: boolean
  /** How many chats up the chats that started or forked it go, and the one at the top. */
  depth?: number
  root?: string
  /** The earlier chat whose work this one picks up, and, when that ran on another account or tool, which. */
  cont?: string
  contAccount?: string
}

/** One machine the index was gathered from, and how the last pull went. */
export type HostNote = { name: string; ok: boolean; at?: number; sessions?: number; error?: string; late?: number }

export type Scope = { tool: 'all' | ToolKind; host: string; account?: string; section?: string }

export type Sources = {
  claude: number
  codex: number
  antigravity: number
  cursor: number
  hosts: [string, number][]
  /** Accounts as tool:account, and sidebar sections, busiest first. */
  accounts: [string, number][]
  sections: [string, number][]
}

/** A chat's account as the scope names it: its tool and account. */
export const accountOf = (r: { tool?: string; account?: string }): string => `${toolOf(r)}:${r.account ?? 'default'}`

/** Some tool ran under more than one account: only then do accounts say anything the tool does not. */
export const hasManyAccounts = (s: Sources | undefined): boolean =>
  !!s && s.accounts.length > new Set(s.accounts.map(a => a[0].slice(0, a[0].indexOf(':')))).size

export const TOOL_KINDS: readonly ToolKind[] = ['claude', 'codex', 'antigravity', 'cursor']

/** Which tool a chat ran in; an index from before Codex was read says none: Claude. */
export const toolOf = (r: { tool?: string }): ToolKind =>
  r.tool === 'codex' || r.tool === 'antigravity' || r.tool === 'cursor' ? r.tool : 'claude'

let scoped: { from: SessionRow[]; key: string; rows: SessionRow[] } | undefined
let counted: { from: SessionRow[]; sources: Sources } | undefined

/** The chats of one tool or one machine. The same list comes back for the same ask. */
export function scopeRows(rows: SessionRow[], scope: Scope): SessionRow[] {
  const account = scope.account ?? ''
  const section = scope.section ?? ''
  if (scope.tool === 'all' && scope.host === '' && account === '' && section === '') return rows
  const key = `${scope.tool}|${scope.host}|${account}|${section}`
  if (scoped && scoped.from === rows && scoped.key === key) return scoped.rows
  const kept = rows.filter(
    r =>
      (scope.tool === 'all' || toolOf(r) === scope.tool) &&
      (scope.host === '' || r.host === scope.host) &&
      (account === '' || accountOf(r) === account) &&
      (section === '' || (r.section ?? '') === section),
  )
  scoped = { from: rows, key, rows: kept }
  return kept
}

/** How many chats each tool and each machine has. */
export function sourcesOf(rows: SessionRow[]): Sources {
  if (counted && counted.from === rows) return counted.sources
  const hosts = new Map<string, number>()
  const accounts = new Map<string, number>()
  const sections = new Map<string, number>()
  const add = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1)
  const n = { claude: 0, codex: 0, antigravity: 0, cursor: 0 }
  for (const r of rows) {
    n[toolOf(r)]++
    if (r.host) add(hosts, r.host)
    add(accounts, accountOf(r))
    if (r.section) add(sections, r.section)
  }
  const busiest = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const sources = { ...n, hosts: busiest(hosts), accounts: busiest(accounts), sections: busiest(sections) }
  counted = { from: rows, sources }
  return sources
}

export type ReplayAgent = {
  id: string
  parent: number
  type: string
  desc: string
  model: string
  /** Reasoning effort: what its requests last carried, else what it was set to. An older index has none. */
  effort?: string | number
  start: number
  end: number
  tools: number
  out: number
  ctx: number
  /**
   * How it ended: completed, failed, killed or unknown for a Claude agent; a
   * Codex agent's latest turn (interrupted and running too), or closed by its
   * coordinator. Absent where the tool never says, and in an older index.
   */
  status?: string
}

/**
 * [ms from the chat's start, agent index, tool, a few words on it, the folder
 * it worked in as seen from the chat's own folder ('.' is that folder itself)].
 * An index written before folders were recorded has no fifth part.
 */
export type ReplayEvent = [number, number, string, string, string?]

export type Replay = {
  id: string
  title: string
  project: string
  cwd: string
  start: number
  end: number
  agents: ReplayAgent[]
  events: ReplayEvent[]
  prompts: number[]
  totalEvents: number
  /** Messages sent to other chats: [ms, sending agent, the other chat]. */
  links?: [number, number, string][]
  /** In a replay of several chats: which agent stands for each chat. */
  chats?: { agent: number; id: string; title: string }[]
  /** The tool the chat ran in. */
  tool?: string
  /** What came in and went out: [ms, 0 in / 1 out, kind, label, times]. An older index has none. */
  io?: [number, number, string, string, number?][]
}

/** A replay with its idle gaps squeezed, ready to draw at any playhead. */
export type Prepared = {
  replay: Replay
  /** Compressed length in ms. */
  duration: number
  /** Real ms and the compressed ms each maps to, both ascending. */
  real: number[]
  comp: number[]
  /** Per agent: compressed start and end. */
  spans: { start: number; end: number }[]
  /** Per event: compressed time. */
  eventAt: number[]
  prompts: number[]
  rows: Lane[][]
  /** Messages between chats that are both in this replay, in compressed time. */
  messages: { at: number; from: number; to: number }[]
}

const GAP_CAP_MS = 2500
/** Agent rows a timeline has at most, under the main loop's: enough for the busiest chats' peak. */
export const MAX_ROWS = 60
/** Agent rows a timeline may use whatever its peak, as it always could. */
const MIN_ROWS = 21

let home: string | undefined
/**
 * The index on disk. `isPartial`: a one-chat run wrote it with no full run of
 * its version behind it. `kept`: how many replays of chats no longer found were
 * not removed, and why. `missed`: what the last run could not read.
 */
type LoadedIndex = {
  generatedAt: number
  rows: SessionRow[]
  hosts: HostNote[]
  isPartial: boolean
  kept?: string
  missed?: string
}
let index: LoadedIndex | undefined
let kin: Kin | undefined
const replays = new Map<string, Prepared>()
let historyModel: HistoryModel | undefined

export async function dataDir($: EngineInterface): Promise<string> {
  // Windows has no HOME; fall back to USERPROFILE (forward slashes work there too).
  if (home === undefined) {
    home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || ''
    home = home.replace(/\\/g, '/')
  }
  return `${home}/.claude/swarm-visualizer`
}

async function readAll($: EngineInterface, path: string): Promise<string | undefined> {
  if (!(await $.fs.exists(path))) return undefined
  const CHUNK = 4 * 1024 * 1024
  let text = ''
  // The indexer writes ASCII, so a range never cuts a character.
  for (let offset = 0; offset < 64 * CHUNK; offset += CHUNK) {
    const part = await $.fs.read(path, { offset, length: CHUNK })
    text += part
    if (part.length < CHUNK) break
  }
  return text
}

export function dropIndex(): void {
  index = undefined
  kin = undefined
  historyModel = undefined
  replays.clear()
}

export async function loadIndex(
  $: EngineInterface,
): Promise<LoadedIndex | undefined> {
  if (index) return index
  try {
    const text = await readAll($, `${await dataDir($)}/sessions.json`)
    if (text === undefined) return undefined
    const parsed = parseTidy(text) as {
      generatedAt?: number
      sessions?: SessionRow[]
      hosts?: HostNote[]
      partial?: boolean
      kept?: string
      missed?: string
    }
    if (!Array.isArray(parsed.sessions)) return undefined
    index = {
      generatedAt: parsed.generatedAt ?? 0,
      rows: parsed.sessions,
      hosts: Array.isArray(parsed.hosts) ? parsed.hosts : [],
      isPartial: parsed.partial === true,
      ...(typeof parsed.kept === 'string' ? { kept: parsed.kept } : {}),
      ...(typeof parsed.missed === 'string' ? { missed: parsed.missed } : {}),
    }
    kin = undefined
    historyModel = undefined
    return index
  } catch {
    return undefined
  }
}

/** Runs the indexer; resolves what it printed, or why it failed. */
// Windows often has only `python` or the `py` launcher, and its `python3` may
// be a stand-in that says to visit the Store.
const PYTHONS = [['python3'], ['python'], ['py', '-3']]
// That stand-in, or a Python 2, which has no -I.
const NOT_THIS_RE = /was not found|unknown option: -I/i
const MISSING_RE = /ENOENT|not found|no such file|cannot find|not recognized/i

/** Runs a script with the first Python there is; undefined when there is none. */
async function runPython($: EngineInterface, argv: string[]) {
  for (const python of PYTHONS) {
    try {
      const ran = await $.process.run([...python, ...argv], { timeoutMs: 590_000 })
      const isMissing = ran.exitCode === 127 || ran.exitCode === 9009 || (ran.exitCode !== 0 && NOT_THIS_RE.test(ran.stderr))
      if (!isMissing) return ran
    } catch (err) {
      if (!(err instanceof Error && MISSING_RE.test(err.message))) throw err
    }
  }
  return undefined
}

export async function runIndexer(
  $: EngineInterface,
  sessionId?: string,
): Promise<{ isOk: true; sessions: number } | { isOk: false; note: string }> {
  const argv = ['-I', `${$.plugin.root}/scripts/index_history.py`]
  if (sessionId) argv.push('--session', sessionId)
  try {
    const ran = await runPython($, argv)
    if (!ran) return { isOk: false, note: 'Python 3 was not found' }
    if (ran.exitCode !== 0) {
      const said = (ran.stderr || ran.stdout).trim().split('\n').pop()?.slice(0, 160)
      return { isOk: false, note: said || `it stopped without a word (exit ${ran.exitCode})` }
    }
    const last = ran.stdout.trim().split('\n').pop() ?? '{}'
    const out = JSON.parse(last) as { sessions?: number }
    dropIndex()
    return { isOk: true, sessions: out.sessions ?? 0 }
  } catch (err) {
    return { isOk: false, note: (err instanceof Error && err.message.slice(0, 160)) || 'Python could not be run' }
  }
}

// ---- one chat -------------------------------------------------------------

/** A replay with its gaps squeezed and its timeline packed into rows. */
export function prepare(replay: Replay): Prepared {
  const moments = new Set<number>([0, Math.max(0, replay.end - replay.start)])
  for (const a of replay.agents) {
    moments.add(a.start)
    moments.add(a.end)
  }
  for (const e of replay.events) moments.add(e[0])
  for (const p of replay.prompts) moments.add(p)
  const real = [...moments].sort((a, b) => a - b)
  const comp: number[] = [0]
  for (let i = 1; i < real.length; i++) {
    comp.push(comp[i - 1]! + Math.min(GAP_CAP_MS, real[i]! - real[i - 1]!))
  }
  const at = new Map<number, number>()
  real.forEach((r, i) => at.set(r, comp[i]!))
  const c = (r: number) => at.get(r) ?? 0
  const spans = replay.agents.map(a => ({ start: c(a.start), end: Math.max(c(a.end), c(a.start) + 400) }))
  spans[0] = { start: 0, end: comp[comp.length - 1] ?? 0 }
  const eventAt = replay.events.map(e => c(e[0]))
  const duration = Math.max(1000, comp[comp.length - 1] ?? 0)

  // Ticks per agent, then rows: the main loop alone on the first, the agents
  // packed under it so bars on one row do not overlap while rows last.
  const ticks: number[][] = replay.agents.map(() => [])
  replay.events.forEach((e, i) => ticks[e[1]]?.push(eventAt[i]!))
  const lanes: Lane[] = replay.agents.map((a, i) => ({
    label: i === 0 ? 'Main conversation' : `${a.type}: ${a.desc}`,
    start: spans[i]!.start,
    end: spans[i]!.end,
    color: i === 0 ? MAIN_COLOR : colorOfAgentKey(colorKeyOf(a)),
    ticks: ticks[i]!,
  }))
  const rows: Lane[][] = [[lanes[0]!]]
  const rowEnd: number[] = [Number.POSITIVE_INFINITY]
  const pad = duration * 0.004
  // Packed in start order, first free row wins: as many rows as the most
  // agents running at once. A merged family lists its chats one after another,
  // so agent order is not start order.
  const byStart = lanes.map((_, i) => i).slice(1)
  byStart.sort((a, b) => lanes[a]!.start - lanes[b]!.start || a - b)
  // Rows for the most agents at once, never fewer than a plot used to hold:
  // the gap kept between bars must not add rows of its own. Past that, a lane
  // shares the row that freed first, which with this many rows is always free.
  const rowCap = Math.max(MIN_ROWS, Math.min(MAX_ROWS, peakOf(byStart.map(i => lanes[i]!))))
  for (const i of byStart) {
    const lane = lanes[i]!
    let best = -1
    for (let r = 1; r < rows.length; r++) {
      if (rowEnd[r]! + pad <= lane.start) {
        best = r
        break
      }
    }
    if (best === -1) {
      if (rows.length - 1 < rowCap) {
        rows.push([])
        rowEnd.push(0)
        best = rows.length - 1
      } else {
        // Out of rows: share the one that frees up first.
        best = 1
        for (let r = 2; r < rows.length; r++) if (rowEnd[r]! < rowEnd[best]!) best = r
      }
    }
    rows[best]!.push(lane)
    rowEnd[best] = Math.max(rowEnd[best]!, lane.end)
  }
  const chatAt = new Map((replay.chats ?? []).map(chat => [chat.id, chat.agent]))
  const messages: Prepared['messages'] = []
  for (const [ms, from, other] of replay.links ?? []) {
    const to = chatAt.get(other)
    if (to === undefined || to === from || !replay.agents[from]) continue
    // A link's moment is one of its sender's tool calls, so it is on the map.
    messages.push({ at: at.get(ms) ?? realToComp(real, comp, ms), from, to })
  }
  return { replay, duration, real, comp, spans, eventAt, prompts: replay.prompts.map(c), rows, messages }
}

/** The most lanes running at once, of lanes sorted by start. */
function peakOf(lanes: Lane[]): number {
  const ends = lanes.map(l => l.end).sort((a, b) => a - b)
  let peak = 0
  let ended = 0
  lanes.forEach((lane, i) => {
    while (ends[ended]! <= lane.start) ended++
    peak = Math.max(peak, i + 1 - ended)
  })
  return peak
}

function realToComp(real: number[], comp: number[], ms: number): number {
  let lo = 0
  let hi = real.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (real[mid]! <= ms) lo = mid
    else hi = mid - 1
  }
  return (comp[lo] ?? 0) + Math.min(GAP_CAP_MS, Math.max(0, ms - (real[lo] ?? 0)))
}

/** The real ms (from the chat's start) a compressed playhead stands at. */
export function realAt(p: Prepared, t: number): number {
  const { comp, real } = p
  let lo = 0
  let hi = comp.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (comp[mid]! <= t) lo = mid
    else hi = mid - 1
  }
  return (real[lo] ?? 0) + Math.max(0, t - (comp[lo] ?? 0))
}

/** How many events lie at or before a compressed time. */
export function eventsUpTo(p: Prepared, t: number): number {
  let lo = 0
  let hi = p.eventAt.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (p.eventAt[mid]! <= t) lo = mid + 1
    else hi = mid
  }
  return lo
}

async function readReplay($: EngineInterface, id: string): Promise<Replay | undefined> {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return undefined
  try {
    const text = await readAll($, `${await dataDir($)}/replay/${id}.json`)
    if (text === undefined) return undefined
    const replay = parseTidy(text) as Replay
    if (!Array.isArray(replay.agents) || replay.agents.length === 0) return undefined
    if (replay.tool === undefined) replay.tool = index?.rows.find(r => r.id === id)?.tool
    return replay
  } catch {
    return undefined
  }
}

function keep(key: string, prepared: Prepared): Prepared {
  if (replays.size >= 4) replays.delete(replays.keys().next().value as string)
  replays.set(key, prepared)
  return prepared
}

/** One chat's replay; with `isFamily`, the chats it started play in it too. */
export async function loadReplay(
  $: EngineInterface,
  id: string,
  isFamily = false,
): Promise<Prepared | undefined> {
  const key = isFamily ? `${id}+` : id
  const hit = replays.get(key)
  if (hit) return hit
  const root = await readReplay($, id)
  if (!root) return undefined
  if (!isFamily) return keep(key, prepare(root))
  const loaded = await loadIndex($)
  const family = loaded ? familyOf(loaded.rows, id) : []
  const parts: { replay: Replay; parentId: string }[] = []
  for (const member of family) {
    const replay = await readReplay($, member.id)
    if (replay) parts.push({ replay, parentId: member.parent })
  }
  return keep(key, prepare(merge(root, parts)))
}

// ---- chats that started other chats ---------------------------------------

export type Kin = {
  rowOf: Map<string, SessionRow>
  /** Chats each chat started, oldest first. */
  kids: Map<string, string[]>
  /** Chats each chat exchanged messages with, either way, and how many. */
  peers: Map<string, Map<string, number>>
  /** Chats that pick up each chat's work, oldest first. */
  next: Map<string, string[]>
}

export function kinOf(rows: SessionRow[]): Kin {
  if (kin && index?.rows === rows) return kin
  const rowOf = new Map(rows.map(r => [r.id, r]))
  const kids = new Map<string, string[]>()
  const peers = new Map<string, Map<string, number>>()
  const next = new Map<string, string[]>()
  const peer = (a: string, b: string, n: number) => {
    const mine = peers.get(a) ?? new Map<string, number>()
    mine.set(b, (mine.get(b) ?? 0) + n)
    peers.set(a, mine)
  }
  for (const r of [...rows].sort((a, b) => a.start - b.start)) {
    if (r.parent && rowOf.has(r.parent)) kids.set(r.parent, [...(kids.get(r.parent) ?? []), r.id])
    if (r.cont && rowOf.has(r.cont)) next.set(r.cont, [...(next.get(r.cont) ?? []), r.id])
    for (const [other, n] of r.msgs ?? []) {
      if (!rowOf.has(other)) continue
      peer(r.id, other, n)
      peer(other, r.id, n)
    }
  }
  const made: Kin = { rowOf, kids, peers, next }
  if (index?.rows === rows) kin = made
  return made
}

const FAMILY_MAX = 80

/** Every chat started from this one, however deep, parents before children. */
export function familyOf(rows: SessionRow[], id: string): { id: string; parent: string }[] {
  const { kids } = kinOf(rows)
  const out: { id: string; parent: string }[] = []
  const seen = new Set([id])
  const queue = [id]
  while (queue.length > 0 && out.length < FAMILY_MAX) {
    const at = queue.shift()!
    for (const kid of kids.get(at) ?? []) {
      if (seen.has(kid) || out.length >= FAMILY_MAX) continue
      seen.add(kid)
      out.push({ id: kid, parent: at })
      queue.push(kid)
    }
  }
  return out
}

/** How many agents a chat and every chat started from it ran, and how many chats. */
export function familySize(rows: SessionRow[], id: string): { chats: number; agents: number } {
  const { rowOf } = kinOf(rows)
  const family = familyOf(rows, id)
  return {
    chats: family.length,
    agents: family.reduce((n, m) => n + (rowOf.get(m.id)?.agents ?? 0), rowOf.get(id)?.agents ?? 0),
  }
}

const MAX_EVENTS = 6000

/** One replay out of a chat and the chats started from it, on one clock. */
function merge(root: Replay, parts: { replay: Replay; parentId: string }[]): Replay {
  const agents = root.agents.map(a => ({ ...a }))
  let events = root.events.slice()
  const links = (root.links ?? []).slice()
  const chats = [{ agent: 0, id: root.id, title: root.title }]
  const mainOf = new Map<string, number>([[root.id, 0]])
  let end = root.end
  let totalEvents = root.totalEvents
  for (const { replay, parentId } of parts) {
    const off = Math.max(0, replay.start - root.start)
    const base = agents.length
    const under = mainOf.get(parentId) ?? 0
    replay.agents.forEach((a, i) => {
      agents.push({
        ...a,
        id: `${replay.id}:${a.id}`,
        parent: i === 0 ? under : base + Math.max(0, a.parent),
        type: i === 0 ? 'chat' : a.type,
        desc: i === 0 ? replay.title : a.desc,
        status: i === 0 ? (a.status ?? 'ended') : a.status,
        start: a.start + off,
        end: a.end + off,
      })
    })
    mainOf.set(replay.id, base)
    chats.push({ agent: base, id: replay.id, title: replay.title })
    // A started chat's own folder is named, unless it is the first chat's too.
    const own = replay.project && replay.project !== root.project ? replay.project : '.'
    for (const e of replay.events) events.push([e[0] + off, base + e[1], e[2], e[3], e[4] === '.' ? own : e[4]])
    for (const l of replay.links ?? []) links.push([l[0] + off, base + l[1], l[2]])
    end = Math.max(end, replay.end)
    totalEvents += replay.totalEvents
  }
  events.sort((a, b) => a[0] - b[0])
  if (events.length > MAX_EVENTS) {
    const step = events.length / MAX_EVENTS
    events = Array.from({ length: MAX_EVENTS }, (_, i) => events[Math.floor(i * step)]!)
  }
  links.sort((a, b) => a[0] - b[0])
  return { ...root, end, agents, events, links, chats, totalEvents }
}

export function forgetReplay(id: string): void {
  replays.delete(id)
  replays.delete(`${id}+`)
}

// ---- all of history -------------------------------------------------------

export type HistoryDay = {
  /** Indexes into `rows` of the chats active that day, busiest first. */
  sessions: { row: number; tools: number; agents: number }[]
  tools: number
  agents: number
}

/** A project folder: a disc that fills with its chats as they arrive. */
export type Folder = {
  name: string
  color: string
  x: number
  y: number
  /** Its radius once every chat has landed. */
  radius: number
  /** Its chats, in the order they arrived. */
  rows: number[]
  /** Big enough to carry its name on the picture. */
  isNamed: boolean
  /** One of the biggest: its name is written larger. */
  isMajor?: boolean
  /** A desktop sidebar section, not a project folder. */
  isSection?: boolean
}

/**
 * A folder's colour: the ten palette hues for the busiest, then hues spread
 * round the wheel so no two neighbours in rank share one. Chats with no folder
 * stay grey, and a home folder gets a dashed rim in the drawing.
 */
export function folderColor(key: string, rank: number): string {
  if (key === 'no folder') return OTHER_COLOR
  if (rank < PALETTE.length) return PALETTE[rank]!
  const hue = Math.round((rank * 137.508) % 360)
  return `hsl(${hue} 62% 62%)`
}

export const isHomeFolder = (name: string): boolean => /^Home \(/.test(name)

/** What a disc on the history map stands for: a project folder, or a desktop sidebar section. */
export type HistoryGroup = 'folder' | 'section'

/**
 * The disc a chat lands in: its sidebar section when grouped by section and
 * it has one, else its project folder. Most chats sit in no section (only the
 * desktop app has them), so those keep their folder rather than pile into one
 * grey disc. The key keeps a section apart from a folder of the same name.
 */
const groupOf = (r: SessionRow, by: HistoryGroup): { key: string; name: string; isSection: boolean } =>
  by === 'section' && r.section
    ? { key: `s:${r.section.toLowerCase()}`, name: r.section, isSection: true }
    : { key: r.project.toLowerCase(), name: r.project, isSection: false }

export type HistoryModel = {
  rows: SessionRow[]
  by: HistoryGroup
  firstDay: number
  days: HistoryDay[]
  folders: Folder[]
  /** Per row: its folder. */
  folderOf: number[]
  /** Per row: when it arrived, in days from the first day. */
  at: number[]
  /** Per row: where its dot sits in its folder, and the folder's radius once it has. */
  dot: { x: number; y: number; r: number; grow: number }[]
  /** Rows in the order they arrived. */
  order: number[]
  /** Chats tied to each other: one started or forked the other, or they exchanged messages. */
  links: { a: number; b: number; at: number; kind: 'started' | 'forked' | 'messaged' | 'continued' }[]
  /** Running totals at the end of each day. */
  totals: { chats: number; agents: number; tools: number }[]
  marks: { day: number; text: string }[]
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const NAMED_FOLDERS = 12
/** Message ties drawn on the map: the busiest pairs. Started and forked ties are all drawn. */
const MAX_MESSAGE_TIES = 300

/** A chat's dot: larger the more agents it ran. */
export const dotRadius = (agents: number): number =>
  agents <= 0 ? 0.36 : agents <= 5 ? 0.52 : agents <= 30 ? 0.72 : 0.95

/** Days a calendar covers at most: five years. A picture of more is too big to draw. */
export const MAX_DAYS = 1830

/**
 * The first and last day to show of a history longer than that: the five years
 * up to its newest day. A day still to come is a wrong clock's (tomorrow may be
 * another time zone's), and only counts when there is no other. A chat dated
 * outside the span stands on its first or last day.
 */
function spanOf(rows: readonly SessionRow[], first: number, last: number, now: number): [number, number] {
  const today = dayOf(now) + 1
  let newest = Number.NEGATIVE_INFINITY
  for (const r of rows) for (const a of r.act ?? []) if (a[0] <= today) newest = Math.max(newest, a[0])
  const end = Number.isFinite(newest) ? newest : last
  return [Math.max(first, end - MAX_DAYS + 1), end]
}

export function buildHistory(rows: SessionRow[], by: HistoryGroup = 'folder', now = Date.now()): HistoryModel | undefined {
  if (historyModel && historyModel.rows === rows && historyModel.by === by) return historyModel
  let first = Number.POSITIVE_INFINITY
  let last = Number.NEGATIVE_INFINITY
  for (const r of rows) {
    for (const a of r.act ?? []) {
      first = Math.min(first, a[0])
      last = Math.max(last, a[0])
    }
  }
  if (!Number.isFinite(first)) return undefined
  if (last - first >= MAX_DAYS) [first, last] = spanOf(rows, first, last, now)
  const count = last - first + 1

  // When each chat arrived: its local day, and how far into that day.
  const at = rows.map(r => {
    const d = new Date(r.start)
    const into = (d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()) / 86_400
    return Math.max(0, Math.min(count - 0.001, dayOf(r.start) - first + into))
  })
  const order = rows.map((_, i) => i).sort((a, b) => at[a]! - at[b]! || a - b)

  // Folders: every project (or sidebar section), the busiest ten in a colour
  // of their own. One project is one folder however each machine spells its name.
  const weight = new Map<string, number>()
  const spelled = new Map<string, Map<string, number>>()
  for (const r of rows) {
    const { key, name } = groupOf(r, by)
    weight.set(key, (weight.get(key) ?? 0) + r.tools + r.agents * 20 + 1)
    const names = spelled.get(key) ?? new Map<string, number>()
    names.set(name, (names.get(name) ?? 0) + 1)
    spelled.set(key, names)
  }
  // Ties go by name, as in ControlCenter's map, so both give a folder the same hue.
  const ranked = [...weight.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(e => e[0])
  const folderIndex = new Map(ranked.map((name, i) => [name, i]))
  const folders: Folder[] = ranked.map((key, i) => ({
    name: [...(spelled.get(key) ?? [])].sort((a, b) => b[1] - a[1])[0]?.[0] ?? key,
    color: folderColor(key, i),
    x: 0,
    y: 0,
    radius: 1.3,
    rows: [],
    isNamed: false,
    isSection: key.startsWith('s:'),
  }))
  const folderOf = rows.map(r => folderIndex.get(groupOf(r, by).key) ?? 0)
  for (const row of order) folders[folderOf[row]!]!.rows.push(row)

  // Inside a folder its chats spiral outward in the order they arrived, each
  // taking the room its dot needs, so the disc grows as the folder does.
  const dot: HistoryModel['dot'] = rows.map(() => ({ x: 0, y: 0, r: 0.36, grow: 1.3 }))
  for (const folder of folders) {
    let area = 0
    folder.rows.forEach((row, k) => {
      const r = dotRadius(rows[row]!.agents)
      const own = (2 * r + 0.28) ** 2
      const rad = Math.sqrt(((area + own / 2) * 1.12) / Math.PI)
      area += own
      // The disc never shrinks: a small dot after a large one keeps its rim.
      folder.radius = Math.max(folder.radius, rad + r + 0.55)
      dot[row] = { x: rad * Math.cos(k * GOLD), y: rad * Math.sin(k * GOLD), r, grow: folder.radius }
    })
  }
  // The largest folder at the centre, the rest packed round it, with room
  // above each for its name.
  const bySize = folders.map((_, i) => i).sort((a, b) => folders[b]!.radius - folders[a]!.radius)
  const spots = pack(
    bySize.map(i => folders[i]!.radius),
    2.2,
    2,
  )
  bySize.forEach((f, k) => {
    folders[f]!.x = spots.x[k]!
    folders[f]!.y = spots.y[k]!
    // Every folder carries its name; the drawing makes small ones smaller and
    // moves a name below its disc before it gives one up.
    folders[f]!.isNamed = true
    folders[f]!.isMajor = k < NAMED_FOLDERS
  })

  const days: HistoryDay[] = Array.from({ length: count }, () => ({ sessions: [], tools: 0, agents: 0 }))
  const startedOn: number[] = Array.from({ length: count }, () => 0)
  rows.forEach((r, row) => {
    let isFirst = true
    for (const [day, tools, agents] of r.act ?? []) {
      const d = days[day - first]
      if (!d) {
        if (isFirst) startedOn[day < first ? 0 : count - 1]!++
        isFirst = false
        continue
      }
      d.sessions.push({ row, tools, agents })
      d.tools += tools
      d.agents += agents
      if (isFirst) startedOn[day - first]!++
      isFirst = false
    }
  })
  const totals: HistoryModel['totals'] = []
  let chats = 0
  let agents = 0
  let tools = 0
  days.forEach((d, i) => {
    d.sessions.sort((a, b) => b.agents * 20 + b.tools - (a.agents * 20 + a.tools))
    chats += startedOn[i]!
    agents += d.agents
    tools += d.tools
    totals.push({ chats, agents, tools })
  })
  const marks: HistoryModel['marks'] = []
  // Past two years a month's name has no room: a year's stands at each January.
  const byYear = count > 740
  for (let i = 0; i < count; i++) {
    const date = new Date(Date.UTC(1970, 0, 1 + first + i))
    if (byYear && date.getUTCMonth() !== 0) continue
    if (date.getUTCDate() === 1 || i === 0) {
      const text = byYear ? String(date.getUTCFullYear()) : MONTHS[date.getUTCMonth()]!
      if (marks.length === 0 || i - marks[marks.length - 1]!.day > 6) marks.push({ day: i, text })
      else marks[marks.length - 1] = { day: i, text }
    }
  }

  // Ties between chats, each drawn once both ends have arrived.
  const rowIndex = new Map(rows.map((r, i) => [r.id, i]))
  const links: HistoryModel['links'] = []
  const tied = new Set<string>()
  const pairKey = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`)
  const tie = (a: number, b: number | undefined, kind: HistoryModel['links'][number]['kind']): boolean => {
    if (b === undefined || a === b) return false
    const key = pairKey(a, b)
    if (tied.has(key)) return false
    tied.add(key)
    links.push({ a, b, at: Math.max(at[a]!, at[b]!), kind })
    return true
  }
  // A fork also names the chat it came from as its starter: it is drawn as a
  // fork. A chat started to continue its starter is drawn as a continuation.
  rows.forEach((r, i) => {
    if (r.fork) tie(i, rowIndex.get(r.fork), 'forked')
    if (r.cont) tie(i, rowIndex.get(r.cont), 'continued')
    if (r.parent) tie(i, rowIndex.get(r.parent), 'started')
  })
  // Of the pairs that only exchanged messages, the busiest few hundred, by
  // messages either way. They have a budget of their own, so the started ties
  // never crowd them out.
  const pairs = new Map<string, { a: number; b: number; count: number }>()
  rows.forEach((r, i) => {
    for (const [other, count] of r.msgs ?? []) {
      const b = rowIndex.get(other)
      if (b === undefined || b === i) continue
      const key = pairKey(i, b)
      const pair = pairs.get(key) ?? { a: i, b, count: 0 }
      pair.count += count
      pairs.set(key, pair)
    }
  })
  const wrote = [...pairs.values()].sort((x, y) => y.count - x.count)
  let messaged = 0
  for (const w of wrote) {
    if (messaged >= MAX_MESSAGE_TIES) break
    if (tie(w.a, w.b, 'messaged')) messaged++
  }
  links.sort((a, b) => a.at - b.at)

  historyModel = { rows, by, firstDay: first, days, folders, folderOf, at, dot, order, links, totals, marks }
  return historyModel
}

/** An agent's activity once a call of its begins; `shows`: whether the tool is named on screen. */
export function callBegan(one: Activity = { calls: 0 }, tool: string, shows: boolean): Activity {
  const next = { ...one, calls: one.calls + 1 }
  return shows ? { ...next, open: [...(one.open ?? []), tool], current: tool } : next
}

/** And once one ends: another of its calls may still be running. */
export function callEnded(one: Activity = { calls: 1 }, tool: string, shows: boolean, now: number): Activity {
  if (!shows) return { ...one, lastAt: now }
  const open = [...(one.open ?? [])]
  if (open.includes(tool)) open.splice(open.lastIndexOf(tool), 1)
  return { ...one, open, current: open[open.length - 1], last: tool, lastAt: now }
}

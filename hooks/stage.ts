// The two replays, each as one picture that plays by itself.
//
// A surface draws an Svg as an image, where CSS animation runs. So instead of
// sending a new frame several times a second, the pane sends one picture that
// holds the whole stretch ahead: every agent carries the moment it appears and
// the moment it finishes as animation delays, the view zooms out on keyframes
// as the swarm grows, and the playhead glides along its track. The browser
// plays it at its own frame rate; the pane sends another picture only when the
// person pauses, seeks, changes speed, or a very long stretch needs the next
// part (`replayUntil`, `historyUntil`).
//
// Pure: data in, a string out, no `$`.

import { isHomeFolder, realAt, toolOf } from './data'
import type { Folder, HistoryModel, Prepared } from './data'
import { clip, columns, esc } from './format'
import { historyTies } from './history-ties'
import { dotsPath, shapesPath } from './stage-paths'
import { ACCENT, MAIN_COLOR, TOOL_LOOK, PALETTE, SKIN, SPARK_CSS, claudeSparkSvg, colorKeyOf, colorOfAgentKey, foldGroups, groupLabelSvg, iconOf, onLight, panelSvg, tallyOf, tallyWords, wordOf } from './graph'
import { RING_MAX, TREE, layoutRadial, layoutTree, radialPath, treePath } from './layout'
import {
  ACTION_KINDS,
  FLIGHT_CSS,
  MARK_AGENT,
  MARK_DOT,
  OTHER,
  PAD,
  countedTileSvg,
  flightPath,
  landingX,
  placeGrid,
  spotOf,
  tileSvg,
} from './places'
import type { SwarmLayout } from './layout'

const INK = '#7b818c'
const FONT = 'font-family="ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif"'
const BASE = `${SKIN}${SPARK_CSS}@keyframes go{to{transform:translateX(var(--to))}}@keyframes lab{from{opacity:0}}`
/** The engine takes at most 131072 characters; stay clear of it. */
export const MAX_SOURCE = 126_000

export { dotsPath, pathNums, shapesPath } from './stage-paths'

/** A number as short as it can be written. */
function f(v: number, digits = 2): string {
  const s = v.toFixed(digits)
  const cut = s.includes('.') ? s.replace(/\.?0+$/, '') : s
  return cut === '-0' ? '0' : cut
}


const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

/** How many of `list` (ascending by `key`) lie at or before `at`. */
function countUpTo(list: readonly number[], key: (item: number) => number, at: number): number {
  let lo = 0
  let hi = list.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (key(list[mid]!) <= at) lo = mid + 1
    else hi = mid
  }
  return lo
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** A time of day; with `withDate`, the date before it, for a chat that runs over days. */
function clock(ms: number, withDate = false): string {
  const d = new Date(ms)
  const h = d.getHours()
  const time = `${h % 12 === 0 ? 12 : h % 12}:${String(d.getMinutes()).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
  return withDate ? `${MONTHS[d.getMonth()]} ${d.getDate()} ${time}` : time
}

// ---- one chat -------------------------------------------------------------

/** Where a chat's tool calls went: its folders, the web, other agents. */
type Places = {
  /** Calls to other agents first, then the busiest. */
  names: string[]
  /** Per place: which of its marks it carries (a folder, a globe, an agent…). */
  mark: number[]
  /** Per place: its events' indexes, in time order. */
  rows: number[][]
  /** Per place: the kind most of its calls were. */
  tone: number[]
  /** Per event: its place, or -1 for one drawn another way. */
  of: number[]
  /** Per event: its kind. */
  kind: number[]
}

function placesOf(p: Prepared): Places {
  const root = p.replay.project && p.replay.project !== 'No folder' ? p.replay.project : 'Chat folder'
  const found = new Map<string, { mark: number; rows: number[]; kinds: number[] }>()
  const key: (string | undefined)[] = []
  const kind: number[] = []
  p.replay.events.forEach((e, i) => {
    const spot = spotOf(e[2], e[4] ?? '', root)
    kind.push(spot?.kind ?? OTHER)
    key.push(spot?.name)
    if (!spot) return
    let place = found.get(spot.name)
    if (!place) {
      place = { mark: spot.mark, rows: [], kinds: ACTION_KINDS.map(() => 0) }
      found.set(spot.name, place)
    }
    place.rows.push(i)
    place.kinds[spot.kind] = place.kinds[spot.kind]! + 1
  })
  // Another agent's tile is never among those that did not fit.
  const first = (name: string) => (found.get(name)!.mark === MARK_AGENT ? 0 : 1)
  const names = [...found.keys()].sort(
    (a, b) => first(a) - first(b) || found.get(b)!.rows.length - found.get(a)!.rows.length,
  )
  const at = new Map(names.map((name, i) => [name, i]))
  return {
    names,
    mark: names.map(name => found.get(name)!.mark),
    rows: names.map(name => found.get(name)!.rows),
    tone: names.map(name => {
      const kinds = found.get(name)!.kinds
      return kinds.indexOf(Math.max(...kinds))
    }),
    of: key.map(name => (name === undefined ? -1 : at.get(name)!)),
    kind,
  }
}

type Stage = {
  layout: SwarmLayout
  /** Agents (never the main loop) in the order they started. */
  order: number[]
  types: string[]
  typeOf: number[]
  parent: number[]
  places: Places
}

const stages = new WeakMap<Prepared, Stage>()

/**
 * The group an agent of a crowd belongs to: the chat that started it, when a
 * chat did; else the place most of its calls went; else its type.
 */
function groupKeys(p: Prepared, parent: readonly number[], places: Places): string[] {
  const agents = p.replay.agents
  const n = agents.length
  const most: Map<number, number>[] = Array.from({ length: n }, () => new Map())
  p.replay.events.forEach((e, k) => {
    const place = places.of[k]!
    if (place < 0 || e[1] <= 0 || e[1] >= n) return
    most[e[1]]!.set(place, (most[e[1]]!.get(place) ?? 0) + 1)
  })
  const hubOf = (i: number): number => {
    let at = i
    for (let hops = 0; hops < 64 && at > 0; hops++) {
      if (agents[at]!.type === 'chat') return at
      at = parent[at] ?? 0
    }
    return 0
  }
  return agents.map((a, i) => {
    if (i === 0) return ''
    const hub = hubOf(i)
    if (hub > 0) return clip(agents[hub]!.desc || 'Started chat', 28)
    let best = -1
    let top = 0
    for (const [place, calls] of most[i]!) {
      if (calls > top) {
        top = calls
        best = place
      }
    }
    return best >= 0 ? places.names[best]! : a.type || 'agent'
  })
}

function stageOf(p: Prepared): Stage {
  const hit = stages.get(p)
  if (hit) return hit
  const agents = p.replay.agents
  const n = agents.length
  const parent = agents.map((a, i) => (a.parent > 0 && a.parent < n && a.parent !== i ? a.parent : 0))
  const starts = p.spans.map(s => s.start)
  const places = placesOf(p)
  let layout: SwarmLayout
  if (n - 1 <= RING_MAX) {
    // A missing reading is no reading, never zero tokens.
    layout = layoutTree(parent, starts, agents.map(a => (a.ctx > 0 ? a.ctx : undefined)))
  } else {
    const { groupOf, names } = foldGroups(groupKeys(p, parent, places))
    layout = layoutRadial(groupOf, names, starts)
  }
  const order = agents
    .map((_, i) => i)
    .slice(1)
    .sort((a, b) => p.spans[a]!.start - p.spans[b]!.start || a - b)
  const types: string[] = []
  const typeOf = agents.map(a => {
    const key = colorKeyOf(a)
    let k = types.indexOf(key)
    if (k < 0) {
      k = types.length
      types.push(key)
    }
    return k
  })
  const made: Stage = { layout, order, types, typeOf, parent, places }
  stages.set(p, made)
  return made
}

/** Agents yet to start that one picture carries at most; past them, the next picture. */
const FUTURE_AGENTS = 500
/** The fewest it carries, however crowded the picture, so pictures do not come too often. */
const FUTURE_MIN = 60
/** Characters a crowd's agent costs while it plays: its node, its timings, now and then a link. */
const CROWD_LIVE = 135
/** Characters every crowd agent costs whatever it is doing: its dot or ghost, and its timeline bar. */
const CROWD_STILL = 36
/** Characters a crowd's picture spends before any agent: styles, group names, places, the clock. */
const CROWD_BASE = 15_000

/**
 * Agents yet to start one picture at `t` carries. A crowd's take what room is
 * left once its running agents are drawn, half of it: the other half is for
 * the tool-call streaks, which a crowd of new nodes would otherwise starve.
 */
export function futureAgents(p: Prepared, t: number): number {
  const st = stageOf(p)
  if (st.layout.isRing) return FUTURE_AGENTS
  let running = 0
  for (const i of st.order) {
    const sp = p.spans[i]!
    if (sp.start > t) break
    if (sp.end > t) running++
  }
  const left = MAX_SOURCE - CROWD_BASE - st.order.length * CROWD_STILL - running * CROWD_LIVE
  return clamp(Math.floor(left / 2 / CROWD_LIVE), FUTURE_MIN, FUTURE_AGENTS)
}

/** The moment a picture drawn at `t` runs out: the pane then sends the next. */

/** A diamond (Antigravity) or a triangle (Cursor) the size of a dot of radius r, as path data. */
function shapePath(kind: 'antigravity' | 'cursor', x: number, y: number, r: number): string {
  const a = r * 1.25
  return kind === 'antigravity'
    ? `M${f(x, 1)} ${f(y - a, 1)}L${f(x + a, 1)} ${f(y, 1)}L${f(x, 1)} ${f(y + a, 1)}L${f(x - a, 1)} ${f(y, 1)}Z`
    : `M${f(x, 1)} ${f(y - a, 1)}L${f(x + a * 0.95, 1)} ${f(y + a * 0.7, 1)}L${f(x - a * 0.95, 1)} ${f(y + a * 0.7, 1)}Z`
}

export function replayUntil(p: Prepared, t: number): number {
  const st = stageOf(p)
  const started = countUpTo(st.order, i => p.spans[i]!.start, t)
  const last = st.order[started + futureAgents(p, t)]
  return last === undefined ? p.duration : Math.min(p.duration, p.spans[last]!.start)
}

/** Pixels per world unit for a tree of rows, at most. */
const RING_SCALE = 12.5

/** How tall the swarm part of a chat's picture should be at this width. */
export function replayStageHeight(p: Prepared, width: number): number {
  const L = stageOf(p).layout
  if (L.isRing) return Math.round(clamp(2 * L.halfH * RING_SCALE + 30, 120, 470))
  return Math.round(clamp(width * 0.82, 280, 470))
}

/** The places a chat's tool calls went, busiest first, for a caption. */
export function replayPlaces(p: Prepared): { name: string; calls: number }[] {
  const places = stageOf(p).places
  return places.names.map((name, i) => ({ name, calls: places.rows[i]!.length }))
}

export type ReplayStageOptions = {
  width: number
  /** The swarm's own height; the places and the timeline are added under it. */
  height: number
  p: Prepared
  /** The playhead, in the replay's compressed milliseconds. */
  t: number
  isPlaying: boolean
  /** Compressed milliseconds played per second of wall time. */
  rate: number
}

/**
 * Every class a replay draws with. Sizes are pixels: links sit under a
 * transform with their strokes kept unscaled, everything else is drawn in
 * the picture's own pixels.
 */
const REPLAY_CSS =
  `.l{fill:none;stroke:var(--ln);stroke-width:1.2px;stroke-linecap:round;stroke-linejoin:round;vector-effect:non-scaling-stroke}` +
  `.rl{stroke-opacity:.55;stroke-width:.9px}` +
  `.on .l{stroke:${ACCENT};stroke-width:1.6px}.on .rl{stroke:${ACCENT};stroke-opacity:.75;stroke-width:1.1px}` +
  `.rg{fill:none;stroke:var(--nd);stroke-width:1.2px}` +
  `.on .rg{stroke:${ACCENT};stroke-width:1.6px;fill:${ACCENT};fill-opacity:.12}.fl .rg{stroke:#ef4444}.ir .rg{stroke:#f59e0b}` +
  '.gy{fill:none;stroke:var(--c);stroke-width:1.35px;stroke-linecap:round;stroke-linejoin:round;vector-effect:non-scaling-stroke}' +
  `.n{fill:var(--nd)}.on .n{fill:${ACCENT}}.fl .n{fill:#ef4444}.ir .n{fill:#f59e0b}` +
  `.q{fill:none;stroke:var(--nd);stroke-linecap:round}.q.on{stroke:${ACCENT}}.q.fl{stroke:#ef4444}.q.ir{stroke:#f59e0b}` +
  '.x{fill:none;stroke-width:1.4px;stroke-linecap:round;stroke-dasharray:1;opacity:0}' +
  '.nm{font-size:11.5px;font-weight:600}.sb{font-size:10px}' +
  FLIGHT_CSS.slice(0, FLIGHT_CSS.indexOf('.ac{'))

/** What moves while a replay plays. A node glides in from nearer the main loop. */
const REPLAY_PLAY_CSS =
  '.a .gd{animation:gd .34s cubic-bezier(.45,0,.55,1) var(--b,0s) both}' +
  '@keyframes gd{from{opacity:0;transform:translate(var(--gx,0),var(--gy,0))}}' +
  '.a .l{stroke-dasharray:1;animation:draw .45s ease-out var(--b,0s) both,fade .6s ease var(--e,9999s) forwards}' +
  `.a .l,.o .l{stroke:${ACCENT};stroke-width:1.6px}.a .rl,.o .rl{stroke:var(--ln);stroke-opacity:.55;stroke-width:.9px}` +
  '.o .l{animation:fade .6s ease var(--e,9999s) forwards}.a .rl,.o .rl{animation-name:draw,none}' +
  `.a .rg,.o .rg{stroke:${ACCENT};stroke-width:1.6px;fill:${ACCENT};fill-opacity:.12;animation:rd .6s ease var(--e,9999s) forwards}` +
  '.a.fl .rg,.o.fl .rg{animation-name:rf}.a.ir .rg,.o.ir .rg{animation-name:ri}' +
  `.a .n,.o .n{fill:${ACCENT};animation:dim .6s ease var(--e,9999s) forwards}` +
  '.a.fl .n,.o.fl .n{animation-name:df}.a.ir .n,.o.ir .n{animation-name:di}' +
  // Dots that share a path, in a crowd too big to draw one by one.
  `.q.o,.q.a{stroke:${ACCENT};animation:qd .6s ease var(--e,9999s) forwards}.q.a{animation:lab .4s ease var(--b,0s) both,qd .6s ease var(--e,9999s) forwards}` +
  '.q.o.fl{animation-name:qf}.q.o.ir{animation-name:qi}.q.a.fl{animation-name:lab,qf}.q.a.ir{animation-name:lab,qi}' +
  '@keyframes qd{to{stroke:var(--nd)}}@keyframes qf{to{stroke:#ef4444}}@keyframes qi{to{stroke:#f59e0b}}' +
  '.a text{animation:lab .4s ease var(--b,0s) both}' +
  // The light running down a link while its agent works.
  `.rh{fill:none;stroke:#bcd5ff;stroke-linecap:round;stroke-width:2.4px;stroke-dasharray:.07 1.5;vector-effect:non-scaling-stroke;opacity:0;animation:rh 2.2s linear var(--b,0s) var(--n,1)}` +
  '@keyframes rh{0%{opacity:1;stroke-dashoffset:.07}99.9%{opacity:1;stroke-dashoffset:-1.43}to{opacity:0}}' +
  '.x{animation:msg 1.2s ease-out var(--b,0s) both}' +
  FLIGHT_CSS.slice(FLIGHT_CSS.indexOf('.ac{')) +
  '.pb{transform-box:fill-box;transform-origin:0 50%}' +
  '@keyframes draw{from{stroke-dashoffset:1}}' +
  '@keyframes fade{to{stroke:var(--ln);stroke-width:1.2px}}' +
  '@keyframes rd{to{stroke:var(--nd);stroke-width:1.2px;fill-opacity:0}}@keyframes rf{to{stroke:#ef4444;stroke-width:1.2px;fill-opacity:0}}@keyframes ri{to{stroke:#f59e0b;stroke-width:1.2px;fill-opacity:0}}' +
  '@keyframes dim{to{fill:var(--nd)}}@keyframes df{to{fill:#ef4444}}@keyframes di{to{fill:#f59e0b}}' +
  '@keyframes msg{0%{stroke-dashoffset:1;opacity:0}20%{opacity:.95}70%{stroke-dashoffset:0;opacity:.95}to{stroke-dashoffset:0;opacity:0}}' +
  '@media (prefers-reduced-motion:reduce){.a .gd,.rh,.x,.a text{animation:none!important}.rh{display:none}}'

export function replayStageSvg(o: ReplayStageOptions): string {
  // Full detail first; a picture too long for the engine drops its extras.
  let source = ''
  for (const detail of [2, 1, 0] as const) {
    source = drawReplay(o, detail)
    if (source.length <= MAX_SOURCE) return source
  }
  // Too many at once even so: agents that start and end about together share
  // one path, then only every other one is drawn, every fourth, and so on.
  for (let every = 1; source.length > MAX_SOURCE && every <= 1024; every *= 2) {
    source = drawReplay(o, 0, every)
  }
  return source
}

/** How an agent ended, as a class: failed red, interrupted orange, else none. */
function endClass(status: string | undefined): string {
  if (status === 'failed' || status === 'killed') return ' fl'
  if (status === 'interrupted') return ' ir'
  return ''
}

/** Moments an agent of a merged crowd may appear or end at, over one picture. */
const MERGED_STEPS = 12

/** `merge`: a crowd's agents share paths, every `merge`-th of them drawn; 0 draws each by itself. */
function drawReplay(o: ReplayStageOptions, detail: 0 | 1 | 2, merge = 0): string {
  const { p } = o
  const st = stageOf(p)
  const L = st.layout
  const agents = p.replay.agents
  const total = agents.length - 1
  const W = o.width
  const H = o.height
  const t = clamp(o.t, 0, p.duration)
  const playing = o.isPlaying && t < p.duration
  const until = playing ? replayUntil(p, t) : t
  const span = Math.max(0.05, (until - t) / o.rate)
  const sec = (ms: number) => `${f(Math.max(0, (ms - t) / o.rate))}s`
  // A Codex chat's main loop takes the Swarm Companion's coordinator colour.
  const kind = toolOf(p.replay)
  const isCodex = kind === 'codex'
  const mainColor = kind === 'claude' ? MAIN_COLOR : TOOL_LOOK[kind].color
  const tree = L.isRing
  // Pixels per world unit, and where the main loop sits: a tree's at the
  // left, a crowd's in the middle of its ring.
  const S = tree ? clamp((H - 26) / (2 * L.halfH), 6.5, RING_SCALE) : Math.max(20, Math.min(H / 2 - 34, W / 2 - 78) / L.reach)
  const ox = tree ? (total === 0 ? W / 2 : 14 + Math.max(L.r[0]! * S, 26)) : W / 2
  const oy = tree && total === 0 ? H / 2 - 14 : H / 2
  const X = (i: number) => ox + L.x[i]! * S
  const Y = (i: number) => oy + L.y[i]! * S
  const css = [BASE, REPLAY_CSS, `.x{stroke:${mainColor}}`]
  if (playing) css.push(REPLAY_PLAY_CSS)
  st.types.forEach((type, k) => css.push(`.t${k}{--c:${colorOfAgentKey(type)}}`))
  const u = (v: number) => f(v, 3)

  // A link: a tree's every row; a crowd's first dot of each column.
  const linkOf = (i: number): string => (tree ? treePath(L, i, u) : L.lead![i] ? radialPath(L, i, u) : '')
  const linkCls = tree ? 'l' : 'l rl'
  const hasLinks = detail > 0 || tree
  // Gliding in costs a few characters an agent: a crowd past a few hundred fades in.
  const glides = playing && (tree || (total <= 300 && detail > 1))
  const hasRun = playing && tree && detail > 0
  const dotR = tree ? 0 : L.r[1]! * S
  const statusAt = (i: number): string => {
    const sp = p.spans[i]!
    if (sp.start > t) return 'pending'
    if (sp.end > t) return 'running'
    return agents[i]!.status ?? 'unknown'
  }

  const shape = (i: number): string => {
    const x = X(i)
    const y = Y(i)
    if (!tree) return `<circle class="n" cx="${f(x, 1)}" cy="${f(y, 1)}" r="${f(dotR, 2)}"/>`
    const r = L.r[i]! * S
    return (
      `<circle class="bg" cx="${f(x, 1)}" cy="${f(y, 1)}" r="${f(r, 1)}"/><circle class="rg" cx="${f(x, 1)}" cy="${f(y, 1)}" r="${f(r, 1)}"/>` +
      (r >= 6.5 ? `<path class="gy" transform="translate(${f(x, 1)} ${f(y, 1)}) scale(${f(r * 0.52, 2)})" d="${iconOf(colorKeyOf(agents[i]!))}"/>` : '')
    )
  }
  const label = (i: number): string => {
    if (!tree) return ''
    const a = agents[i]!
    const x = X(i)
    const y = Y(i)
    const tx = x + Math.max(L.r[i]!, TREE.leafR) * S + 8
    const chars = clamp(Math.floor((W - tx - 10) / 6.3), 6, 40)
    const hasSub = TREE.pitch * S >= 25
    const kind = a.type === 'chat' ? 'started chat' : a.type
    const sub = !hasSub ? '' : playing ? kind : `${wordOf(statusAt(i))} · ${kind}`
    return (
      `<text class="ink nm" x="${f(tx, 1)}" y="${f(sub ? y - 1.5 : y + 4, 1)}">${esc(clip(a.desc || a.type, chars))}</text>` +
      (sub ? `<text class="dim sb" x="${f(tx, 1)}" y="${f(y + 11, 1)}">${esc(clip(sub, chars + 2))}</text>` : '')
    )
  }

  const links: string[] = []
  const doneLinks: string[] = []
  const doneDots: string[] = []
  const ghostDots: string[] = []
  const nodes: string[] = []
  const merged = new Map<string, string[]>()
  const step = (ms: number) => sec(until - Math.floor(((until - ms) / Math.max(1, until - t)) * MERGED_STEPS) * ((until - t) / MERGED_STEPS))
  for (const [nth, i] of st.order.entries()) {
    const sp = p.spans[i]!
    if (merge > 0 && !tree) {
      if (nth % merge !== 0) continue
      const isHere = sp.start <= t
      const end = endClass(agents[i]!.status)
      const isOver = sp.end <= t
      const comes = !isHere && playing && sp.start <= until
      const attrs = isOver
        ? `class="q${end}"`
        : isHere && !playing
          ? 'class="q on"'
          : isHere || comes
            ? `class="q ${isHere ? 'o' : 'a'}${end}" style="${isHere ? '' : `--b:${step(sp.start)};`}${sp.end <= until ? `--e:${step(sp.end)}` : ''}"`
            : 'class="q" opacity=".22"'
      const path = merged.get(attrs) ?? []
      path.push(`M${f(X(i), 1)} ${f(Y(i), 1)}h0`)
      merged.set(attrs, path)
      continue
    }
    const k = st.typeOf[i]!
    const end = endClass(agents[i]!.status)
    const d = hasLinks ? linkOf(i) : ''
    if (sp.end <= t) {
      if (d) doneLinks.push(d)
      if (!tree && !end) doneDots.push(`M${f(X(i), 1)} ${f(Y(i), 1)}h0`)
      else nodes.push(`<g class="t${k}${end}">${shape(i)}${label(i)}</g>`)
      continue
    }
    const isRunning = sp.start <= t
    if (!isRunning && (!playing || sp.start > until)) {
      // A tree keeps a row for each agent still to come, faint and unnamed
      // but for its words, so the picture holds its shape as it fills.
      if (tree) {
        const r = L.r[i]! * S
        nodes.push(
          `<g opacity=".32"><circle class="rg" stroke-dasharray="2 3" cx="${f(X(i), 1)}" cy="${f(Y(i), 1)}" r="${f(r, 1)}"/>${label(i).replace(/<text class="dim sb"[^]*$/, '')}</g>`,
        )
        if (d) links.push(`<path class="l" stroke-dasharray="1 4" opacity=".5" d="${d}"/>`)
      } else ghostDots.push(`M${f(X(i), 1)} ${f(Y(i), 1)}h0`)
      continue
    }
    const vars: string[] = []
    if (playing) {
      if (!isRunning) vars.push(`--b:${sec(sp.start)}`)
      if (sp.end <= until + o.rate) vars.push(`--e:${sec(sp.end)}`)
      if (hasRun) {
        const beats = (Math.min(sp.end, until) - Math.max(sp.start, t)) / o.rate / 2.2
        vars.push(`--n:${clamp(Math.ceil(beats), 1, 60)}`)
      }
    }
    const state = playing ? (isRunning ? 'o' : 'a') : 'on'
    // Paused, an agent still at work must not wear the colour it will end in.
    const later = playing ? end : ''
    const style = vars.length > 0 ? ` style="${vars.join(';')}"` : ''
    if (d) {
      links.push(
        `<g class="${state}"${style}><path class="${linkCls}"${playing && !isRunning ? ' pathLength="1"' : ''} d="${d}"/>` +
          (hasRun ? `<path class="rh" pathLength="1" d="${d}"/>` : '') +
          '</g>',
      )
    }
    // A new node glides in from a third of the way nearer the main loop.
    const glide = glides && !isRunning ? `;--gx:${f(-0.32 * L.x[i]! * S, 1)}px;--gy:${f(-0.32 * L.y[i]! * S, 1)}px` : ''
    const nodeStyle = vars.length > 0 || glide ? ` style="${vars.join(';')}${glide}"` : ''
    nodes.push(`<g class="${state} t${k}${later}"${nodeStyle}><g class="gd">${shape(i)}${label(i)}</g></g>`)
  }

  // Messages between chats that are both in the picture: a stroke that runs
  // from the sender to the chat it wrote to, then fades.
  const notes: string[] = []
  if (playing && detail > 0) {
    for (const note of p.messages) {
      if (note.at <= t || note.at > until || notes.length >= 160) continue
      const x0 = X(note.from)
      const y0 = Y(note.from)
      const x1 = X(note.to)
      const y1 = Y(note.to)
      const bend = 0.22
      const mx = (x0 + x1) / 2 - (y1 - y0) * bend
      const my = (y0 + y1) / 2 + (x1 - x0) * bend
      notes.push(
        `<path class="x" pathLength="1" style="--b:${sec(note.at)}" d="M${f(x0, 1)} ${f(y0, 1)}Q${f(mx, 1)} ${f(my, 1)} ${f(x1, 1)} ${f(y1, 1)}"/>`,
      )
    }
  }

  // The places under the swarm: a tile each, its bar the share of calls so far.
  const grid = placeGrid(st.places.names.length, W)
  const band: string[] = []
  const upTo = (rows: readonly number[], at: number) => countUpTo(rows, i => p.eventAt[i]!, at)
  if (grid.shown > 0) {
    const slots: number[][][] = Array.from({ length: grid.shown }, () => [])
    st.places.rows.forEach((rows, place) => slots[grid.slotOf(place)]!.push(rows))
    const countAt = (slot: number, at: number) => slots[slot]!.reduce((n, rows) => n + upTo(rows, at), 0)
    const most = Math.max(1, ...slots.map(lists => lists.reduce((n, rows) => n + rows.length, 0)))
    band.push(`<g transform="translate(0 ${H})">`)
    for (let slot = 0; slot < grid.shown; slot++) {
      const isRest = grid.extra > 0 && slot === grid.shown - 1
      const now = countAt(slot, t)
      const tone = st.places.tone[slot]!
      const name = isRest ? `${grid.extra + 1} more places` : st.places.names[slot]!
      const mark = isRest ? MARK_DOT : st.places.mark[slot]!
      if (!playing) {
        band.push(countedTileSvg(grid.x(slot), grid.y(slot), grid.tileW, name, mark, tone, now, most))
        continue
      }
      // The bar grows as calls land: a few keyframes, eased between.
      const share = (n: number) => (n <= 0 ? 0 : Math.max(0.04, n / most))
      const stops: string[] = []
      for (let j = 0; j <= 6; j++) {
        stops.push(`${f((100 * j) / 6, 1)}%{transform:scaleX(${f(share(countAt(slot, t + ((until - t) * j) / 6)), 3)})}`)
      }
      css.push(
        `.pb${slot}{transform:scaleX(${f(share(now), 3)});animation:pb${slot} ${f(span)}s linear forwards}@keyframes pb${slot}{${stops.join('')}}`,
      )
      const trackW = grid.tileW - 16
      band.push(
        tileSvg(
          grid.x(slot),
          grid.y(slot),
          grid.tileW,
          name,
          mark,
          trackW,
          `<rect class="pb pb${slot}" x="8" y="24" width="${f(trackW, 1)}" height="3" rx="1.5" fill="${ACTION_KINDS[tone]!.color}"/>`,
        ),
      )
    }
    band.push('</g>')
  }

  const timeline = timelinePart(p, W, H + grid.height, t, until, span, playing, detail, css, merge)
  const full = H + grid.height + timeline.height
  const body: string[] = []
  // Links under one transform in world units, strokes kept in pixels.
  body.push(`<g transform="translate(${f(ox, 1)} ${f(oy, 1)}) scale(${f(S, 3)})">`)
  if (doneLinks.length > 0) body.push(`<path class="${linkCls}" d="${doneLinks.join('')}"/>`)
  body.push(...links, '</g>')
  // A crowd's agents still to come hold their places round the ring, faint,
  // so each group's arc reads whole beside its name.
  if (ghostDots.length > 0) body.push(`<path class="q" opacity=".22" stroke-width="${f(dotR * 1.4, 2)}" d="${ghostDots.join('')}"/>`)
  if (doneDots.length > 0) body.push(`<path class="q" stroke-width="${f(dotR * 2, 2)}" d="${doneDots.join('')}"/>`)
  for (const [attrs, path] of merged) body.push(`<path ${attrs} stroke-width="${f(dotR * 2, 2)}" d="${path.join('')}"/>`)
  body.push(...nodes, ...notes)

  // The chat itself: a ring in its own colour, Claude's spark or Codex's mark.
  const mainR = tree ? L.r[0]! * S : 10
  body.push(
    `<circle class="bg" cx="${f(ox, 1)}" cy="${f(oy, 1)}" r="${f(mainR, 1)}"/>`,
    `<circle cx="${f(ox, 1)}" cy="${f(oy, 1)}" r="${f(mainR, 1)}" fill="${mainColor}" fill-opacity=".1" stroke="${mainColor}" stroke-width="1.6"/>`,
    kind !== 'claude'
      ? `<path fill="none" stroke="${mainColor}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke" transform="translate(${f(ox, 1)} ${f(oy, 1)}) scale(${f(mainR * 0.56, 2)})" d="${isCodex ? iconOf('coordinator') : TOOL_LOOK[kind].mark}"/>`
      : // A Claude chat's spark thinks while the replay plays.
        claudeSparkSvg(ox, oy, mainR * 0.6, mainColor, playing),
    `<text class="ink${tree ? '' : ' hal'}" x="${f(ox, 1)}" y="${f(oy + mainR + 15, 1)}" text-anchor="middle" font-size="11" font-weight="600" fill="${INK}">${tree ? 'Main chat' : `Main chat · ${total}`}</text>`,
  )
  if (total === 0) {
    body.push(
      `<text class="dim" fill="${INK}" x="${f(ox, 1)}" y="${f(oy + mainR + 32, 1)}" text-anchor="middle" font-size="11">This chat used no agents</text>`,
    )
  }
  // A crowd names each group outside the ring, with how many it holds.
  if (!tree) {
    for (const g of L.groups ?? []) {
      let lead = `${g.members.length.toLocaleString('en-US')} agents`
      let live = ''
      let bad = ''
      if (!playing) {
        const started = g.members.filter(i => p.spans[i]!.start <= t)
        const n = tallyOf(started.map(i => ({ status: statusAt(i) })))
        // Before a group's first agent starts, its size says more than "0 done".
        if (started.length > 0) {
          lead = tallyWords({ ...n, running: 0, waiting: 0, idle: 0, failed: 0, stopped: 0 }, n.ended > 0 ? [] : ['done'])
        }
        if (n.running > 0) live = ` · ${n.running} running`
        if (n.failed > 0) bad = ` · ${n.failed} failed`
        if (n.stopped > 0) bad += ` · ${n.stopped} stopped`
      }
      body.push(groupLabelSvg(ox, oy, g.mid, g.outer * S + 10, W, g.name, lead, live, bad))
    }
  }
  body.push(...band, timeline.body)

  // Tool calls still to come, each a streak from its agent to its place. They
  // go in last, as many as the picture has room for: past that, every few.
  const flights: string[] = []
  if (playing && detail > 0 && grid.shown > 0) {
    const first = countUpTo(p.eventAt as number[], at => at, t)
    const last = countUpTo(p.eventAt as number[], at => at, until)
    const used = css.reduce((n, part) => n + part.length, 0) + body.reduce((n, part) => n + part.length, 0)
    const room = Math.floor((MAX_SOURCE - used - 1500) / 96)
    const most = Math.max(0, Math.min(detail > 1 ? 900 : 300, room))
    const stride = Math.max(1, Math.ceil((last - first) / Math.max(1, most)))
    for (let i = first; i < last && most > 0; i += stride) {
      const place = st.places.of[i]!
      if (place < 0) continue
      const e = p.replay.events[i]!
      const slot = grid.slotOf(place)
      const x1 = landingX(grid.x(slot), grid.tileW, i * 37)
      flights.push(
        `<path class="ac k${st.places.kind[i]}" pathLength="1" style="--b:${sec(p.eventAt[i]!)}" d="${flightPath(X(e[1]), Y(e[1]), x1, H + grid.y(slot) + 3)}"/>`,
      )
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${full}" viewBox="0 0 ${W} ${full}" ${FONT}>`,
    `<style>${css.join('')}</style>`,
    panelSvg(W, full, H / 2 / full),
    ...body,
    ...flights,
    '</svg>',
  ].join('')
}

/** A dense timeline's plot height: 22 lanes of 8px. More lanes share it. */
const DENSE_PLOT = 176

/** The chat's timeline under the swarm: a bar per agent, the playhead gliding. */
function timelinePart(
  p: Prepared,
  W: number,
  y0: number,
  t: number,
  until: number,
  span: number,
  playing: boolean,
  detail: number,
  css: string[],
  every = 0,
): { body: string; height: number } {
  const rows = p.rows
  let barNo = 0
  const dense = rows.length > 14
  // Past the rows a dense plot holds at 8px, the lanes thin so the plot keeps its height.
  const laneH = dense ? Math.min(8, DENSE_PLOT / rows.length) : 12
  const barH = dense ? Math.max(1.2, laneH * 0.625) : 8
  // A tick inset from its bar's edges while the bar has room for it.
  const tickIn = barH >= 4 ? 1 : 0
  const top = 14
  const plot = rows.length * laneH + 6
  const h = top + plot + 20
  const dur = Math.max(1, p.duration)
  const x = (at: number) => PAD + (clamp(at, 0, dur) / dur) * (W - 2 * PAD)
  const out: string[] = [`<g transform="translate(0 ${y0})">`]
  out.push(
    `<rect x="${PAD}" y="${top - 3}" width="${W - 2 * PAD}" height="${plot}" rx="4" class="ink" fill="${INK}" fill-opacity=".07"/>`,
  )
  if (p.prompts.length > 0) {
    const dots = p.prompts.slice(0, 240).map(at => `M${f(x(at), 1)} 5h0`)
    out.push(
      `<path class="rule" fill="none" stroke="${INK}" stroke-width="4.6" stroke-linecap="round" stroke-opacity=".75" d="${dots.join('')}"/>`,
    )
  }
  // Bars as round-capped strokes, one path per colour: a chat with a thousand
  // agents still fits. Only a sub-pixel bar that lands inside the last one's
  // pixels is left out: it would add nothing to the picture.
  const bars = new Map<string, string[]>()
  const marks: string[] = []
  const tickCount = rows.reduce((n, row) => n + row.reduce((m, lane) => m + lane.ticks.length, 0), 0)
  // Every n-th tool call across the whole plot, so a lane with few calls is
  // sampled like the rest; a dense plot has more lanes to spread them over.
  const tickRoom = (detail > 1 ? 700 : 250) * (dense ? 2 : 1)
  const stride = Math.max(1, Math.ceil(tickCount / tickRoom))
  let tickNo = 0
  rows.forEach((row, i) => {
    const y = top + i * laneH
    const mid = f(y + barH / 2, 1)
    let lastEnd = -10
    for (const lane of row) {
      if (every > 1 && barNo++ % every !== 0) continue
      const x0 = x(lane.start)
      const real = x(lane.end)
      const x1 = Math.max(x0 + 2.5, real)
      if (real - x0 < 1 && x1 <= lastEnd + 0.5) {
        tickNo += lane.ticks.length
        continue
      }
      lastEnd = Math.max(lastEnd, x1)
      const from = x0 + barH / 2
      const to = x1 - barH / 2
      const list = bars.get(lane.color) ?? []
      list.push(to > from ? `M${f(from, 1)} ${mid}H${f(to, 1)}` : `M${f((x0 + x1) / 2, 1)} ${mid}h0`)
      bars.set(lane.color, list)
      for (const at of lane.ticks) {
        if (detail > 0 && tickNo % stride === 0) marks.push(`M${f(x(at), 1)} ${f(y + tickIn, 1)}v${f(barH - 2 * tickIn, 1)}`)
        tickNo++
      }
    }
  })
  // What the playhead has passed is drawn in full, what lies ahead faintly:
  // a mask whose bright half glides with the playhead.
  out.push(
    `<mask id="pm" maskUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${h}"><rect width="${W}" height="${h}" fill="#555"/><rect class="pw" x="${-W}" width="${W}" height="${h}" fill="#fff"${playing ? '' : ` transform="translate(${f(x(t), 1)} 0)"`}/></mask>`,
    '<g mask="url(#pm)">',
  )
  for (const [color, parts] of bars) {
    out.push(`<path fill="none" stroke="${color}" stroke-width="${barH}" stroke-linecap="round" d="${parts.join('')}"/>`)
  }
  if (marks.length > 0) out.push(`<path fill="none" stroke="#fff" stroke-opacity=".6" stroke-width=".9" d="${marks.join('')}"/>`)
  out.push('</g>')
  // The clock along the foot: idle stretches are squeezed, so the labels are
  // the real times at those points, not evenly spaced ones.
  const base = p.replay.start
  // A chat that crosses midnight reads wrong as times alone (5:30 PM … 3:52 PM).
  const multiDay = new Date(base).toDateString() !== new Date(p.replay.end).toDateString()
  ;[0, 0.25, 0.5, 0.75, 1].forEach((part, i) => {
    const anchor = i === 0 ? 'start' : i === 4 ? 'end' : 'middle'
    out.push(
      `<text class="dim" fill="${INK}" x="${f(x(dur * part), 1)}" y="${top + plot + 10}" font-size="9.5" text-anchor="${anchor}">${clock(base + realAt(p, dur * part), multiDay)}</text>`,
    )
  })
  out.push(
    `<g class="ph"${playing ? '' : ` transform="translate(${f(x(t), 1)} 0)"`}><line y1="0" y2="${top + plot - 3}" stroke="${MAIN_COLOR}" stroke-width="1.6"/><circle cy="5" r="3.6" fill="${MAIN_COLOR}"/></g>`,
    '</g>',
  )
  if (playing) {
    css.push(
      `.ph,.pw{transform:translateX(${f(x(t), 1)}px);--to:${f(x(until), 1)}px;animation:go ${f(span)}s linear forwards}`,
    )
  }
  return { body: out.join(''), height: h }
}

// ---- all of history -------------------------------------------------------

/** Chats yet to arrive that one picture carries. */
const FUTURE_CHATS = 300
/** Days one picture covers at most: each carries its own date label. */
const FUTURE_DAYS = 60

/** The day a picture drawn at `day` runs out. */
export function historyUntil(m: HistoryModel, day: number): number {
  const n = m.days.length
  const arrived = countUpTo(m.order, row => m.at[row]!, day)
  const last = m.order[arrived + FUTURE_CHATS]
  return Math.min(n, last === undefined ? n : m.at[last]!, day + FUTURE_DAYS)
}

export type HistoryStageOptions = {
  width: number
  /** The folders' own height; the activity strip is added under it. */
  height: number
  m: HistoryModel
  /** The playhead, in days from the first day (fractions count). */
  day: number
  isPlaying: boolean
  /** Days played per second of wall time. */
  rate: number
  /** The words for a day, by its index. */
  dayLabel: (index: number) => string
}

const HISTORY_CSS =
  '.o{fill:var(--c);fill-opacity:.07;stroke:var(--c);stroke-opacity:.45;stroke-width:1;vector-effect:non-scaling-stroke}' +
  '.p{fill:none;stroke:var(--c);stroke-linecap:round}.c,.g{fill:var(--c)}.cr{fill:var(--c);fill-opacity:.32}' +
  '.z{fill-opacity:.5;stroke-opacity:.5}.sq{stroke-linecap:square}' +
  '.fl{fill:var(--t);font-weight:600;text-anchor:middle}.fl.hm{font-style:italic}@media (prefers-color-scheme:dark){.fl{fill:var(--c)}}' +
  '.k{fill:none;stroke-linecap:round;stroke-width:.11}' +
  `.k0{stroke:${MAIN_COLOR};stroke-opacity:.4}.k1{stroke:${PALETTE[3]};stroke-opacity:.5}.k2{stroke:#6b7280;stroke-opacity:.22}.k3{stroke:${PALETTE[1]};stroke-opacity:.55;stroke-dasharray:.5 .3}` +
  '@media (prefers-color-scheme:dark){.k2{stroke:#a8adb7}}' +
  // Grouped by section: sections stand out, the folders of chats in none step back.
  '.sx .o{stroke-width:2;stroke-opacity:.85}.fo{opacity:.38}'

const HISTORY_PLAY_CSS =
  '.c{transform-box:fill-box;transform-origin:center;animation:land .7s cubic-bezier(.3,1.4,.5,1) var(--b,0s) both}' +
  '.kn{stroke-dasharray:1;animation:tie 1s ease-out var(--b,0s) both}' +
  '.dy{opacity:0;animation:show var(--d,1s) steps(1) var(--b,0s) 1}.ls{animation-fill-mode:forwards}' +
  '@keyframes land{0%{transform:scale(0);opacity:0}45%{transform:scale(2.2);opacity:1;fill:#fff}}' +
  '@keyframes tie{from{stroke-dashoffset:1;stroke-opacity:1;stroke-width:.3}}' +
  '.kf{animation:fade .6s ease var(--b,0s) both}@keyframes fade{from{opacity:0}}' +
  '@keyframes show{from,to{opacity:1}}' +
  // Reduce Motion: the view and the discs stand as the stretch ends, and a chat
  // appears in its place on its day without a bounce. The playhead still moves.
  '@media (prefers-reduced-motion:reduce){.w,.iv,.gw{animation-duration:1ms!important;animation-delay:0s!important}' +
  '.c,.kn,.kf{animation:fade 1ms linear var(--b,0s) both!important}}'

/** Room asked for ties before old chats are folded into cores. */
const TIE_RESERVE = 24_000

export function historyStageSvg(o: HistoryStageOptions): string {
  return historyStage(o).svg
}

export type HistoryStage = {
  svg: string
  /** Chats drawn inside a folder's shaded core instead of one by one. */
  cored: number
  ties: { drawn: number; wanted: number }
}

/**
 * The map within the pane's limit. Detail drops first; then each folder keeps
 * only its newest chats as dots, its oldest shaded into a core, until the
 * ties have room; ties then fill what is left.
 */
export function historyStage(o: HistoryStageOptions): HistoryStage {
  let pic = drawHistory(o, 2, Number.POSITIVE_INFINITY)
  const tiesIn = (room: number) => historyTies({ m: o.m, day: pic.day, until: pic.until, rate: o.rate, room })
  const want = Math.min(TIE_RESERVE, tiesIn(Number.POSITIVE_INFINITY).svg.length)
  const fits = () => pic.size + want <= MAX_SOURCE
  if (!fits()) pic = drawHistory(o, 1, Number.POSITIVE_INFINITY)
  for (let tries = 0; tries < 5 && !fits(); tries++) {
    pic = drawHistory(o, 1, keepFor(pic, pic.size + want - MAX_SOURCE, tries))
  }
  if (!fits()) pic = drawHistory(o, 1, 0)
  // More folders than fit even so: the least busy ones are plain discs.
  for (let most = 400; pic.size > MAX_SOURCE && most >= 25; most /= 2) pic = drawHistory(o, 1, 0, most)
  const left = MAX_SOURCE - pic.size
  const ties = tiesIn(left)
  return {
    svg: [...pic.head, ties.svg, ...pic.tail].join(''),
    cored: pic.cored,
    ties: { drawn: ties.drawn, wanted: ties.wanted },
  }
}

/** The most dots per folder that still drops enough of them to save `excess` characters. */
function keepFor(pic: HistoryPicture, excess: number, tries: number): number {
  const perDot = pic.dotCount > 0 ? pic.dotChars / pic.dotCount : 12
  const drop = Math.ceil((excess / perDot) * (1.1 + tries * 0.25))
  const shown = pic.arrived.map(n => Math.min(n, pic.keep))
  const dropped = (keep: number) => shown.reduce((sum, n) => sum + Math.max(0, n - keep), 0)
  let lo = 0
  let hi = Math.max(0, ...shown)
  // The largest keep whose drop is enough.
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (dropped(mid) >= drop) lo = mid
    else hi = mid - 1
  }
  return lo
}

type HistoryPicture = {
  head: string[]
  tail: string[]
  size: number
  day: number
  until: number
  keep: number
  /** Chats already arrived, per folder. */
  arrived: number[]
  /** Characters and count of the dots drawn singly. */
  dotChars: number
  dotCount: number
  cored: number
}

/** `most`: folders drawn in full, busiest first; the rest are discs of one path. */
function drawHistory(o: HistoryStageOptions, detail: 1 | 2, keep: number, most = Number.POSITIVE_INFINITY): HistoryPicture {
  const { m } = o
  const n = m.days.length
  const W = o.width
  const H = o.height
  const day = clamp(o.day, 0, n)
  const playing = o.isPlaying && day < n
  const until = playing ? historyUntil(m, day) : day
  const span = Math.max(0.05, (until - day) / o.rate)
  const sec = (at: number) => `${f(Math.max(0, (at - day) / o.rate))}s`
  const css = [BASE, HISTORY_CSS]
  if (playing) css.push(HISTORY_PLAY_CSS)

  const radiusAt = (folder: number, at: number): number => {
    const rows = m.folders[folder]!.rows
    const arrived = countUpTo(rows, row => m.at[row]!, at)
    return arrived === 0 ? 0 : m.dot[rows[arrived - 1]!]!.grow
  }
  // The view holds every folder that exists so far, and no more: it starts
  // close on the first one and pulls back as others appear and grow.
  const top = 36
  const frame = (at: number, limit: number, room: number) => {
    let x0 = Number.POSITIVE_INFINITY
    let x1 = Number.NEGATIVE_INFINITY
    let y0 = Number.POSITIVE_INFINITY
    let y1 = Number.NEGATIVE_INFINITY
    const take = (x: number, y: number, r: number, above: number, below = 0.6) => {
      x0 = Math.min(x0, x - r - 0.6)
      x1 = Math.max(x1, x + r + 0.6)
      y0 = Math.min(y0, y - r - above)
      y1 = Math.max(y1, y + r + below)
    }
    m.folders.forEach((folder, i) => {
      const r = radiusAt(i, at)
      // Room above and below: a name moves under its disc when the space above is taken.
      if (r > 0) take(folder.x, folder.y, r, folder.isNamed ? room : 0.6, folder.isNamed ? room : 0.6)
    })
    if (!Number.isFinite(x0)) {
      const firstRow = m.order[0]
      const folder = m.folders[firstRow === undefined ? 0 : m.folderOf[firstRow]!]!
      take(folder.x, folder.y, 1.6, room)
    }
    const hx = Math.max(5, (x1 - x0) / 2)
    const hy = Math.max(5, (y1 - y0) / 2)
    const s = Math.min((W / 2 - 14) / hx, ((H - top) / 2 - 8) / hy, limit)
    return { s, tx: W / 2 - (s * (x0 + x1)) / 2, ty: top + (H - top) / 2 - (s * (y0 + y1)) / 2 }
  }
  const whole = frame(n, Number.POSITIVE_INFINITY, 2.4)
  // Room above a folder for its name, which is written in screen pixels.
  const room = 15 / whole.s + 0.4
  const limit = whole.s * 2.6
  const look = 0.9 * o.rate
  let world: string
  let unzoom: string
  if (playing) {
    const steps = 30
    const stops: string[] = []
    const back: string[] = []
    for (let j = 0; j <= steps; j++) {
      const at = `${f((100 * j) / steps, 1)}%`
      const v = frame(day + ((until - day) * j) / steps + look, limit, room)
      stops.push(`${at}{transform:translate(${f(v.tx, 1)}px,${f(v.ty, 1)}px) scale(${f(v.s, 3)})}`)
      back.push(`${at}{transform:scale(${f(1 / v.s, 4)})}`)
    }
    const v = frame(day + look, limit, room)
    css.push(
      `.w{transform:translate(${f(v.tx, 1)}px,${f(v.ty, 1)}px) scale(${f(v.s, 3)});animation:cam ${f(span)}s linear forwards}@keyframes cam{${stops.join('')}}`,
      `.iv{transform:scale(${f(1 / v.s, 4)});animation:inv ${f(span)}s linear forwards}@keyframes inv{${back.join('')}}`,
    )
    world = '<g class="w">'
    unzoom = ' class="iv"'
  } else {
    const v = frame(day + look, limit, room)
    world = `<g transform="translate(${f(v.tx, 1)} ${f(v.ty, 1)}) scale(${f(v.s, 3)})">`
    unzoom = ` transform="scale(${f(1 / v.s, 4)})"`
  }
  const label = (name: string, spot: NameSpot) => {
    const isSide = spot.side === 'left' || spot.side === 'right'
    // As a style: the class says `middle`, which an attribute does not outweigh.
    const anchor = spot.side === 'right' ? ' style="text-anchor:start"' : spot.side === 'left' ? ' style="text-anchor:end"' : ''
    const x = spot.side === 'right' ? 3 : spot.side === 'left' ? -3 : 0
    const y = isSide ? spot.size * 0.35 : spot.isBelow ? spot.size + 3 : -5
    return `<g${unzoom}><text class="fl${spot.isHome ? ' hm' : ''}" font-size="${spot.size}" x="${x}" y="${f(y, 1)}"${anchor}>${name}</text></g>`
  }
  /** Where on the rim a name hangs: top, bottom or a side, at the disc's radius r. */
  const rimOf = (spot: NameSpot, r: number) =>
    spot.side === 'above' ? `0 ${f(-r)}` : spot.side === 'below' ? `0 ${f(r)}` : spot.side === 'right' ? `${f(r)} 0` : `${f(-r)} 0`
  const hasName = placeNames(m, whole.s)

  const out: string[] = []
  const plain = new Map<string, string>()
  const arrivedAll: number[] = []
  let dotChars = 0
  let dotCount = 0
  let cored = 0
  m.folders.forEach((folder, i) => {
    const arrived = countUpTo(folder.rows, row => m.at[row]!, day)
    arrivedAll.push(arrived)
    const coming = playing ? countUpTo(folder.rows, row => m.at[row]!, until) - arrived : 0
    if (arrived === 0 && coming === 0) return
    if (i >= most) {
      // No bigger than it is now; one still to come waits for the next picture.
      if (arrived === 0) return
      const size = f(2 * m.dot[folder.rows[arrived - 1]!]!.grow, 1)
      plain.set(size, `${plain.get(size) ?? ''}M${f(folder.x, 1)} ${f(folder.y, 1)}h0`)
      cored += arrived
      return
    }
    css.push(`.f${i}{--c:${folder.color};--t:${onLight(folder.color)}}`)
    // By section, what is in none steps back: its disc and dots, not its name.
    const isFaded = m.by === 'section' && !folder.isSection
    const look = m.by === 'section' && folder.isSection ? ' sx' : ''
    const parts: string[] = [`<g class="f${i}${look}" transform="translate(${f(folder.x, 1)} ${f(folder.y, 1)})">${isFaded ? '<g class="fo">' : ''}`]
    let named = ''
    const now = arrived === 0 ? 0 : m.dot[folder.rows[arrived - 1]!]!.grow
    const name = esc(clip(folder.name, nameRoom(folder)))
    if (coming === 0) {
      parts.push(`<circle class="o" r="${f(now)}"${isHomeFolder(folder.name) ? ' stroke-dasharray="0.6 0.45"' : ''}/>`)
      const spot = hasName[i]
      if (spot) named = `<g transform="translate(${rimOf(spot, now)})">${label(name, spot)}</g>`
    } else {
      // The disc grows with each chat that lands; a few of them are enough
      // for keyframes, the growth between is eased by the browser.
      const picks = Math.min(coming, detail > 1 ? 8 : 4)
      const first = folder.rows[arrived]!
      const from = now > 0 ? now : m.dot[first]!.grow
      const grow: string[] = [`0%{transform:scale(${f(from)})}`]
      const placed = hasName[i]
      // A name rides the rim as the disc grows: up, down or sideways, by its side.
      const side = placed ? placed.side : 'above'
      const sign = side === 'below' || side === 'right' ? 1 : -1
      const axis = side === 'left' || side === 'right' ? 'X' : 'Y'
      const rise: string[] = [`0%{transform:translate${axis}(${f(sign * from)}px)}`]
      for (let j = 1; j <= picks; j++) {
        const row = folder.rows[arrived + Math.round((coming * j) / picks) - 1]!
        const at = `${f(clamp(((m.at[row]! - day) / (until - day)) * 100, 0, 100), 1)}%`
        grow.push(`${at}{transform:scale(${f(m.dot[row]!.grow)})}`)
        rise.push(`${at}{transform:translate${axis}(${f(sign * m.dot[row]!.grow)}px)}`)
      }
      const enter = now > 0 ? '' : `lab .6s ease ${sec(m.at[first]!)} both,`
      css.push(
        `.o${i}{transform:scale(${f(from)});animation:${enter}o${i} ${f(span)}s linear forwards}@keyframes o${i}{${grow.join('')}}`,
      )
      parts.push(`<circle class="o gw o${i}" r="1"/>`)
      const spot = hasName[i]
      if (spot) {
        css.push(
          `.y${i}{transform:translate${axis}(${f(sign * from)}px);animation:${enter}y${i} ${f(span)}s linear forwards}@keyframes y${i}{${rise.join('')}}`,
        )
        named = `<g class="gw y${i}">${label(name, spot)}</g>`
      }
    }
    // The oldest chats of a crowded folder sit in a shaded core: they spiral
    // out from the centre in the order they came, so the core is a disc.
    const core = Math.max(0, arrived - keep)
    if (core > 0) {
      parts.push(`<circle class="cr" r="${f(coreRadius(m, folder.rows, core), 1)}"/>`)
      cored += core
    }
    // Chats already here: one stroke per size, a dot per chat.
    const here = new Map<string, [number, number][]>()
    const shaped: { kind: 'antigravity' | 'cursor'; x: number; y: number; r: number }[][] = [[], []]
    const before = parts.length
    for (let k = core; k < arrived; k++) {
      const row = folder.rows[k]!
      const dot = m.dot[row]!
      // A Codex chat is a square, a Claude chat a round dot; Antigravity and
      // Cursor chats are a diamond and a triangle, filled shapes of their own.
      const kind = toolOf(m.rows[row]!)
      if (kind === 'antigravity' || kind === 'cursor') {
        shaped[m.rows[row]!.agents > 0 ? 0 : 1]!.push({ kind, x: dot.x, y: dot.y, r: dot.r })
        continue
      }
      const isCodex = kind === 'codex'
      const key = `${f(dot.r * (isCodex ? 1.7 : 2))}|${m.rows[row]!.agents > 0 ? '' : ' z'}${isCodex ? ' sq' : ''}`
      const list = here.get(key) ?? []
      list.push([dot.x, dot.y])
      here.set(key, list)
    }
    for (const [key, list] of here) {
      const [width, faint] = key.split('|')
      parts.push(`<path class="p${faint}" stroke-width="${width}" d="${dotsPath(list)}"/>`)
    }
    shaped.forEach((list, faint) => {
      const d = (['antigravity', 'cursor'] as const)
        .map(kind => shapesPath(kind, list.filter(x => x.kind === kind)))
        .join('')
      if (d) parts.push(`<path class="g${faint ? ' z' : ''}" d="${d}"/>`)
    })
    dotChars += parts.slice(before).reduce((n, part) => n + part.length, 0)
    dotCount += arrived - core
    for (let k = arrived; k < arrived + coming; k++) {
      const row = folder.rows[k]!
      const dot = m.dot[row]!
      const tone = m.rows[row]!.agents > 0 ? '' : ' z'
      const kind = toolOf(m.rows[row]!)
      parts.push(
        kind === 'antigravity' || kind === 'cursor'
          ? `<path class="c${tone}" style="--b:${sec(m.at[row]!)}" d="${shapePath(kind, dot.x, dot.y, dot.r)}"/>`
          : kind === 'codex'
          ? `<rect class="c${tone}" style="--b:${sec(m.at[row]!)}" x="${f(dot.x - dot.r * 0.85, 1)}" y="${f(dot.y - dot.r * 0.85, 1)}" width="${f(dot.r * 1.7)}" height="${f(dot.r * 1.7)}"/>`
          : `<circle class="c${tone}" style="--b:${sec(m.at[row]!)}" cx="${f(dot.x, 1)}" cy="${f(dot.y, 1)}" r="${f(dot.r)}"/>`,
      )
    }
    parts.push(isFaded ? '</g>' : '', named, '</g>')
    out.push(parts.join(''))
  })

  // The date, top left. While it plays, each day's label shows for its day.
  const dates: string[] = []
  const dateAt = (extra: string) =>
    `<text class="ink${extra}" fill="${INK}" x="14" y="25" font-size="15" font-weight="600"`
  if (playing) {
    const firstDay = Math.floor(day)
    const lastDay = Math.min(n - 1, Math.ceil(until) - 1)
    for (let i = firstDay; i <= lastDay; i++) {
      const from = Math.max(day, i)
      const to = Math.min(until, i + 1)
      dates.push(
        `${dateAt(i === lastDay ? ' dy ls' : ' dy')} style="--b:${sec(from)};--d:${f(Math.max(0.01, (to - from) / o.rate))}s">${esc(o.dayLabel(i))}</text>`,
      )
    }
  } else {
    const i = clamp(Math.ceil(day) - 1, 0, n - 1)
    dates.push(`${dateAt('')}>${esc(o.dayLabel(i))}</text>`)
  }

  const strip = activityPart(m, W, H, day, until, span, playing, css)
  const head = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H + strip.height}" viewBox="0 0 ${W} ${H + strip.height}" ${FONT}>`,
    `<style>${css.join('')}</style>`,
    panelSvg(W, H + strip.height, (top + (H - top) / 2) / (H + strip.height)),
    world,
    ...[...plain].map(([size, d]) => `<path class="nr" fill="none" stroke-opacity=".3" stroke-width="${size}" stroke-linecap="round" d="${d}"/>`),
    ...out,
  ]
  // Ties go between these two: over the folders, under the date.
  const tail = ['</g>', ...dates, strip.body, '</svg>']
  const size = [...head, ...tail].reduce((n, part) => n + part.length, 0)
  return { head, tail, size, day, until, keep, arrived: arrivedAll, dotChars, dotCount, cored }
}

/** How far out a folder's first `count` chats reach. */
function coreRadius(m: HistoryModel, rows: readonly number[], count: number): number {
  let r = 0
  for (let k = 0; k < count; k++) {
    const dot = m.dot[rows[k]!]!
    r = Math.max(r, Math.hypot(dot.x, dot.y) + dot.r)
  }
  return r
}

/** Activity per day under the folders, the playhead gliding along it. */
function activityPart(
  m: HistoryModel,
  W: number,
  y0: number,
  day: number,
  until: number,
  span: number,
  playing: boolean,
  css: string[],
): { body: string; height: number } {
  const n = Math.max(1, m.days.length)
  const plot = 44
  const h = 68
  const bw = (W - 2 * PAD) / n
  const x = (at: number) => PAD + clamp(at, 0, n) * bw
  const values = m.days.map(d => d.tools + d.agents * 20)
  const peak = Math.max(1, ...values.map(v => Math.sqrt(v)))
  const bar = Math.max(0.8, bw - (bw > 3 ? 1 : 0))
  const all: string[] = []
  const agents: string[] = []
  m.days.forEach((d, i) => {
    const v = values[i]!
    if (v <= 0) return
    const full = Math.max(1.5, (Math.sqrt(v) / peak) * (plot - 4))
    const mid = f(x(i) + bar / 2, 1)
    all.push(`M${mid} ${2 + plot}v${f(-full, 1)}`)
    const share = Math.min(1, (d.agents * 20) / v)
    if (share > 0) agents.push(`M${mid} ${2 + plot}v${f(-full * share, 1)}`)
  })
  const out: string[] = [
    `<g transform="translate(0 ${y0})">`,
    `<rect x="${PAD}" y="2" width="${W - 2 * PAD}" height="${plot}" rx="4" class="ink" fill="${INK}" fill-opacity=".07"/>`,
    `<mask id="hm" maskUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${h}"><rect width="${W}" height="${h}" fill="#555"/><rect class="pw" x="${-W}" width="${W}" height="${h}" fill="#fff"${playing ? '' : ` transform="translate(${f(x(day), 1)} 0)"`}/></mask>`,
    '<g mask="url(#hm)">',
    `<path class="rule" fill="none" stroke="${INK}" stroke-opacity=".8" stroke-width="${f(bar, 1)}" d="${all.join('')}"/>`,
    `<path fill="none" stroke="${PALETTE[0]}" stroke-width="${f(bar, 1)}" d="${agents.join('')}"/>`,
    '</g>',
  ]
  for (const mark of m.marks) {
    const mx = x(mark.day)
    out.push(
      `<line x1="${f(mx, 1)}" y1="${plot + 2}" x2="${f(mx, 1)}" y2="${plot + 6}" class="rule" stroke="${INK}" stroke-opacity=".5"/>`,
      `<text x="${f(Math.min(mx + 2, W - 38), 1)}" y="${h - 7}" font-size="9.5" class="dim" fill="${INK}">${esc(mark.text)}</text>`,
    )
  }
  out.push(
    `<g class="ph"${playing ? '' : ` transform="translate(${f(x(day), 1)} 0)"`}><line y1="0" y2="${plot + 4}" stroke="${MAIN_COLOR}" stroke-width="1.6"/><circle cy="3" r="3.2" fill="${MAIN_COLOR}"/></g>`,
    '</g>',
  )
  if (playing) {
    css.push(
      `.ph,.pw{transform:translateX(${f(x(day), 1)}px);--to:${f(x(until), 1)}px;animation:go ${f(span)}s linear forwards}`,
    )
  }
  return { body: out.join(''), height: h }
}

/** Characters a disc's name keeps: a section's runs longer, as "Personal · X" names differ only at the end. */
const nameRoom = (folder: Folder): number => (folder.isSection ? 26 : 18)

/** Where a folder's name goes: its size, and which side of the disc it sits on. */
export type NameSpot = { size: number; side: NameSide; isHome: boolean; isBelow: boolean }
type NameSide = 'above' | 'below' | 'right' | 'left'

const SIDES: readonly NameSide[] = ['above', 'below', 'right', 'left']

/** The centre of a name's box, in picture pixels, on one side of its disc. */
function nameAt(x: number, y: number, r: number, side: NameSide, size: number, half: number) {
  const at = {
    above: { x, y: y - r - size * 0.5 - 4 },
    below: { x, y: y + r + size * 0.5 + 3 },
    right: { x: x + r + half + 2, y },
    left: { x: x - r - half - 2, y },
  }
  return at[side]
}

/**
 * Every folder's name, placed with everything in view: the biggest folders
 * write theirs larger; a name that would land on one already placed tries
 * under its disc, then beside it, then smaller, and only then is left out.
 */
export function placeNames(m: HistoryModel, scale: number): (NameSpot | false)[] {
  // One picture may be drawn several times over until it fits: its names stay put.
  const last = namesPlaced.get(m)
  if (last?.scale === scale) return last.spots
  const boxes: { x: number; y: number; half: number; h: number }[] = []
  const free = (x: number, y: number, half: number, h: number) =>
    !boxes.some(b => Math.abs(b.x - x) < b.half + half && Math.abs(b.y - y) < (b.h + h) / 2 + 1)
  // A name may not cover another folder's disc of any size worth seeing.
  const discs = m.folders.map((f, k) => ({ k, x: f.x * scale, y: f.y * scale, r: f.radius * scale })).filter(d => d.r >= 2.5)
  const clearOf = (own: number, x: number, y: number, half: number, h: number) => {
    for (const d of discs) {
      if (d.k === own) continue
      const dy = (d.y > y ? d.y - y : y - d.y) - h / 2
      if (dy > d.r) continue
      const dx = (d.x > x ? d.x - x : x - d.x) - half
      if (dx > d.r) continue
      if ((dx > 0 ? dx * dx : 0) + (dy > 0 ? dy * dy : 0) <= d.r * d.r) return false
    }
    return true
  }
  // The biggest folders first, and only a handful: past that, names are noise.
  const order = m.folders.map((_, i) => i).sort((a, b) => m.folders[b]!.radius - m.folders[a]!.radius)
  const spots: (NameSpot | false)[] = m.folders.map(() => false)
  let named = 0
  for (const i of order) {
    const folder = m.folders[i]!
    if (!folder.isNamed || named >= MAX_NAMES) continue
    const isHome = isHomeFolder(folder.name)
    found: for (const size of folder.isMajor ? [11, 9.5] : [9.5]) {
      const half = Math.min(nameRoom(folder), columns(folder.name)) * size * 0.3 + 3
      for (const side of SIDES) {
        const c = nameAt(folder.x * scale, folder.y * scale, folder.radius * scale, side, size, half)
        if (!free(c.x, c.y, half, size + 2) || !clearOf(i, c.x, c.y, half, size + 2)) continue
        boxes.push({ x: c.x, y: c.y, half, h: size + 2 })
        spots[i] = { size, side, isHome, isBelow: side === 'below' }
        named++
        break found
      }
    }
  }
  namesPlaced.set(m, { scale, spots })
  return spots
}

const namesPlaced = new WeakMap<HistoryModel, { scale: number; spots: (NameSpot | false)[] }>()

/** Folder names a history picture writes at most. */
const MAX_NAMES = 14

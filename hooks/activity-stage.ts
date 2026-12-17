// The history's "when was I busy, and on what": chats per week for the
// busiest folders as a streamgraph, and chats per day as a calendar under it.
//
// The picture is drawn from the stored playhead, not the clock: while history
// plays, the playhead and the outlined day move by CSS animation, and the
// source changes only when the stretch it carries runs out, as the map's does.
//
// Pure: data in, a string out, no `$`.

import { isHomeFolder } from './data'
import type { HistoryModel } from './data'
import { clip, esc } from './format'
import { MAIN_COLOR, OTHER_COLOR, PALETTE, SKIN, SPARK_CSS, panelSvg } from './graph'
import { PAD } from './places'
import { historyUntil } from './stage'

const INK = '#7b818c'
const FONT = 'font-family="ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif"'
/** The engine takes at most 131072 characters; stay clear of it. */
export const MAX_ACTIVITY_SOURCE = 126_000
/** Folders with a band of their own; the rest share the grey one. */
export const TOP_FOLDERS = 6
/** Weekday labels down the calendar's left edge, GitHub style. */
const WEEKDAYS = ['', 'Mon', '', 'Wed', '', 'Fri', '']
const GUTTER = 26
/** Points the streamgraph draws at most: past that, weeks are pooled. */
const MAX_POINTS = 110

function f(v: number, digits = 1): string {
  const s = v.toFixed(digits)
  const cut = s.includes('.') ? s.replace(/\.?0+$/, '') : s
  return cut === '-0' ? '0' : cut
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

export type ActivityBand = {
  /** Index into `m.folders`, or -1 for every other folder. */
  folder: number
  name: string
  color: string
  /** Chats active in each bin. */
  values: number[]
  total: number
}

export type ActivityModel = {
  /** Weekday of the first day, Sunday 0: the calendar's first column starts that far down. */
  offset: number
  weeks: number
  /** Weeks pooled into one streamgraph point. */
  bin: number
  /** Bands from the bottom up: Other first, the busiest folders in the middle. */
  bands: ActivityBand[]
  /** Chats active each day. */
  perDay: number[]
  /** The counts at which a day takes the next shade, ascending. */
  levels: number[]
}

const models = new WeakMap<HistoryModel, ActivityModel>()

export function activityModel(m: HistoryModel): ActivityModel {
  const cached = models.get(m)
  if (cached) return cached
  const n = m.days.length
  const offset = new Date(Date.UTC(1970, 0, 1 + m.firstDay)).getUTCDay()
  const weeks = Math.max(1, Math.ceil((n + offset) / 7))
  const bin = Math.max(1, Math.ceil(weeks / MAX_POINTS))
  const bins = Math.ceil(weeks / bin)

  // The busiest folders by chats; a chat with no folder is grey already, so it joins Other.
  const top = m.folders
    .map((folder, i) => ({ i, chats: folder.rows.length, isNone: folder.color === OTHER_COLOR || folder.name.toLowerCase() === 'no folder' }))
    .filter(x => !x.isNone && x.chats > 0)
    .sort((a, b) => b.chats - a.chats || a.i - b.i)
    .slice(0, TOP_FOLDERS)
    .map(x => x.i)
  const bandOf = new Map(top.map((folder, k) => [folder, k]))
  const counts = Array.from({ length: top.length + 1 }, () => Array.from({ length: bins }, () => 0))
  // A chat counts once a bin however many of its days fall in it.
  const seen = Array.from({ length: bins }, () => new Set<number>())
  const perDay = m.days.map((d, i) => {
    const b = Math.floor((i + offset) / 7 / bin)
    for (const s of d.sessions) {
      if (seen[b]!.has(s.row)) continue
      seen[b]!.add(s.row)
      counts[bandOf.get(m.folderOf[s.row]!) ?? top.length]![b]!++
    }
    return d.sessions.length
  })
  const sum = (v: number[]) => v.reduce((a, b) => a + b, 0)
  const own: ActivityBand[] = top.map((folder, k) => ({
    folder,
    name: m.folders[folder]!.name,
    color: m.folders[folder]!.color,
    values: counts[k]!,
    total: sum(counts[k]!),
  }))
  // The busiest band sits in the middle, the next ones either side of it.
  const middle: ActivityBand[] = []
  own.forEach((band, k) => (k % 2 === 0 ? middle.push(band) : middle.unshift(band)))
  const other: ActivityBand = {
    folder: -1,
    name: 'Other',
    color: OTHER_COLOR,
    values: counts[top.length]!,
    total: sum(counts[top.length]!),
  }
  const bands = other.total > 0 ? [other, ...middle] : middle

  // Shades by quartile of the busy days, as GitHub's calendar does.
  const busy = perDay.filter(c => c > 0).sort((a, b) => a - b)
  const at = (q: number) => busy[Math.min(busy.length - 1, Math.floor(q * busy.length))] ?? 1
  const levels = [1, at(0.25), at(0.5), at(0.75)]
  for (let k = 1; k < levels.length; k++) levels[k] = Math.max(levels[k]!, levels[k - 1]! + 1)

  const model = { offset, weeks, bin, bands, perDay, levels }
  models.set(m, model)
  return model
}

/** A day's shade: 0 for none, then 1 to 4. */
export function shadeOf(a: ActivityModel, count: number): number {
  if (count <= 0) return 0
  let k = 0
  while (k < a.levels.length - 1 && count >= a.levels[k + 1]!) k++
  return k + 1
}

export type ActivityStageOptions = {
  width: number
  m: HistoryModel
  /** The stored playhead, in days from the first day: not the clock's, so the source holds still. */
  day: number
  isPlaying: boolean
  /** Days played per second of wall time. */
  rate: number
}

export type ActivityStage = {
  svg: string
  height: number
  /** Folders with a band and a name on it, busiest first. */
  named: string[]
}

const SHADES = ['.1', '.3', '.5', '.75', '1']

const ACTIVITY_CSS =
  '.sb{stroke:var(--pn);stroke-width:.6}' +
  '.sl{font-weight:600;text-anchor:middle;paint-order:stroke;stroke:var(--pn);stroke-width:3px;stroke-linejoin:round}' +
  '.sel{fill:none;stroke:#23262c;stroke-width:1.6}' +
  '@media (prefers-color-scheme:dark){.sel{stroke:#f2f3f5}}' +
  '@keyframes go{to{transform:translateX(var(--to))}}'

export function activityStage(o: ActivityStageOptions): ActivityStage {
  const { m } = o
  const a = activityModel(m)
  const n = m.days.length
  const W = o.width
  const day = clamp(o.day, 0, n)
  const playing = o.isPlaying && day < n
  const until = playing ? historyUntil(m, day) : day
  const span = Math.max(0.05, (until - day) / o.rate)
  // The day the "Chats on" list shows: the one the playhead is in.
  const shown = clamp(Math.ceil(day) - 1, 0, n - 1)

  const left = PAD + GUTTER
  const right = W - PAD - 4
  const colW = (right - left) / a.weeks
  const xOf = (at: number) => left + ((clamp(at, 0, n) + a.offset) / 7) * colW
  const cell = Math.max(1.5, Math.min(13, colW - (colW > 4 ? 2 : 0.5)))
  const pitch = Math.min(colW, cell + 2)

  const top = 34
  const streamH = Math.round(clamp(W * 0.36, 130, 230))
  const axisY = top + streamH + 6
  const calY = axisY + 18
  const calH = 7 * pitch
  const H = Math.round(calY + calH + 30)
  const css = [SKIN, SPARK_CSS, ACTIVITY_CSS]
  const body: string[] = []

  // ---- the streamgraph ----
  const bins = a.bands[0]?.values.length ?? 0
  const totals = Array.from({ length: bins }, (_, b) => a.bands.reduce((s, band) => s + band.values[b]!, 0))
  const peak = Math.max(1, ...totals)
  const k = (streamH - 8) / peak
  const mid = top + streamH / 2
  // Each bin at the middle of the weeks it pools, with the edges held flat.
  const binX = (b: number) => left + (b * a.bin + Math.min(a.bin, a.weeks - b * a.bin) / 2) * colW
  const xs = [left, ...Array.from({ length: bins }, (_, b) => binX(b)), right]
  const pad = (v: number[]) => [v[0] ?? 0, ...v, v[v.length - 1] ?? 0]
  // Boundaries, bottom up: the first is the silhouette's lower edge.
  let edge = pad(totals).map(t => mid + (t * k) / 2)
  const edges: number[][] = [edge]
  for (const band of a.bands) {
    const values = pad(band.values)
    edge = edge.map((y, j) => y - values[j]! * k)
    edges.push(edge)
  }
  // Horizontal tangents at every point: the curve between two points never
  // overshoots either, so no band goes thinner than nothing.
  const run = (ys: number[], back: boolean): string => {
    const idx = ys.map((_, j) => j)
    if (back) idx.reverse()
    const out: string[] = []
    idx.forEach((j, q) => {
      const x = xs[j]!
      const y = ys[j]!
      if (q === 0) {
        out.push(`${back ? 'L' : 'M'}${f(x)} ${f(y)}`)
        return
      }
      const px = xs[idx[q - 1]!]!
      const py = ys[idx[q - 1]!]!
      const h = (x - px) / 2
      out.push(q === 1 ? `C${f(px + h)} ${f(py)} ${f(x - h)} ${f(y)} ${f(x)} ${f(y)}` : `S${f(x - h)} ${f(y)} ${f(x)} ${f(y)}`)
    })
    return out.join('')
  }
  body.push(`<text class="dim" fill="${INK}" x="${PAD + 4}" y="22" font-size="12" font-weight="600">Chats per ${a.bin > 1 ? `${a.bin} weeks` : 'week'}, by folder</text>`)
  a.bands.forEach((band, b) => {
    const lower = edges[b]!
    const upper = edges[b + 1]!
    const isHome = band.folder >= 0 && isHomeFolder(band.name)
    body.push(
      `<path class="sb" fill="${band.color}" fill-opacity="${band.folder < 0 ? '.45' : isHome ? '.6' : '.85'}" d="${run(upper, false)}${run(lower, true)}Z"/>`,
    )
  })

  // Each folder's name at its widest point, moved along to the next widest
  // when it would land on a name already written.
  const boxes: { x: number; y: number; half: number; h: number }[] = []
  const named: string[] = []
  const labels: string[] = []
  const order = a.bands
    .map((band, b) => ({ band, b }))
    .filter(x => x.band.total > 0)
    .sort((p, q) => (p.band.folder < 0 ? 1 : q.band.folder < 0 ? -1 : q.band.total - p.band.total))
  for (const { band, b } of order) {
    const thick = (j: number) => edges[b]![j]! - edges[b + 1]![j]!
    const spots = xs.map((_, j) => j).slice(1, -1).sort((p, q) => thick(q) - thick(p))
    const text = esc(clip(band.name, 18))
    let placed: { x: number; y: number; size: number } | undefined
    for (const j of spots.slice(0, 12)) {
      const size = clamp(thick(j) * 0.6, 9, 12)
      const half = Math.min(18, band.name.length) * size * 0.29 + 2
      const x = clamp(xs[j]!, left + half, right - half)
      const y = (edges[b]![j]! + edges[b + 1]![j]!) / 2
      if (boxes.some(q => Math.abs(q.x - x) < q.half + half && Math.abs(q.y - y) < (q.h + size) / 2)) continue
      boxes.push({ x, y, half, h: size })
      placed = { x, y, size }
      break
    }
    // Other gives way; every folder of its own keeps a name at its widest point.
    if (!placed && band.folder < 0) continue
    if (!placed) {
      const j = spots[0]!
      const size = clamp(thick(j) * 0.6, 9, 12)
      const half = Math.min(18, band.name.length) * size * 0.29 + 2
      placed = { x: clamp(xs[j]!, left + half, right - half), y: (edges[b]![j]! + edges[b + 1]![j]!) / 2, size }
    }
    labels.push(
      `<text class="sl ink" fill="#23262c" x="${f(placed.x)}" y="${f(placed.y + placed.size * 0.35)}" font-size="${f(placed.size)}">${text}</text>`,
    )
    if (band.folder >= 0) named.push(band.name)
  }
  body.push(...labels)

  // ---- months, under the streamgraph and over the calendar ----
  for (const mark of m.marks) {
    const mx = xOf(mark.day)
    body.push(
      `<line x1="${f(mx)}" y1="${top}" x2="${f(mx)}" y2="${axisY + 2}" class="rule" stroke="${INK}" stroke-opacity=".18"/>`,
      `<text x="${f(Math.min(mx + 2, W - 34))}" y="${axisY + 12}" font-size="9.5" class="dim" fill="${INK}">${esc(mark.text)}</text>`,
    )
  }

  // ---- the calendar: a column a week, Sunday at the top ----
  const cellAt = (i: number) => {
    const slot = i + a.offset
    return { x: left + Math.floor(slot / 7) * colW + (colW - cell) / 2, y: calY + (slot % 7) * pitch }
  }
  const byShade: string[][] = SHADES.map(() => [])
  a.perDay.forEach((count, i) => {
    const c = cellAt(i)
    byShade[shadeOf(a, count)]!.push(`M${f(c.x)} ${f(c.y)}h${f(cell)}v${f(cell)}h-${f(cell)}z`)
  })
  byShade.forEach((cells, s) => {
    if (cells.length === 0) return
    const fill = s === 0 ? `class="ink" fill="${INK}" fill-opacity="${SHADES[0]}"` : `fill="${PALETTE[1]}" fill-opacity="${SHADES[s]}"`
    body.push(`<path ${fill} d="${cells.join('')}"/>`)
  })
  WEEKDAYS.forEach((name, row) => {
    if (name && pitch >= 7) {
      body.push(`<text x="${PAD + 2}" y="${f(calY + row * pitch + cell * 0.85)}" font-size="${f(Math.min(9.5, pitch * 0.9))}" class="dim" fill="${INK}">${name}</text>`)
    }
  })
  // The scale, bottom right.
  const key: string[] = []
  let kx = right - 30 - SHADES.length * 13
  key.push(`<text x="${f(kx - 4)}" y="${H - 12}" font-size="9.5" text-anchor="end" class="dim" fill="${INK}">Less</text>`)
  SHADES.forEach((op, s) => {
    const fill = s === 0 ? `class="ink" fill="${INK}"` : `fill="${PALETTE[1]}"`
    key.push(`<rect x="${f(kx)}" y="${H - 21}" width="10" height="10" rx="2" ${fill} fill-opacity="${op}"/>`)
    kx += 13
  })
  key.push(`<text x="${f(kx + 1)}" y="${H - 12}" font-size="9.5" class="dim" fill="${INK}">More</text>`)
  body.push(...key)
  body.push(
    `<text x="${PAD + 4}" y="${H - 12}" font-size="9.5" class="dim" fill="${INK}">Chats per day</text>`,
  )

  // ---- the playhead and the outlined day ----
  const ring = (c: { x: number; y: number }) => `translate(${f(c.x - 1)}px,${f(c.y - 1)}px)`
  const sel = `<rect class="sel cl" x="0" y="0" width="${f(cell + 2)}" height="${f(cell + 2)}" rx="2"`
  const head = `<g class="ph"><line y1="${top}" y2="${f(calY + calH)}" stroke="${MAIN_COLOR}" stroke-width="1.6"/><circle cy="${top}" r="3.2" fill="${MAIN_COLOR}"/></g>`
  if (playing) {
    // The outline steps from day to day, held on each until the next begins.
    const first = clamp(Math.ceil(day) - 1, 0, n - 1)
    const last = clamp(Math.ceil(until) - 1, first, n - 1)
    const stops: string[] = []
    for (let i = first; i <= last; i++) {
      const at = until > day ? clamp(((Math.max(day, i) - day) / (until - day)) * 100, 0, 100) : 0
      stops.push(`${f(at)}%{transform:${ring(cellAt(i))}}`)
    }
    if (last > first || stops.length === 1) stops.push(`100%{transform:${ring(cellAt(last))}}`)
    css.push(
      `.cl{transform:${ring(cellAt(first))};animation:cl ${f(span, 2)}s steps(1,end) forwards}@keyframes cl{${stops.join('')}}`,
      `.ph{transform:translateX(${f(xOf(day))}px);--to:${f(xOf(until))}px;animation:go ${f(span, 2)}s linear forwards}`,
    )
    body.push(`${sel}/>`, head)
  } else {
    css.push(`.cl{transform:${ring(cellAt(shown))}}.ph{transform:translateX(${f(xOf(day))}px)}`)
    body.push(`${sel}/>`, head)
  }

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" ${FONT}>`,
    `<style>${css.join('')}</style>`,
    panelSvg(W, H, 0.35),
    ...body,
    '</svg>',
  ].join('')
  return { svg, height: H, named }
}

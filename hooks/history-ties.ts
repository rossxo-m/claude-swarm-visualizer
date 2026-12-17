/**
 * Ties on the history map, drawn inside a size budget.
 *
 * The pane takes an SVG of limited length, so ties are chosen to fit the room
 * the rest of the picture leaves: forks first, then started, messaged and
 * continued ties in turn, so every kind shows when there is room for some of each. Several
 * ties between the same two folders are drawn as one thicker arc.
 */
import type { HistoryModel } from './data'
import { pathNums } from './stage-paths'

export const TIE_KINDS = ['started', 'forked', 'messaged', 'continued'] as const

/** A tie (or a bundle of them) as two ends in world space. */
type Segment = { x0: number; y0: number; x1: number; y1: number; isCurve: boolean }

/** Stroke widths for a bundle of 1, 2-3, 4-9 and 10 or more ties. */
const BUNDLE_WIDTHS = [0.11, 0.2, 0.32, 0.5]
const bucketOf = (count: number) => (count >= 10 ? 3 : count >= 4 ? 2 : count >= 2 ? 1 : 0)

/** Rough length of a segment once written: what the budget counts against. */
const COST = { line: 16, curve: 26, element: 48 }

export type TieOptions = {
  m: HistoryModel
  day: number
  until: number
  rate: number
  /** Characters the ties may take. */
  room: number
}

export type TiePicture = { svg: string; drawn: number; wanted: number }

/** Path data for segments, each moved to from the end of the last. */
export function segmentsPath(list: readonly Segment[]): string {
  const t = (v: number) => Math.round(v * 10)
  let out = ''
  let px = 0
  let py = 0
  const sorted = [...list].sort((a, b) => Math.round(a.y0) - Math.round(b.y0) || a.x0 - b.x0)
  sorted.forEach((s, i) => {
    const [x0, y0, x1, y1] = [t(s.x0), t(s.y0), t(s.x1), t(s.y1)]
    out += i === 0 ? `M${pathNums([x0, y0])}` : `m${pathNums([x0 - px, y0 - py])}`
    if (s.isCurve) {
      const cx = Math.round((x0 + x1) / 2 - (y1 - y0) * 0.14)
      const cy = Math.round((y0 + y1) / 2 + (x1 - x0) * 0.14)
      out += `q${pathNums([cx - x0, cy - y0, x1 - x0, y1 - y0])}`
    } else out += `l${pathNums([x1 - x0, y1 - y0])}`
    px = x1
    py = y1
  })
  return out
}

function endsOf(m: HistoryModel, a: number, b: number): Segment {
  const fa = m.folders[m.folderOf[a]!]!
  const fb = m.folders[m.folderOf[b]!]!
  const da = m.dot[a]!
  const db = m.dot[b]!
  return { x0: fa.x + da.x, y0: fa.y + da.y, x1: fb.x + db.x, y1: fb.y + db.y, isCurve: fa !== fb }
}

/** A tie or bundle at rest: `ties` is how many it stands for. */
type Settled = { seg: Segment; width: number; cost: number; ties: number }

/** Ties already there, per kind, in drawing priority; bundles between folders. */
function settledTies(m: HistoryModel, day: number): Settled[][] {
  const byKind: Settled[][] = TIE_KINDS.map(() => [])
  const bundles = new Map<string, { kind: number; fa: number; fb: number; count: number; first: Segment }>()
  for (const link of m.links) {
    if (link.at > day) break
    const kind = TIE_KINDS.indexOf(link.kind)
    const fa = m.folderOf[link.a]!
    const fb = m.folderOf[link.b]!
    const seg = endsOf(m, link.a, link.b)
    if (fa === fb) {
      byKind[kind]!.push({ seg, width: 0, cost: COST.line, ties: 1 })
      continue
    }
    const key = `${kind}:${Math.min(fa, fb)}:${Math.max(fa, fb)}`
    const bundle = bundles.get(key)
    if (bundle) bundle.count++
    else bundles.set(key, { kind, fa, fb, count: 1, first: seg })
  }
  for (const b of bundles.values()) {
    const A = m.folders[b.fa]!
    const B = m.folders[b.fb]!
    // A lone tie keeps its two chats; a bundle runs folder to folder.
    const seg = b.count === 1 ? b.first : { x0: A.x, y0: A.y, x1: B.x, y1: B.y, isCurve: true }
    byKind[b.kind]!.push({ seg, width: bucketOf(b.count), cost: COST.curve, ties: b.count })
  }
  // Heavier bundles first: when room runs short, the busiest routes stay.
  byKind.forEach(list => list.sort((a, b) => b.width - a.width))
  return byKind
}

/** Forks first, then the other kinds in turn, until the room is spent. */
function pickInTurn(byKind: Settled[][], room: number): { picked: Settled[][]; spent: number } {
  const picked: Settled[][] = TIE_KINDS.map(() => [])
  const next = TIE_KINDS.map(() => 0)
  let spent = 0
  const take = (kind: number): boolean => {
    const item = byKind[kind]![next[kind]!]
    if (!item || spent + item.cost > room) return false
    picked[kind]!.push(item)
    next[kind]!++
    spent += item.cost
    return true
  }
  while (take(1));
  let moved = true
  while (moved) {
    moved = false
    for (const kind of [0, 2, 3]) moved = take(kind) || moved
  }
  return { picked, spent }
}

function settledSvg(picked: Settled[][]): string {
  const parts: string[] = []
  picked.forEach((list, kind) => {
    BUNDLE_WIDTHS.forEach((width, bucket) => {
      const segs = list.filter(s => s.width === bucket).map(s => s.seg)
      if (segs.length === 0) return
      const stroke = bucket === 0 ? '' : ` stroke-width="${width}"`
      parts.push(`<path class="k k${kind}"${stroke} d="${segmentsPath(segs)}"/>`)
    })
  })
  return parts.join('')
}

/** Ties still to come while it plays: the first ones drawn singly, the rest in batches. */
function comingSvg(o: TieOptions, room: number): { svg: string; drawn: number; wanted: number; spent: number } {
  const { m, day, until, rate } = o
  const sec = (at: number) => Math.max(0, (at - day) / rate)
  const single: string[] = []
  const later = new Map<string, Segment[]>()
  let spent = 0
  let drawn = 0
  let wanted = 0
  for (const link of m.links) {
    if (link.at > until) break
    if (link.at <= day) continue
    wanted++
    const kind = TIE_KINDS.indexOf(link.kind)
    const seg = endsOf(m, link.a, link.b)
    const isSingle = single.length < 260 && spent + COST.element + COST.curve <= room
    const cost = isSingle ? COST.element + COST.curve : COST.curve
    if (spent + cost > room) continue
    spent += cost
    drawn++
    if (isSingle) {
      single.push(`<path class="k k${kind} kn" pathLength="1" style="--b:${(Math.round(sec(link.at) * 100) / 100).toString()}s" d="${segmentsPath([seg])}"/>`)
      continue
    }
    const key = `${kind}|${Math.floor(sec(link.at) * 2) / 2}`
    later.set(key, [...(later.get(key) ?? []), seg])
  }
  const batches = [...later].map(([key, segs]) => {
    const [kind, at] = key.split('|')
    return `<path class="k k${kind} kf" style="--b:${at}s" d="${segmentsPath(segs)}"/>`
  })
  return { svg: single.join('') + batches.join(''), drawn, wanted, spent }
}

function tiesWithin(o: TieOptions): TiePicture {
  const byKind = settledTies(o.m, o.day)
  // Ties to come are what moves while it plays: they get the room first.
  const coming = comingSvg(o, o.room)
  const { picked } = pickInTurn(byKind, o.room - coming.spent)
  const count = (lists: Settled[][]) => lists.reduce((n, list) => n + list.reduce((k, x) => k + x.ties, 0), 0)
  return {
    svg: settledSvg(picked) + coming.svg,
    drawn: count(picked) + coming.drawn,
    wanted: count(byKind) + coming.wanted,
  }
}

/** Every tie that fits in the room, and how many were wanted. */
export function historyTies(o: TieOptions): TiePicture {
  // Room is counted by a rough length per tie; written out they may run
  // longer, so the room asked for shrinks until they truly fit.
  let ties = tiesWithin(o)
  for (let room = o.room; ties.svg.length > o.room && room > 0; ) {
    room = Math.floor((room * o.room * 0.95) / ties.svg.length)
    ties = { ...tiesWithin({ ...o, room }), wanted: ties.wanted }
  }
  return ties
}

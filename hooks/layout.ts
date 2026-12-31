// Where things sit. Pure geometry in world units: no drawing, no `$`.
//
// Both replays grow outward from a centre: what came first sits inside, what
// came later lands further out, and nothing moves once placed. A view that
// zooms out as the swarm grows then shows the growth itself.

/** The golden angle: each next spot turns by it, which fills a disc evenly. */
export const GOLD = Math.PI * (3 - Math.sqrt(5))

/**
 * Places circles in the order given, each on the first free spot of a
 * sunflower spiral out from the centre, so that none overlap.
 *
 * `spot` is the area one candidate spot stands for: small for a tight search,
 * near a circle's own footprint when most circles are the same size. `hole`
 * keeps the centre clear for something already drawn there.
 */
export function pack(
  radii: readonly number[],
  gap: number,
  spot: number,
  hole = 0,
): { x: number[]; y: number[] } {
  const x: number[] = []
  const y: number[] = []
  let widest = hole
  let narrowest = Number.POSITIVE_INFINITY
  for (const r of radii) {
    widest = Math.max(widest, r)
    narrowest = Math.min(narrowest, r)
  }
  // A grid as coarse as the widest pair: a circle's rivals are in the nine
  // cells around it.
  const size = Math.max(1, 2 * widest + gap)
  const grid = new Map<number, number[]>()
  const px: number[] = []
  const py: number[] = []
  const pr: number[] = []
  const cellOf = (v: number) => Math.floor(v / size)
  const keyOf = (cx: number, cy: number) => (cx + 8192) * 16384 + (cy + 8192)
  const put = (qx: number, qy: number, r: number) => {
    const i = px.length
    px.push(qx)
    py.push(qy)
    pr.push(r)
    const key = keyOf(cellOf(qx), cellOf(qy))
    const cell = grid.get(key)
    if (cell) cell.push(i)
    else grid.set(key, [i])
  }
  // 0 when a circle of radius r fits there, 1 when it does not, 2 when not even
  // the smallest would, now or later.
  const clash = (qx: number, qy: number, r: number): 0 | 1 | 2 => {
    const cx = cellOf(qx)
    const cy = cellOf(qy)
    let found: 0 | 1 = 0
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const cell = grid.get(keyOf(cx + dx, cy + dy))
        if (!cell) continue
        for (const j of cell) {
          const ox = qx - px[j]!
          const oy = qy - py[j]!
          const apart = ox * ox + oy * oy
          const least = narrowest + pr[j]! + gap
          if (apart < least * least) return 2
          const need = r + pr[j]! + gap
          if (apart < need * need) found = 1
        }
      }
    }
    return found
  }
  if (hole > 0) put(0, 0, hole)

  // Spots passed over that a smaller circle may still take, nearest the centre
  // first; past them, every spot from `next` on is untried. A spot inside a
  // placed circle is dropped for good: trying those again for each circle took
  // most of the time.
  let open: { x: number; y: number }[] = []
  let next = 0
  let last = Number.POSITIVE_INFINITY
  // Those before this one were too tight for a circle no larger than this.
  let from = 0
  for (const r of radii) {
    if (r < last) from = 0
    last = r
    let at: { x: number; y: number } | undefined
    const kept = open.slice(0, from)
    let k = from
    for (; k < open.length && !at; k++) {
      const spotAt = open[k]!
      const hit = clash(spotAt.x, spotAt.y, r)
      if (hit === 0) at = spotAt
      else if (hit === 1) kept.push(spotAt)
    }
    from = kept.length
    for (; k < open.length; k++) kept.push(open[k]!)
    open = kept
    for (let tries = 0; tries < 60_000 && !at; tries++) {
      const rad = Math.sqrt(hole * hole + (next * spot) / Math.PI)
      const ang = next * GOLD
      next++
      const spotAt = { x: rad * Math.cos(ang), y: rad * Math.sin(ang) }
      const hit = clash(spotAt.x, spotAt.y, r)
      if (hit === 0) at = spotAt
      else if (hit === 1) {
        open.push(spotAt)
        from = open.length
      }
    }
    // No room in 60,000 more spots: the outermost of them, on top of another.
    at ??= open[open.length - 1] ?? { x: 0, y: 0 }
    put(at.x, at.y, r)
    x.push(at.x)
    y.push(at.y)
  }
  return { x, y }
}

export type SwarmLayout = {
  /** Per agent, the main loop first. */
  x: number[]
  y: number[]
  r: number[]
  /** A handful of agents: a tree of rows, a name for each. */
  isRing: boolean
  /** How far the furthest agent's rim is from the main loop. */
  reach: number
  /** Per agent in a tree: 1 (every row sits right of the trunk); else 0. */
  side: number[]
  /** In a tree: how far right the rows reach and half their height. Else the reach. */
  halfW: number
  halfH: number
  /** Per agent: the agent its link comes from, 0 for the main loop. */
  up: number[]
  /** A crowd: its groups round the ring, rows of dots, and which dots carry a link. */
  groups?: RadialGroup[]
  group?: number[]
  pitch?: number
  rows?: number
  lead?: boolean[]
}

export type RadialGroup = { name: string; mid: number; from: number; to: number; members: number[]; outer: number }

/** Up to this many agents each get a row and a name on the picture. */
export const RING_MAX = 16
/** The main loop's radius in a crowd, where the ring of dots has radius 1. */
export const MAIN_R = 0.09

/**
 * A tree, in world units (a unit is about twelve pixels): the main loop at
 * the origin, one trunk to its right, each agent a row off the trunk, an agent
 * started by another a step further in under it.
 */
export const TREE = { mainR: 1.3, leafR: 1, trunk: 2.6, col: 4.7, indent: 2.1, pitch: 2.7, bend: 0.85, quiet: 0.62 }

/**
 * How big a node is by the tokens in its context, on one fixed log scale for
 * every chat (the Codex Swarm Companion's), full at about 320K. A missing
 * reading draws at the smallest size.
 */
export function tokenFraction(tokens: number | undefined): number {
  if (tokens === undefined || !Number.isFinite(tokens) || tokens <= 0) return 0
  return Math.min(1, Math.log1p(tokens / 2000) / Math.log1p(160))
}

/** A node's radius at `max` for a full context: never under half of it. */
export function sizedR(max: number, tokens: number | undefined): number {
  const min = Math.min(0.82 * max, Math.max(0.187 * max, 0.54 * max))
  return min + (max - min) * tokenFraction(tokens)
}

/**
 * A handful of agents as rows off one trunk, in the order they started; an
 * agent started by another sits right under it, indented, on a trunk of its
 * own. Rows are centred on the main loop.
 */
export function layoutTree(
  parents: readonly number[],
  starts: readonly number[],
  tokens?: readonly (number | undefined)[],
  /** Per agent: a short row, `TREE.quiet` of a full one, its node smaller. */
  short?: readonly boolean[],
): SwarmLayout {
  const n = parents.length
  const x: number[] = new Array<number>(n).fill(0)
  const y: number[] = new Array<number>(n).fill(0)
  const r: number[] = new Array<number>(n).fill(TREE.leafR)
  const up: number[] = new Array<number>(n).fill(0)
  r[0] = sizedR(TREE.mainR, tokens?.[0])
  const byStart = (a: number, b: number) => (starts[a] ?? 0) - (starts[b] ?? 0) || a - b
  const kids: number[][] = Array.from({ length: n }, () => [])
  for (let i = 1; i < n; i++) {
    const p = parents[i] ?? 0
    kids[p > 0 && p < n && p !== i ? p : 0]!.push(i)
  }
  for (const list of kids) list.sort(byStart)
  const rows: { i: number; depth: number }[] = []
  const seen = new Set<number>([0])
  const walk = (i: number, depth: number, from: number) => {
    if (seen.has(i)) return
    seen.add(i)
    up[i] = from
    rows.push({ i, depth })
    for (const kid of kids[i]!) walk(kid, depth + 1, i)
  }
  for (const top of kids[0]!) walk(top, 0, 0)
  // An agent whose parents never reach the main loop hangs off it anyway.
  for (let i = 1; i < n; i++) walk(i, 0, 0)

  let halfW = r[0]!
  let halfH = r[0]!
  let reach = r[0]!
  // Rows stack top to bottom, each as tall as it is, centred on the main loop.
  const tall = rows.map(({ i }) => (short?.[i] ? TREE.quiet : 1) * TREE.pitch)
  let at = -tall.reduce((a, b) => a + b, 0) / 2
  rows.forEach(({ i, depth }, j) => {
    const max = (depth === 0 ? TREE.leafR : 0.86) * (short?.[i] ? 0.72 : 1)
    r[i] = sizedR(max, tokens?.[i])
    x[i] = TREE.col + depth * TREE.indent
    y[i] = at + tall[j]! / 2
    at += tall[j]!
    halfW = Math.max(halfW, x[i]! + max)
    halfH = Math.max(halfH, Math.abs(y[i]!) + max)
    reach = Math.max(reach, Math.hypot(x[i]!, y[i]!) + max)
  })
  return { x, y, r, isRing: true, reach, side: new Array<number>(n).fill(1), halfW, halfH, up }
}

/**
 * A tree link in world units, `n` writing each number: from the main loop
 * along to the trunk, round a rounded corner, down the trunk, round another
 * and out to the row; or from a parent agent straight down and out.
 */
export function treePath(L: SwarmLayout, i: number, n: (v: number) => string, gap = 0.2): string {
  const p = L.up[i] ?? 0
  const y = L.y[i]!
  const ex = L.x[i]! - L.r[i]! - gap
  if (p <= 0) {
    const sx = L.r[0]! + gap
    const tx = TREE.trunk
    if (Math.abs(y) < 0.01) return `M${n(sx)} 0H${n(ex)}`
    const sg = Math.sign(y)
    const b = Math.min(TREE.bend, Math.abs(y) / 2)
    return `M${n(sx)} 0H${n(tx - b)}Q${n(tx)} 0 ${n(tx)} ${n(sg * b)}V${n(y - sg * b)}Q${n(tx)} ${n(y)} ${n(tx + b)} ${n(y)}H${n(ex)}`
  }
  const px = L.x[p]!
  const sy = L.y[p]! + L.r[p]! + gap
  const b = Math.min(TREE.bend, Math.max(0.01, y - sy))
  return `M${n(px)} ${n(sy)}V${n(y - b)}Q${n(px)} ${n(y)} ${n(px + b)} ${n(y)}H${n(ex)}`
}

/** Groups past this many fold into one, so each keeps room for its name. */
export const MAX_GROUPS = 8

/**
 * A crowd round the main loop: its agents grouped (by folder, by the chat that
 * started them, by type), each group an arc of the ring with a gap between,
 * dots in rows outward, the first to start nearest the start of the arc.
 * The ring has radius 1 and fills the picture from the first agent to the
 * last, so nothing moves or rescales as the swarm grows.
 */
export function layoutRadial(
  groupOf: readonly number[],
  names: readonly string[],
  starts: readonly number[],
): SwarmLayout {
  const n = groupOf.length
  const byStart = (a: number, b: number) => (starts[a] ?? 0) - (starts[b] ?? 0) || a - b
  const members: number[][] = names.map(() => [])
  for (let i = 1; i < n; i++) members[groupOf[i] ?? 0]?.push(i)
  const used = members.map((list, g) => ({ list: list.sort(byStart), g })).filter(m => m.list.length > 0)
  // Biggest first round the ring from the top, clockwise.
  used.sort((a, b) => b.list.length - a.list.length || byStart(a.list[0]!, b.list[0]!))
  const G = used.length
  const gap = G > 1 ? 0.09 : 0
  const room = Math.PI * 2 - G * gap
  // One row round the ring while the dots keep a clear gap; only a crowd
  // too big for that stacks rows outward, as few as will do.
  const MIN_PITCH = 0.045
  let rows = 1
  let pitch = 0
  for (let k = 1; k <= 80; k++) {
    const cols = used.reduce((c, m) => c + Math.ceil(m.list.length / k), 0)
    const p = Math.min(0.11, room / Math.max(1, cols))
    if (k > 1 && (k - 1) * p > 0.34) break
    rows = k
    pitch = p
    if (p >= MIN_PITCH) break
  }
  const spans = used.map(m => Math.ceil(m.list.length / rows) * pitch)
  const extra = (room - spans.reduce((a, b) => a + b, 0)) / Math.max(1, G)
  const x: number[] = new Array<number>(n).fill(0)
  const y: number[] = new Array<number>(n).fill(0)
  const r: number[] = new Array<number>(n).fill(pitch * 0.34)
  const up: number[] = new Array<number>(n).fill(0)
  const lead: boolean[] = new Array<boolean>(n).fill(false)
  const group: number[] = new Array<number>(n).fill(-1)
  r[0] = MAIN_R
  const groups: RadialGroup[] = []
  let at = -Math.PI / 2 - (spans[0] ?? 0) / 2
  used.forEach((m, k) => {
    const from = at
    m.list.forEach((i, idx) => {
      const col = Math.floor(idx / rows)
      const row = idx % rows
      const ang = from + (col + 0.5) * pitch
      const rad = 1 + row * pitch
      x[i] = rad * Math.cos(ang)
      y[i] = rad * Math.sin(ang)
      lead[i] = row === 0
      group[i] = k
    })
    const to = from + spans[k]!
    const deep = Math.min(rows, m.list.length)
    groups.push({ name: names[m.g] ?? '', mid: (from + to) / 2, from, to, members: m.list, outer: 1 + (deep - 1) * pitch + pitch * 0.34 })
    at = to + gap + extra
  })
  const reach = 1 + (rows - 1) * pitch + pitch * 0.34
  return { x, y, r, isRing: false, reach, side: new Array<number>(n).fill(0), halfW: reach, halfH: reach, up, groups, group, pitch, rows, lead }
}

/** A crowd's link: from the main loop, bundled along its group's middle, to the ring. */
export function radialPath(L: SwarmLayout, i: number, n: (v: number) => string): string {
  const g = L.groups![L.group![i]!]!
  const ang = Math.atan2(L.y[i]!, L.x[i]!)
  const end = 1 - L.r[i]! - (L.pitch ?? 0.1) * 0.2
  const c = 0.46
  return `M0 0Q${n(c * Math.cos(g.mid))} ${n(c * Math.sin(g.mid))} ${n(end * Math.cos(ang))} ${n(end * Math.sin(ang))}`
}

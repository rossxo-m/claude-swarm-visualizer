/** Compact path data: numbers in tenths, each shape moved to from the last. */

/** A number as short as it can be written. */
function f(v: number, digits = 2): string {
  const s = v.toFixed(digits)
  const cut = s.includes('.') ? s.replace(/\.?0+$/, '') : s
  return cut === '-0' ? '0' : cut
}

/** Tenths written as short as path data allows: 5 -> .5, -15 -> -1.5. */
function tenths(t: number): string {
  const s = f(t / 10, 1)
  return s.replace(/^(-?)0\./, '$1.')
}

/** Numbers in tenths for path data, with a space only where one is needed. */
export function pathNums(values: readonly number[]): string {
  let out = ''
  let hadDot = false
  values.forEach((v, i) => {
    const s = tenths(v)
    if (i > 0 && !(s[0] === '-' || (s[0] === '.' && hadDot))) out += ' '
    out += s
    hadDot = s.includes('.')
  })
  return out
}

const toTenths = (v: number) => Math.round(v * 10)

/** Points in rows a unit tall, every other row reversed: each move to the next is short. */
function serpentine<T>(items: readonly T[], xy: (t: T) => readonly [number, number]): T[] {
  const row = (t: T) => Math.round(xy(t)[1])
  return [...items].sort((a, b) => {
    const ra = row(a)
    const rb = row(b)
    if (ra !== rb) return ra - rb
    const dx = xy(a)[0] - xy(b)[0]
    return ra % 2 === 0 ? dx : -dx
  })
}

/** Round dots as one path: each a zero-length stroke, moved to from the last. */
export function dotsPath(points: readonly (readonly [number, number])[]): string {
  let out = ''
  let px = 0
  let py = 0
  serpentine(points, p => p).forEach(([x, y], i) => {
    const tx = toTenths(x)
    const ty = toTenths(y)
    out += i === 0 ? `M${pathNums([tx, ty])}h0` : `m${pathNums([tx - px, ty - py])}h0`
    px = tx
    py = ty
  })
  return out
}

/** Diamonds (Antigravity) or triangles (Cursor) as one path, each moved to from the last. */
export function shapesPath(kind: 'antigravity' | 'cursor', dots: readonly { x: number; y: number; r: number }[]): string {
  let out = ''
  let px = 0
  let py = 0
  serpentine(dots, d => [d.x, d.y]).forEach((d, i) => {
    const a = toTenths(d.r * 1.25)
    const tx = toTenths(d.x)
    const ty = toTenths(d.y) - a
    out += i === 0 ? `M${pathNums([tx, ty])}` : `m${pathNums([tx - px, ty - py])}`
    const w = Math.round(a * 0.95)
    const h = Math.round(a * 1.7)
    out += kind === 'antigravity' ? `l${pathNums([a, a, -a, a, -a, -a])}z` : `l${pathNums([w, h, -2 * w, 0])}z`
    px = tx
    py = ty
  })
  return out
}

// What flows into a chat and out of it: the person's messages, messages
// typed while it was busy (queued), messages from and to other chats, chats
// it started or proposed, and the documents it read and wrote. Drawn as a
// strip: inputs on the left run into the chat at the centre, outputs on the
// right run out of it. Pure: data in, SVG text out, no `$`.

import { clip, esc, plural } from './format'
import { MAIN_COLOR, SKIN, SPARK_CSS, TOOL_LOOK, claudeSparkSvg, panelSvg } from './graph'
import type { ToolKind } from './graph'

export type FlowKind = 'prompt' | 'queued' | 'chat' | 'proposal' | 'doc' | 'file'

/** One thing that came in (way 0) or went out (way 1); `n` times. */
export type FlowItem = {
  at: number
  way: 0 | 1
  kind: FlowKind
  label: string
  n: number
  /** A queued message not yet taken, or a proposed chat not yet started. */
  isWaiting?: boolean
}

/** The replay's rows: [ms, way, kind, label, times]. */
export type FlowRow = [number, number, string, string, number?]

const KINDS: readonly FlowKind[] = ['prompt', 'queued', 'chat', 'proposal', 'doc', 'file']

type KindLook = { color: string; word: string; mark: string }

/** A colour, a word and a mark (strokes in a box from -1 to 1) for each kind. */
const LOOK: Record<FlowKind, KindLook> = {
  prompt: { color: '#d97757', word: 'You', mark: 'M-.7-.55h1.4v.85H-.1L-.5.65V.3H-.7Z' },
  queued: { color: '#f59e0b', word: 'Queued', mark: 'M0-.65a.65.65 0 1 0 0 1.3a.65.65 0 1 0 0-1.3M0-.32V0l.25.18' },
  chat: { color: '#a78bfa', word: 'Chat', mark: 'M-.72-.5h.9v.62h-.6l-.3.25ZM-.1-.05h.82v.6l-.3-.22h-.52Z' },
  proposal: { color: '#a78bfa', word: 'Proposed chat', mark: 'M0-.62V.62M-.62 0H.62' },
  doc: { color: '#3b82f6', word: 'Document', mark: 'M-.5-.7h.62l.38.38V.7H-.5ZM.12-.7v.38h.38M-.28.05h.56M-.28.32h.56' },
  file: { color: '#64748b', word: 'File', mark: 'M-.3-.55-.7 0l.4.55M.3-.55.7 0 .3.55' },
}

/** What one of each is called where they are counted. */
const NOUN: Record<FlowKind, string> = {
  prompt: 'prompt',
  queued: 'queued message',
  chat: 'chat',
  proposal: 'proposed chat',
  doc: 'document',
  file: 'file',
}

export const kindWord = (kind: FlowKind): string => LOOK[kind].word
export const kindColor = (kind: FlowKind): string => LOOK[kind].color

const isKind = (k: string): k is FlowKind => (KINDS as readonly string[]).includes(k)

/** A replay's rows as items, the ones at or before `upTo` ms (all when undefined). */
export function flowFromRows(rows: readonly FlowRow[] | undefined, upTo?: number): FlowItem[] {
  const out: FlowItem[] = []
  for (const row of rows ?? []) {
    const [at, way, kind, label, n] = row
    if (!isKind(kind) || (upTo !== undefined && at > upTo)) continue
    out.push({ at, way: way === 1 ? 1 : 0, kind, label: String(label), n: typeof n === 'number' ? n : 1 })
  }
  return out
}

/** How many came in and went out, by kind: for the picture's words. */
export function flowCounts(items: readonly FlowItem[]): { in: Record<FlowKind, number>; out: Record<FlowKind, number> } {
  const zero = (): Record<FlowKind, number> => ({ prompt: 0, queued: 0, chat: 0, proposal: 0, doc: 0, file: 0 })
  const counts = { in: zero(), out: zero() }
  for (const it of items) counts[it.way === 0 ? 'in' : 'out'][it.kind] += it.n
  return counts
}

/** One sentence on the flow, for the picture's alt text. */
export function flowSentence(items: readonly FlowItem[]): string {
  const c = flowCounts(items)
  const say = (side: Record<FlowKind, number>) =>
    KINDS.filter(k => side[k] > 0)
      .map(k => plural(side[k], NOUN[k]))
      .join(', ')
  const parts = [say(c.in) && `In: ${say(c.in)}`, say(c.out) && `Out: ${say(c.out)}`].filter(Boolean)
  return parts.length > 0 ? parts.join('. ') : 'Nothing has come in or gone out yet'
}

type Chip = { kind: FlowKind; label: string; n: number; isWaiting: boolean; more?: number }

/**
 * The chips one side shows, at most `room`: what waits first, then the
 * newest people and chats, then documents, then a count of code files.
 */
export function sideChips(items: readonly FlowItem[], way: 0 | 1, room: number): Chip[] {
  const mine = items.filter(it => it.way === way)
  const waiting = mine.filter(it => it.isWaiting).reverse()
  const people = mine.filter(it => !it.isWaiting && it.kind !== 'doc' && it.kind !== 'file').reverse()
  const docs = mergeByLabel(mine.filter(it => it.kind === 'doc')).reverse()
  const files = mine.filter(it => it.kind === 'file')
  const fileCount = new Set(files.map(f => f.label)).size
  const ordered: Chip[] = [
    ...waiting.map(it => ({ kind: it.kind, label: it.label, n: it.n, isWaiting: true })),
    ...people.map(it => ({ kind: it.kind, label: it.label, n: it.n, isWaiting: false })),
    ...docs.map(it => ({ kind: it.kind, label: it.label, n: it.n, isWaiting: false })),
  ]
  const fileChip: Chip[] =
    fileCount > 0
      ? [{ kind: 'file', label: `${fileCount} code file${fileCount === 1 ? '' : 's'}`, n: 1, isWaiting: false }]
      : []
  const slots = Math.max(1, room - fileChip.length)
  if (ordered.length <= slots) return [...ordered, ...fileChip]
  const shown = ordered.slice(0, slots - 1)
  const rest = ordered.length - shown.length
  return [...shown, { kind: 'file', label: `${rest} more`, n: 1, isWaiting: false, more: rest }, ...fileChip]
}

function mergeByLabel(items: readonly FlowItem[]): FlowItem[] {
  const seen = new Map<string, FlowItem>()
  for (const it of items) {
    const one = seen.get(it.label)
    seen.set(it.label, one ? { ...one, at: Math.max(one.at, it.at), n: one.n + it.n } : it)
  }
  return [...seen.values()].sort((a, b) => a.at - b.at)
}

const n1 = (v: number) => v.toFixed(1)
const FONT = 'font-family="ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif"'
const INK = '#7b818c'
const CHIP_H = 22
const GAP = 6

/** What waits breathes; Reduce Motion stills it. */
const FLOW_CSS =
  '@keyframes fwt{0%,100%{stroke-opacity:.95}50%{stroke-opacity:.35}}' +
  '@keyframes fwf{from{stroke-dashoffset:12}to{stroke-dashoffset:0}}' +
  '.wt{animation:fwt 1.8s ease-in-out infinite}.fl{animation:fwf 1.1s linear infinite}' +
  '@media (prefers-reduced-motion:reduce){.wt,.fl{animation:none}}'

export type FlowOptions = {
  width: number
  /** The chat is working: its spark thinks and live streams run. */
  isThinking: boolean
  /** The tool the chat ran in: its colour and mark at the centre (Claude's spark by default). */
  tool?: ToolKind
  /** Most chips per side. */
  room?: number
}

/** The strip's height for a number of chips per side. */
export function flowHeight(rows: number): number {
  return Math.max(96, 30 + rows * (CHIP_H + GAP) + 8)
}

function chipSvg(x: number, y: number, w: number, chip: Chip, align: 'start' | 'end'): string {
  const look = LOOK[chip.kind]
  const color = chip.more ? INK : look.color
  const dash = chip.isWaiting ? ' stroke-dasharray="4 3"' : ''
  const cls = chip.isWaiting ? ' class="wt"' : ''
  const count = chip.n > 1 ? ` ×${chip.n}` : ''
  const room = Math.max(4, Math.floor((w - 34) / 6.1) - count.length)
  // Narrow, the dashed border and the clock say it waits; the words go.
  const tag = chip.isWaiting && w >= 180 ? (chip.kind === 'proposal' ? 'Waits to start · ' : 'Waiting · ') : ''
  const text = esc(clip(`${tag}${chip.label}`, room)) + esc(count)
  const markX = align === 'start' ? x + 12 : x + w - 12
  const textX = align === 'start' ? x + 24 : x + w - 24
  return (
    `<g><title>${esc(`${chip.isWaiting ? 'Waiting: ' : ''}${look.word}: ${chip.label}${count}`)}</title>` +
    `<rect x="${n1(x)}" y="${n1(y)}" width="${n1(w)}" height="${CHIP_H}" rx="${CHIP_H / 2}" fill="${color}" fill-opacity="${chip.isWaiting ? 0.06 : 0.12}" stroke="${color}" stroke-opacity=".7"${dash}${cls}/>` +
    (chip.more
      ? ''
      : `<path transform="translate(${n1(markX)} ${n1(y + CHIP_H / 2)}) scale(5.2)" d="${look.mark}" fill="none" stroke="${color}" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`) +
    `<text class="ink" x="${n1(textX)}" y="${n1(y + 15)}" text-anchor="${align}" font-size="10.5" fill="${INK}">${text}</text></g>`
  )
}

/** A curve from a chip's inner edge to the chat at the centre. */
function wireSvg(fromX: number, fromY: number, toX: number, toY: number, color: string, isLive: boolean): string {
  const mid = (fromX + toX) / 2
  const d = `M${n1(fromX)} ${n1(fromY)}C${n1(mid)} ${n1(fromY)} ${n1(mid)} ${n1(toY)} ${n1(toX)} ${n1(toY)}`
  return `<path d="${d}" fill="none" stroke="${color}" stroke-opacity="${isLive ? 0.75 : 0.35}" stroke-width="${isLive ? 1.5 : 1.1}" stroke-linecap="round"${isLive ? ' stroke-dasharray="3 3" class="fl"' : ''}/>`
}

/** The strip: inputs, the chat, outputs. */
export function flowSvg(items: readonly FlowItem[], o: FlowOptions): string {
  const w = Math.max(280, o.width)
  const room = o.room ?? 5
  const left = sideChips(items, 0, room)
  const right = sideChips(items, 1, room)
  const rows = Math.max(1, left.length, right.length)
  const isEmpty = left.length === 0 && right.length === 0
  const h = flowHeight(rows)
  const cx = w / 2
  // Empty, the chat sits higher so its caption fits under it.
  const cy = isEmpty ? 40 : 22 + (h - 22) / 2
  const r = 15
  const chipW = Math.min(230, (w - 2 * r - 64) / 2)
  const look = o.tool && o.tool !== 'claude' ? TOOL_LOOK[o.tool] : undefined
  const color = look ? look.color : MAIN_COLOR
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" ${FONT}><style>${SKIN}${SPARK_CSS}${FLOW_CSS}</style>`,
    panelSvg(w, h, 0.55),
    `<text class="dim" x="12" y="17" font-size="10" font-weight="600" letter-spacing=".6" fill="${INK}">IN</text>`,
    `<text class="dim" x="${n1(w - 12)}" y="17" text-anchor="end" font-size="10" font-weight="600" letter-spacing=".6" fill="${INK}">OUT</text>`,
  ]
  const top = (n: number) => cy - (n * (CHIP_H + GAP) - GAP) / 2
  const place = (chips: Chip[], way: 0 | 1) => {
    const y0 = top(chips.length)
    chips.forEach((chip, i) => {
      const y = y0 + i * (CHIP_H + GAP)
      const x = way === 0 ? 10 : w - 10 - chipW
      const edge = way === 0 ? x + chipW : x
      const c = chip.more ? INK : LOOK[chip.kind].color
      const live = o.isThinking && chip.isWaiting
      out.push(
        way === 0
          ? wireSvg(edge, y + CHIP_H / 2, cx - r - 3, cy, c, live)
          : wireSvg(cx + r + 3, cy, edge, y + CHIP_H / 2, c, live),
      )
      out.push(chipSvg(x, y, chipW, chip, way === 0 ? 'start' : 'end'))
    })
  }
  place(left, 0)
  place(right, 1)
  out.push(
    `<circle class="bg" cx="${n1(cx)}" cy="${n1(cy)}" r="${r}" fill="#f7f7f5"/>`,
    `<circle cx="${n1(cx)}" cy="${n1(cy)}" r="${r}" fill="${color}" fill-opacity=".22" stroke="${color}" stroke-width="2"/>`,
    look
      ? `<path transform="translate(${n1(cx)} ${n1(cy)}) scale(${n1(r * 0.56)})" d="${look.mark}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`
      : claudeSparkSvg(cx, cy, r * 0.62, color, o.isThinking),
  )
  if (isEmpty) {
    out.push(
      `<text class="dim" x="${n1(cx)}" y="${n1(cy + r + 20)}" text-anchor="middle" font-size="10.5" fill="${INK}">Messages and documents appear here</text>`,
    )
  }
  out.push('</svg>')
  return out.join('')
}

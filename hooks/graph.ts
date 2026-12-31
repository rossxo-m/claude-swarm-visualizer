// The drawings, as SVG text. Pure: data in, a string out, no `$`.
//
// A surface gives a drawing no theme, so text takes a mid grey that reads on
// light and dark alike, and a stylesheet lifts it where the frame reports a
// dark scheme. Status colours are mid-tones for the same reason.

import { clip, columns, esc, fmtCount } from './format'
import { MAX_GROUPS, TREE, layoutRadial, layoutTree, radialPath, treePath } from './layout'
import { FLIGHT_CSS, MARK_DOT, countedTileSvg, flightPath, landingX, placeGrid } from './places'

export const MAIN = 'main'
export const MAIN_COLOR = '#d97757'
const INK = '#7b818c'

const STATUS_COLOR: Record<string, string> = {
  running: '#3b82f6',
  pending: '#f59e0b',
  waiting: '#f59e0b',
  completed: '#22c55e',
  failed: '#ef4444',
  killed: '#ef4444',
  // The Codex Swarm Companion's: interrupted is orange, closed and idle grey.
  interrupted: '#f59e0b',
  idle: '#8b919c',
  closed: '#8b919c',
  queued: '#8b919c',
}

/** One colour for whatever runs now: its node's ring and its link. */
export const ACCENT = '#3b82f6'

/** The host's own text colour for a status, which follows its light or dark theme. */
export const textOfStatus = (status: string): string => {
  const kind = TALLIED[status] ?? 'unknown'
  return kind === 'running' ? 'suggestion' : kind === 'waiting' ? 'warning' : kind === 'done' ? 'success' : kind === 'failed' || kind === 'stopped' ? 'error' : 'inactive'
}

/** How light a colour is, as contrast is measured. */
function luminance(rgb: readonly number[]): number {
  const [r, g, b] = rgb.map(v => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}

const darker = new Map<string, string>()

/** A colour darkened until words in it read on the light panel: 4.5 to 1. */
export function onLight(color: string): string {
  const hit = darker.get(color)
  if (hit) return hit
  let rgb = [1, 3, 5].map(i => Number.parseInt(color.slice(i, i + 2), 16))
  if (rgb.some(v => Number.isNaN(v))) return color
  const panel = luminance([0xf7, 0xf7, 0xf5])
  while ((panel + 0.05) / (luminance(rgb) + 0.05) < 4.5) rgb = rgb.map(v => Math.floor(v * 0.94))
  const made = `#${rgb.map(v => v.toString(16).padStart(2, '0')).join('')}`
  darker.set(color, made)
  return made
}

/** A status in a word, for `wordOf`. */
export const STATUS_WORDS: Record<string, string> = {
  running: 'Running',
  pending: 'Waiting',
  waiting: 'Waiting',
  queued: 'Queued',
  completed: 'Done',
  failed: 'Failed',
  killed: 'Stopped',
  interrupted: 'Interrupted',
  idle: 'Idle',
  closed: 'Closed',
  // A chat in another's replay: it stopped, which says nothing of how it went.
  ended: 'Ended',
}

/** A status in a word; anything not known reads Unknown, never Done. */
export const wordOf = (status: string | undefined): string => STATUS_WORDS[status ?? ''] ?? 'Unknown'

const STATUS_GLYPH: Record<string, string> = {
  running: '●',
  pending: '◌',
  waiting: '◌',
  queued: '◌',
  idle: '◐',
  completed: '✓',
  closed: '○',
  ended: '○',
  failed: '✕',
  killed: '■',
  interrupted: '■',
}

/** A status as one character, each telling without its colour. */
export const glyphOf = (status: string | undefined): string => STATUS_GLYPH[status ?? ''] ?? '?'

/** How many agents are in each state, every one of them in exactly one. */
export type Tally = { running: number; waiting: number; idle: number; failed: number; stopped: number; done: number; ended: number; unknown: number }

const TALLIED: Record<string, keyof Tally> = {
  running: 'running',
  pending: 'waiting',
  waiting: 'waiting',
  queued: 'waiting',
  idle: 'idle',
  failed: 'failed',
  killed: 'stopped',
  interrupted: 'stopped',
  completed: 'done',
  closed: 'done',
  ended: 'ended',
}

/** The one count every sentence and picture about a set of agents uses. */
export function tallyOf(list: Iterable<{ status?: string }>): Tally {
  const n: Tally = { running: 0, waiting: 0, idle: 0, failed: 0, stopped: 0, done: 0, ended: 0, unknown: 0 }
  for (const a of list) n[TALLIED[a.status ?? ''] ?? 'unknown']++
  return n
}

/** `2 running · 1 failed · 3 done`: what is not nought, but for `always`. */
export const tallyWords = (n: Tally, always: readonly (keyof Tally)[] = []): string =>
  (Object.keys(n) as (keyof Tally)[])
    .filter(k => n[k] > 0 || always.includes(k))
    .map(k => `${fmtCount(n[k])} ${k}`)
    .join(' · ')

/** Ten hues that hold apart on a dark or a light ground. */
export const PALETTE = [
  '#3b82f6',
  '#22c55e',
  '#f59e0b',
  '#a78bfa',
  '#ec4899',
  '#14b8a6',
  '#f97316',
  '#84cc16',
  '#06b6d4',
  '#ef4444',
] as const
export const OTHER_COLOR = '#7b818c'

export const isLive = (status: string): boolean =>
  status === 'running' || status === 'pending' || status === 'waiting'

export const colorOfStatus = (status: string): string => STATUS_COLOR[status] ?? INK

/** The main loop of a Codex chat: the Swarm Companion's coordinator violet. */
export const CODEX_COLOR = '#a78bfa'
export const ANTIGRAVITY_COLOR = '#60a5fa'
export const CURSOR_COLOR = '#94a3b8'

export type ToolKind = 'claude' | 'codex' | 'antigravity' | 'cursor'

/** Each tool's name, colour and the mark drawn in its chat's main ring (a unit-sized path; Claude's is its spark). */
export const TOOL_LOOK: Record<Exclude<ToolKind, 'claude'>, { name: string; color: string; mark: string }> = {
  codex: { name: 'Codex', color: CODEX_COLOR, mark: 'M0-.6.62.44H-.62Z' },
  antigravity: { name: 'Antigravity', color: ANTIGRAVITY_COLOR, mark: 'M0-.72.72 0 0 .72-.72 0Z' },
  cursor: { name: 'Cursor', color: CURSOR_COLOR, mark: 'M-.42-.66.56.14.04.24.3.7.08.8-.16.34-.42.62Z' },
}

export type Role = 'coordinator' | 'implementer' | 'reviewer' | 'researcher' | 'other'

/**
 * The role an agent type stands for, read the way the Codex Swarm Companion
 * reads it, so one role has one colour in both.
 */
export function roleOf(type: string): Role {
  const words = type
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
  const has = (...names: string[]) => names.some(name => words.includes(name))
  if (has('coordinator', 'orchestrator')) return 'coordinator'
  if (has('reviewer', 'review', 'verifier', 'verification')) return 'reviewer'
  if (has('researcher', 'research', 'explorer', 'explore')) return 'researcher'
  if (has('implementer', 'implementation', 'worker')) return 'implementer'
  return 'other'
}

const ROLE_COLOR: Record<Exclude<Role, 'other'>, string> = {
  coordinator: CODEX_COLOR,
  implementer: '#3b82f6',
  reviewer: '#14b8a6',
  researcher: '#f59e0b',
}

/** A stable colour for a name (an agent type, a project). */
export function colorOfKey(key: string): string {
  // A chat started from another chat keeps the main loop's own colour.
  if (key === 'chat') return MAIN_COLOR
  const role = roleOf(key)
  if (role !== 'other') return ROLE_COLOR[role]
  let hash = 0
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0
  return PALETTE[hash % PALETTE.length]!
}

/**
 * Types that name how an agent was started, not what it does: a workflow's
 * default agent, Codex's plain `agent`, an untyped spawn. Hashed as they are,
 * a chat of 300 workflow agents is one colour (workflow, workflow-subagent and
 * default all land on the same teal).
 */
const GENERIC_TYPES = new Set([
  '',
  'agent',
  'agents',
  'workflow',
  'workflow-subagent',
  'default',
  'subagent',
  'self',
  'task',
  'general-purpose',
])

/** Words in a description that name a role, beyond the ones roleOf reads in a type ("reviewing" counts as "review"). */
const DESC_ROLE: [Exclude<Role, 'other'>, RegExp][] = [
  ['reviewer', /\b(review\w*|verif\w*|audit\w*|check\w*|critiqu\w*|adjudicat\w*|judg\w*|qa)\b/],
  ['researcher', /\b(research\w*|explor\w*|investigat\w*|scan\w*|survey\w*|map|mapping|locat\w*|find|finding|search\w*|prob\w*)\b/],
  ['implementer', /\b(implement\w*|fix\w*|build\w*|writ\w*|refactor\w*|port|porting|migrat\w*|patch\w*|worker)\b/],
  ['coordinator', /\b(coordinat\w*|orchestrat\w*|plan|planner|planning)\b/],
]

/** A model family in a word, for agents whose type says nothing. */
export function modelFamily(model: string): string {
  const m = model.toLowerCase()
  for (const name of ['fable', 'opus', 'sonnet', 'haiku']) if (m.includes(name)) return name
  if (m.startsWith('gpt') || m.startsWith('o3') || m.startsWith('o4') || m.includes('codex')) return 'gpt'
  if (m.includes('gemini')) return 'gemini'
  return ''
}

const MODEL_COLOR: Record<string, string> = {
  fable: '#ec4899',
  opus: '#a78bfa',
  sonnet: '#06b6d4',
  haiku: '#84cc16',
  gpt: '#f97316',
  gemini: '#60a5fa',
}

/**
 * The key an agent is coloured and counted by: its type when the type says
 * what it does; for a generic type, the role its description names
 * (`review:bugs`, `verify:auth.ts`), else its model family; else the type.
 */
export function colorKeyOf(agent: { type?: string; desc?: string; model?: string }): string {
  const type = agent.type ?? ''
  if (!GENERIC_TYPES.has(type.toLowerCase())) return type
  const desc = (agent.desc ?? '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
  for (const [role, re] of DESC_ROLE) if (re.test(desc)) return role
  return modelFamily(agent.model ?? '') || type || 'agent'
}

/** colorOfKey, with model families on fixed hues that keep clear of the roles. */
export const colorOfAgentKey = (key: string): string => MODEL_COLOR[key] ?? colorOfKey(key)

const FONT = 'font-family="ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif"'

/**
 * The colours every picture shares. A picture cannot ask the app for its
 * theme, so each one brings its own ground: an inset panel, light or dark by
 * what the frame reports, and ink chosen for that panel. Panel and ink always
 * agree with each other, whatever the app around them does.
 */
export const SKIN =
  'svg{--ln:#c6cad1;--nd:#9ba1ab;--pn:#f7f7f5}' +
  '.ink{fill:#23262c}.dim{fill:#667085}.rule{stroke:#667085}.ln{stroke:var(--ln)}.nr{stroke:var(--nd)}.nf{fill:var(--nd)}' +
  '.pn{fill:#f7f7f5;stroke:#1f232826}.bg{fill:#f7f7f5}.cut{stroke:#f7f7f5}.pill{fill:#e7e7e3}.gl{stop-color:#fff}' +
  // Words in a colour: a darker shade of it on the light panel.
  `.tr{fill:${onLight(ACCENT)}}.tb{fill:${onLight(STATUS_COLOR.failed!)}}@media (prefers-color-scheme:dark){.tr{fill:${ACCENT}}.tb{fill:${STATUS_COLOR.failed}}}` +
  '.hal{paint-order:stroke;stroke:var(--pn);stroke-width:4px;stroke-linejoin:round}' +
  '@media (prefers-color-scheme:dark){svg{--ln:#42464f;--nd:#6c727e;--pn:#1c1d21}' +
  '.ink{fill:#f2f3f5}.dim{fill:#a3a8b3}.rule{stroke:#8f96a3}' +
  '.pn{fill:#1c1d21;stroke:#ffffff2e}.bg{fill:#1c1d21}.cut{stroke:#1c1d21}.pill{fill:#2f3138}.gl{stop-color:#2a2c33}}' +
  // A link that runs: a short light travelling from the parent to the agent.
  '.hl{fill:none;stroke:#bcd5ff;stroke-linecap:round;stroke-dasharray:.07 1.5;animation:hl 2.2s linear infinite}' +
  '@keyframes hl{from{stroke-dashoffset:.07}to{stroke-dashoffset:-1.43}}' +
  // Reduce Motion stills what glides and pulses; a replay's playhead keeps moving.
  '@media (prefers-reduced-motion:reduce){.hl,.ac,.gd,.sw,.sw .ry{animation:none!important}.hl,.ac{display:none}}'

/** The inset panel a picture is drawn on: a rounded ground, faintly lit at the centre. */
export function panelSvg(w: number, h: number, glowY = 0.45): string {
  return (
    `<defs><radialGradient id="pg" cx="50%" cy="${Math.round(glowY * 100)}%" r="62%"><stop offset="0" class="gl" stop-color="#fff" stop-opacity=".5"/><stop offset="1" class="gl" stop-color="#fff" stop-opacity="0"/></radialGradient></defs>` +
    `<rect class="pn" x=".5" y=".5" width="${w - 1}" height="${h - 1}" rx="12" fill="#f7f7f5" stroke="#1f232826"/>` +
    `<rect x="1" y="1" width="${w - 2}" height="${h - 2}" rx="11.5" fill="url(#pg)"/>`
  )
}

/**
 * A mark for each role, drawn in a box from -1 to 1 with strokes alone: code
 * brackets build, a lens reads, an eye checks, a triangle directs. The marks
 * are the Codex Swarm Companion's, so a role looks the same in both, but for
 * the eye: a reviewer's tick read as a pass, even on one that had failed.
 */
const ICON: Record<Role | 'chat' | 'main', string> = {
  implementer: 'M-.22-.5-.72 0-.22.5M.22-.5.72 0 .22.5',
  researcher: 'M-.6-.14a.46.46 0 1 0 .92 0a.46.46 0 1 0-.92 0M.2.2.68.68',
  reviewer: 'M-.78 0Q0-.74.78 0Q0 .74-.78 0ZM-.2 0a.2.2 0 1 0 .4 0a.2.2 0 1 0-.4 0',
  coordinator: 'M0-.6.62.44H-.62Z',
  other: 'M-.56-.42-.08 0-.56.42M.1.46H.62',
  chat: 'M0-.62V.62M-.54-.31.54.31M-.54.31.54-.31',
  main: 'M0-.62V.62M-.54-.31.54.31M-.54.31.54-.31',
}

/** The mark for an agent type; `main` and `chat` are a chat's own. */
export function iconOf(kind: string): string {
  if (kind === 'main' || kind === 'chat') return ICON[kind]
  return ICON[roleOf(kind)]
}

const n1 = (v: number) => v.toFixed(1)

function open(w: number, h: number, hasPanel = false, css = ''): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" ${FONT}><style>${SKIN}${hasPanel ? SPARK_CSS : ''}${css}</style>${hasPanel ? panelSvg(w, h) : ''}`
}

/** A mark at a place, `size` pixels from its centre to its edge. */
function markSvg(x: number, y: number, size: number, d: string, color: string, width = 1.5): string {
  return `<path transform="translate(${n1(x)} ${n1(y)}) scale(${size.toFixed(2)})" d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>`
}

/** How a status rings a node: its colour, or a neutral ring by class. */
function ringOf(status: string): { stroke: string; cls: string; dash: string } {
  if (status === 'running') return { stroke: ACCENT, cls: '', dash: '' }
  if (status === 'failed' || status === 'killed' || status === 'interrupted') return { stroke: STATUS_COLOR[status]!, cls: '', dash: '' }
  const wait = status === 'pending' || status === 'waiting' || status === 'queued'
  // Idle, its ring is half there: neither at work nor finished.
  return { stroke: '#9ba1ab', cls: ' class="nr"', dash: wait ? ' stroke-dasharray="2.5 2.5"' : status === 'idle' ? ' stroke-dasharray="8 4"' : '' }
}

/**
 * One agent: a hairline ring on the panel, its role's mark inside in the
 * role's colour. What runs takes the accent ring; a failure, red; an
 * interruption, orange; the rest a quiet neutral ring.
 */
function nodeSvg(x: number, y: number, r: number, color: string, kind: string, status: string): string {
  const ring = ringOf(status)
  const run = status === 'running'
  const out = [
    `<circle class="bg" cx="${n1(x)}" cy="${n1(y)}" r="${n1(r)}" fill="#f7f7f5"/>`,
    `<circle${ring.cls} cx="${n1(x)}" cy="${n1(y)}" r="${n1(r)}" fill="${run ? ACCENT : 'none'}" fill-opacity="${run ? 0.12 : 0}" stroke="${ring.stroke}" stroke-width="${run ? 1.6 : 1.2}"${ring.dash}/>`,
  ]
  if (r >= 6.5) out.push(markSvg(x, y, r * 0.52, iconOf(kind), color, 1.35))
  return out.join('')
}

const SPARK_RAYS = 12

/**
 * The stylesheet a thinking spark needs, once per picture. Its rays ripple
 * in a wave around the spark while the whole of it turns slowly, the way the
 * Claude app's own mark moves while it thinks. Reduce Motion stills it.
 */
export const SPARK_CSS =
  '@keyframes swr{to{transform:rotate(360deg)}}' +
  '@keyframes swb{0%,100%{stroke-dasharray:.5 2}50%{stroke-dasharray:1 2}}' +
  '.sw{transform-box:fill-box;transform-origin:center;animation:swr 7.5s linear infinite}' +
  '.sw .ry{animation:swb 1.25s cubic-bezier(.45,0,.55,1) infinite}' +
  '@media (prefers-reduced-motion:reduce){.sw,.sw .ry{animation:none}}'

/**
 * Claude's spark: rays of two lengths around a centre, `size` pixels from
 * the centre to the long rays' tips. Thinking, its rays ripple and it turns;
 * at rest it holds still. Needs `SPARK_CSS` in the picture's stylesheet.
 */
export function claudeSparkSvg(x: number, y: number, size: number, color: string, isThinking: boolean): string {
  const inner = size * 0.18
  const out: string[] = [
    `<g transform="translate(${n1(x)} ${n1(y)})"><g${isThinking ? ' class="sw"' : ''}>`,
    // Keeps the box it turns about centred while the rays change length.
    `<circle r="${n1(size)}" fill="none"/>`,
  ]
  for (let i = 0; i < SPARK_RAYS; i++) {
    const ang = (i / SPARK_RAYS) * Math.PI * 2 - Math.PI / 2
    const reach = size * (i % 2 === 0 ? 1 : 0.74)
    const cos = Math.cos(ang)
    const sin = Math.sin(ang)
    // Each ray's ripple starts a little after the one before it.
    const delay = isThinking ? ` style="animation-delay:-${((1.25 * (SPARK_RAYS - i)) / SPARK_RAYS).toFixed(2)}s"` : ''
    out.push(
      `<line class="ry"${delay} pathLength="1" x1="${n1(cos * inner)}" y1="${n1(sin * inner)}" x2="${n1(cos * reach)}" y2="${n1(sin * reach)}" stroke="${color}" stroke-width="${n1(Math.max(1.6, size * 0.2))}" stroke-linecap="round"/>`,
    )
  }
  out.push('</g></g>')
  return out.join('')
}

/** The chat itself: a ring in its own colour, Claude's spark inside, no glow. */
function mainSvg(cx: number, cy: number, r: number, color: string, kind: string, isActive: boolean, tip: string): string {
  return [
    `<g><title>${esc(tip)}</title>`,
    `<circle class="bg" cx="${n1(cx)}" cy="${n1(cy)}" r="${n1(r)}" fill="#f7f7f5"/>`,
    `<circle cx="${n1(cx)}" cy="${n1(cy)}" r="${n1(r)}" fill="${color}" fill-opacity=".1" stroke="${color}" stroke-width="1.6"/>`,
    kind === 'main' ? claudeSparkSvg(cx, cy, r * 0.6, color, isActive) : markSvg(cx, cy, r * 0.56, iconOf(kind), color, 1.8),
    '</g>',
  ].join('')
}

// ---- the swarm ------------------------------------------------------------

export type SwarmNode = {
  id: string
  /** Its parent's id; absent, or naming no node here, it hangs off the main loop. */
  parent?: string
  label: string
  /** Its agent type: the role that colours it. */
  kind?: string
  /** A second, quieter line: its type, or the tool it runs now. */
  sub?: string
  status: string
  /** True while `sub` names a running tool: the line takes the node's colour. */
  isBusy?: boolean
  tip?: string
  /** Tokens in its context: its size, on the shared log scale. Absent, the smallest. */
  tokens?: number
  /** A workflow's agent: its run's id, and its stage (see `stageOf`; empty for none). */
  run?: string
  stage?: string
  /** Its run's name, the script's `meta.name`, once the Workflow call has answered with it. */
  runName?: string
  /** When it started: rows run oldest first, top to bottom. */
  start?: number
  /** A run's own row, made by `liveRows`: its stages hang under it. */
  isRun?: boolean
  /** A stage's own row (or finished agents gathered in one), made by `liveRows`. */
  isStage?: boolean
  /** Finished and fine: a short row, its name alone, quiet. */
  isQuiet?: boolean
  /** Agents drawn as a strip of dots on this row instead of rows of their own. */
  fold?: readonly { id: string; status: string; label: string }[]
}

/**
 * The stage a workflow agent's label names: the `phase` of `phase:name`.
 *
 * ponytail: the spawn event carries a run id and an index, no phase, so the
 * stage is read off the label. Workflows that label agents otherwise land in
 * one stage called Workflow; read `meta.phases` off the Workflow call if that
 * shows up.
 */
export function stageOf(label: string): string {
  return /^([A-Za-z][\w-]{0,23}):[^\s/]/.exec(label)?.[1] ?? ''
}

/** Past this many rows the tree folds more away; past it even then, a ring. */
export const ROWS_MAX = 40

export const isBad = (status: string): boolean => status === 'failed' || status === 'killed' || status === 'interrupted'

/** Finished, and nothing to say about it: these fold away first. */
const isFineEnd = (status: string): boolean => TALLIED[status] === 'done'

/** Started earliest first; what has no start keeps its place ahead of the rest. */
const byStart = (a: SwarmNode, b: SwarmNode) => (a.start ?? -1) - (b.start ?? -1)

type Folding = {
  /** Stages (by key; a run's key for a run that names none) whose agents are dots even while they run. */
  stages: Set<string>
  /** Finished agents next to each other in time gather into one row. */
  gather: boolean
}

/**
 * The rows the live tree draws, oldest first, top to bottom.
 *
 * What runs or failed gets a full row: its name and a line under it. What
 * finished fine gets a short quiet row with its name alone. A workflow run is
 * a row of its own named as its script names it, its stages under it, their
 * agents under them. A finished run folds whole into its row, its agents a
 * strip of dots; a finished stage of a live run folds the same, but its failed
 * agents keep their rows. Past `ROWS_MAX` the biggest live stages fold too,
 * then finished agents next to each other in time gather into one row.
 */
export function liveRows(input: readonly SwarmNode[]): SwarmNode[] {
  // Asked for the height and again for the picture.
  const hit = rowsOf.get(input)
  if (hit) return hit
  const rows = foldRows(input)
  rowsOf.set(input, rows)
  return rows
}

const rowsOf = new WeakMap<readonly SwarmNode[], SwarmNode[]>()

function foldRows(input: readonly SwarmNode[]): SwarmNode[] {
  const nodes = [...input].sort(byStart)
  const folding: Folding = { stages: new Set(), gather: false }
  let rows = buildRows(nodes, folding)
  for (let tries = 0; rows.length > ROWS_MAX && tries < 64; tries++) {
    // The stage still naming the most agents folds next.
    const named = new Map<string, number>()
    for (const row of rows) {
      if (row.run === undefined || row.parent === undefined) continue
      named.set(row.parent, (named.get(row.parent) ?? 0) + 1)
    }
    const biggest = [...named].filter(([key, n]) => n > 1 && !folding.stages.has(key)).sort((a, b) => b[1] - a[1])[0]
    if (biggest) folding.stages.add(biggest[0])
    else if (!folding.gather) folding.gather = true
    else break
    rows = buildRows(nodes, folding)
  }
  return rows
}

function buildRows(nodes: readonly SwarmNode[], folding: Folding): SwarmNode[] {
  const runKey = (node: SwarmNode) => `run:${node.run}`
  const stageKey = (node: SwarmNode) => `stage:${node.run}:${node.stage ?? ''}`
  const group = (keyOf: (node: SwarmNode) => string) => {
    const groups = new Map<string, SwarmNode[]>()
    for (const node of nodes) {
      if (node.run === undefined) continue
      const list = groups.get(keyOf(node))
      if (list) list.push(node)
      else groups.set(keyOf(node), [node])
    }
    return groups
  }
  const runs = group(runKey)
  const stages = group(stageKey)
  // Asked of each agent's list again and again: answered once a list.
  const doneLists = new Map<readonly SwarmNode[], boolean>()
  const isDone = (list: readonly SwarmNode[]): boolean => {
    const known = doneLists.get(list)
    if (known !== undefined) return known
    const done = !isAnyLeft(list)
    doneLists.set(list, done)
    return done
  }
  const flatLists = new Map<readonly SwarmNode[], boolean>()
  const isFlatRun = (list: readonly SwarmNode[]): boolean => {
    const known = flatLists.get(list) ?? list.every(m => !m.stage)
    flatLists.set(list, known)
    return known
  }
  const isAnyLeft = (list: readonly SwarmNode[]) => list.some(m => ['running', 'waiting', 'idle'].includes(TALLIED[m.status] ?? ''))
  const dots = (list: readonly SwarmNode[]) => list.map(m => ({ id: m.id, status: m.status, label: m.label }))
  const named = (list: readonly SwarmNode[]) =>
    list.slice(0, 12).map(m => `\n${wordOf(m.status)}: ${m.label}`).join('') + (list.length > 12 ? `\nand ${list.length - 12} more` : '')
  /** A run's or a stage's row: its name, how many of its agents are done, and what the rest do. */
  const head = (id: string, parent: string | undefined, name: string, list: readonly SwarmNode[], fold?: readonly SwarmNode[]): SwarmNode => {
    const n = tallyOf(list)
    const { done } = n
    const words = tallyWords({ ...n, done: 0 })
    return {
      id,
      parent,
      label: `${name} ${done}/${list.length}`,
      sub: words || 'Done',
      status: n.running > 0 ? 'running' : n.waiting > 0 ? 'waiting' : n.failed > 0 ? 'failed' : n.stopped > 0 ? 'killed' : n.idle > 0 ? 'idle' : n.unknown > 0 ? 'unknown' : 'completed',
      tip: `${name}: ${done} of ${list.length} done${words ? ` · ${words}` : ''}` + (fold ? named(fold) : ''),
      start: list[0]!.start,
      isQuiet: words === '',
      ...(fold ? { fold: dots(fold) } : {}),
    }
  }
  // Agents with agents of their own never gather: their own would lose their row.
  const parents = new Set(nodes.map(node => node.parent).filter(Boolean))

  const out: SwarmNode[] = []
  const seen = new Set<string>()
  let gathered: SwarmNode[] = []
  const flush = () => {
    if (gathered.length >= 2) {
      const n = gathered.length
      out.push({
        id: `done:${gathered[0]!.id}`,
        label: `${n} agents done`,
        status: 'completed',
        tip: `${n} agents done${named(gathered)}`,
        start: gathered[0]!.start,
        isStage: true,
        isQuiet: true,
        fold: dots(gathered),
      })
    } else {
      for (const m of gathered) out.push({ ...m, isQuiet: true })
    }
    gathered = []
  }
  for (const node of nodes) {
    if (node.run === undefined) {
      const isFine = isFineEnd(node.status)
      if (folding.gather && isFine && !parents.has(node.id)) {
        gathered.push(node)
        continue
      }
      flush()
      out.push(isFine ? { ...node, isQuiet: true } : node)
      continue
    }
    flush()
    const run = runKey(node)
    const stage = stageKey(node)
    const runList = runs.get(run)!
    // A run whose agents name no stage has them right under its own row.
    const isFlat = isFlatRun(runList)
    const runDone = isDone(runList)
    if (!seen.has(run)) {
      seen.add(run)
      const name = runList.find(m => m.runName)?.runName ?? 'Workflow'
      const fold = runDone || (isFlat && folding.stages.has(run)) ? runList : undefined
      out.push({ ...head(run, node.parent, name, runList, fold), isRun: true })
    }
    if (runDone) continue
    const list = isFlat ? runList : stages.get(stage)!
    const stageDone = isDone(list)
    const isFolded = folding.stages.has(isFlat ? run : stage) || (!isFlat && stageDone)
    if (!isFlat && !seen.has(stage)) {
      seen.add(stage)
      // In a run that names stages, agents that name none are its Other.
      const name = node.stage ? node.stage[0]!.toUpperCase() + node.stage.slice(1) : 'Other'
      out.push({ ...head(stage, run, name, list, isFolded ? list : undefined), isStage: true })
    }
    if (isFlat && isFolded) continue
    // Folded, a failure still has a row of its own.
    if (isFolded && !(stageDone && isBad(node.status))) continue
    const isFine = isFineEnd(node.status)
    out.push({
      ...node,
      parent: isFlat ? run : stage,
      label: node.stage ? node.label.slice(node.stage.length + 1) : node.label,
      ...(isFine ? { isQuiet: true } : {}),
    })
  }
  flush()
  return out
}

export type SwarmOptions = {
  width: number
  height: number
  /** The main loop's own tooltip and whether it pulses. */
  mainTip?: string
  isMainActive?: boolean
  /** No labels, small nodes: the minimized widget. */
  isCompact?: boolean
  /** A caption under the main node when nothing orbits it. */
  emptyText?: string
  /** Where the session's tool calls went, in the order to show: tiles under the graph. */
  places?: readonly LivePlace[]
  /** Calls made a moment ago: a streak each, from its agent to its place. */
  flights?: readonly LiveFlight[]
}

export type LivePlace = { name: string; mark: number; tone: number; calls: number }

export type LiveFlight = {
  /** The agent that made the call: a node's id, or `MAIN`. */
  from: string
  /** Its place, as an index into `places`. */
  place: number
  kind: number
  /** Seconds since the call was made: the streak picks up from there (negative: yet to start). */
  ago: number
  /** Any number that stays with the call: where in the tile it lands. */
  seed: number
}

/** How much taller the tiles make the live graph at this width. */
export function liveBandHeight(places: number, width: number): number {
  return placeGrid(places, width).height
}

/** The tiles under the live graph, and the streaks of the calls just made. */
function bandSvg(o: SwarmOptions, at: (id: string) => { x: number; y: number }): string {
  const places = o.places ?? []
  const grid = placeGrid(places.length, o.width)
  if (grid.shown === 0) return ''
  const calls = new Array<number>(grid.shown).fill(0)
  places.forEach((place, i) => {
    const slot = grid.slotOf(i)
    calls[slot] = calls[slot]! + place.calls
  })
  const most = Math.max(1, ...calls)
  const out: string[] = []
  for (let slot = 0; slot < grid.shown; slot++) {
    const isRest = grid.extra > 0 && slot === grid.shown - 1
    const place = places[slot]!
    out.push(
      countedTileSvg(
        grid.x(slot),
        o.height + grid.y(slot),
        grid.tileW,
        isRest ? `${grid.extra + 1} more places` : place.name,
        isRest ? MARK_DOT : place.mark,
        place.tone,
        calls[slot]!,
        most,
      ),
    )
  }
  for (const flight of o.flights ?? []) {
    if (flight.place < 0 || flight.place >= places.length) continue
    const slot = grid.slotOf(flight.place)
    const from = at(flight.from)
    out.push(
      `<path class="ac k${flight.kind}" pathLength="1" style="--b:${(-flight.ago).toFixed(2)}s" d="${flightPath(from.x, from.y, landingX(grid.x(slot), grid.tileW, flight.seed), o.height + grid.y(slot) + 3)}"/>`,
    )
  }
  return out.join('')
}

/** A full row of the tree at its tightest, in pixels: a name and a line still read. */
const ROW_MIN = 22

/**
 * How tall the live graph wants to be for these agents at this width. A tree
 * grows with its rows: roomy up to 470 pixels, then a tight row each, so every
 * row it draws keeps room for its name; a crowd too big for a tree is a ring.
 */
export function liveGraphHeight(nodes: readonly SwarmNode[], width: number): number {
  if (nodes.length === 0) return 150
  const rows = liveRows(nodes)
  if (rows.length > ROWS_MAX) return Math.round(Math.max(240, Math.min(440, width * 0.78)))
  const units = rows.reduce((sum, row) => sum + (row.isQuiet ? TREE.quiet : 1), 0)
  return Math.round(Math.max(120, Math.min(470, units * TREE.pitch * 11.5 + 34), units * ROW_MIN + 34))
}

/**
 * Keys folded into at most `MAX_GROUPS` groups, biggest first; the rest share
 * one called Other. Returns each key's group and the groups' names.
 */
export function foldGroups(keys: readonly string[]): { groupOf: number[]; names: string[] } {
  const count = new Map<string, number>()
  keys.forEach((k, i) => {
    if (i > 0) count.set(k, (count.get(k) ?? 0) + 1)
  })
  const ranked = [...count.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k)
  const kept = ranked.length > MAX_GROUPS ? ranked.slice(0, MAX_GROUPS - 1) : ranked
  const names = ranked.length > MAX_GROUPS ? [...kept, 'Other'] : kept
  const at = new Map(kept.map((k, i) => [k, i]))
  return { groupOf: keys.map(k => at.get(k) ?? names.length - 1), names }
}

export function swarmSvg(nodes: readonly SwarmNode[], o: SwarmOptions): string {
  if (o.isCompact !== true) {
    // A tree while its rows fit, folded as needed; past that a ring.
    const rows = liveRows(nodes)
    if (rows.length <= ROWS_MAX) return treeSvg(rows, o)
  }
  return radialSvg(nodes, o)
}

/** A dot's colour by status; empty for the quiet neutral one. */
function dotTone(status: string): string {
  if (status === 'running') return ACCENT
  return STATUS_COLOR[status] && !['completed', 'idle', 'closed', 'queued'].includes(status) ? STATUS_COLOR[status]! : ''
}

/** A stage's row: a solid dot in its status's colour, where an agent has a ring. */
function stageSvg(x: number, y: number, r: number, status: string): string {
  const ring = ringOf(status)
  return (
    `<circle class="bg" cx="${n1(x)}" cy="${n1(y)}" r="${n1(r)}" fill="#f7f7f5"/>` +
    `<circle${ring.cls ? ' class="nf"' : ''} cx="${n1(x)}" cy="${n1(y)}" r="${n1(r * 0.5)}" fill="${ring.stroke}"/>`
  )
}

/**
 * A handful of agents as rows off one trunk: hairline links with rounded
 * corners, the main loop on the left, names written right of each row.
 */
function treeSvg(nodes: readonly SwarmNode[], o: SwarmOptions): string {
  const { width: w, height: h } = o
  const count = nodes.length
  const index = new Map(nodes.map((node, i) => [node.id, i + 1]))
  const parents = [-1, ...nodes.map(node => (node.parent !== undefined ? (index.get(node.parent) ?? 0) : 0))]
  const L = layoutTree(
    parents,
    parents.map((_, i) => i),
    // A run's row is full size: it stands for a whole workflow.
    [undefined, ...nodes.map(node => (node.isRun ? 1e9 : node.tokens))],
    [false, ...nodes.map(node => node.isQuiet === true)],
  )
  // By the rows' height, and by their width too: deep rows leave room for a name.
  const s = Math.max(7, Math.min(12.5, (h - 26) / (2 * L.halfH), (w - 150) / L.halfW))
  const mainR = L.r[0]! * s
  // Alone, the chat sits in the middle; with agents, at the left with its name under it.
  const ox = count === 0 ? w / 2 : 14 + Math.max(mainR, 26)
  const oy = count === 0 ? h / 2 - 16 : h / 2
  const X = (u: number) => ox + u * s
  const Y = (u: number) => oy + u * s
  const band = liveBandHeight(o.places?.length ?? 0, w)
  const out: string[] = [open(w, h + band, true, band > 0 ? FLIGHT_CSS : '')]
  const spot = new Map<string, { x: number; y: number }>()
  const u = (v: number) => v.toFixed(2)

  // Links in world units under one transform, strokes kept in pixels.
  const quiet: string[] = []
  const lit: string[] = []
  nodes.forEach((node, k) => {
    const d = treePath(L, k + 1, u)
    if (node.status === 'running') lit.push(d)
    else quiet.push(d)
  })
  out.push(`<g transform="translate(${n1(ox)} ${n1(oy)}) scale(${s.toFixed(3)})" fill="none" stroke-linecap="round" stroke-linejoin="round">`)
  if (quiet.length > 0) out.push(`<path class="ln" stroke="#9ba1ab" stroke-width="1.2" vector-effect="non-scaling-stroke" d="${quiet.join('')}"/>`)
  lit.forEach((d, k) => {
    out.push(
      `<path stroke="${ACCENT}" stroke-width="1.6" vector-effect="non-scaling-stroke" d="${d}"/>`,
      `<path class="hl" pathLength="1" stroke-width="2.4" vector-effect="non-scaling-stroke" style="animation-delay:-${((k * 0.37) % 2.2).toFixed(2)}s" d="${d}"/>`,
    )
  })
  out.push('</g>')

  out.push(mainSvg(ox, oy, mainR, MAIN_COLOR, 'main', o.isMainActive === true, o.mainTip ?? 'Main conversation'))
  out.push(
    `<text class="ink" x="${n1(ox)}" y="${n1(oy + mainR + 15)}" text-anchor="middle" font-size="11" font-weight="600" fill="${INK}">This chat</text>`,
  )
  if (count === 0 && o.emptyText) {
    out.push(
      `<text class="dim" x="${n1(ox)}" y="${n1(oy + mainR + 31)}" text-anchor="middle" font-size="10.5" fill="${INK}">${esc(o.emptyText)}</text>`,
    )
  }

  const hasSub = TREE.pitch * s >= 25
  nodes.forEach((node, k) => {
    const i = k + 1
    const x = X(L.x[i]!)
    const y = Y(L.y[i]!)
    const r = L.r[i]! * s
    spot.set(node.id, { x, y })
    const tx = x + Math.max(r, TREE.leafR * s) + 8
    const chars = Math.max(6, Math.floor((w - tx - 10) / 6.3))
    const isHead = node.isStage === true || node.isRun === true
    const isQuiet = node.isQuiet === true
    // A short row: its name alone, and its dots, if any, right after it.
    const sub = !hasSub || isQuiet || node.fold ? '' : clip(isHead ? (node.sub ?? '') : `${wordOf(node.status)} · ${node.sub ?? node.kind ?? ''}`, chars + 2)
    // With no room for that line, one character ahead of the name says it.
    const mark = !isQuiet && !sub ? glyphOf(node.status) : ''
    const name = clip(node.label, isQuiet && node.fold ? Math.min(chars, 26) : mark ? Math.max(6, chars - 2) : chars)
    out.push(
      `<g><title>${esc(node.tip ?? node.label)}${isHead || node.tokens !== undefined ? '' : '\nInput context unavailable'}</title>`,
      node.isRun
        ? // A run directs its agents: the coordinator's mark in its colour.
          nodeSvg(x, y, r, CODEX_COLOR, 'coordinator', node.status)
        : node.isStage
          ? stageSvg(x, y, r, node.status)
          : nodeSvg(x, y, r, colorOfAgentKey(node.kind ?? ''), node.kind ?? '', node.status),
      isQuiet
        ? `<text class="dim" x="${n1(tx)}" y="${n1(y + 3.5)}" font-size="10.5" fill="${INK}">${esc(name)}</text>`
        : `<text class="ink" x="${n1(tx)}" y="${n1(sub || node.fold ? y - 1.5 : y + 4)}" font-size="11.5" font-weight="600" fill="${INK}">${mark ? `<tspan font-size="10" fill="${colorOfStatus(node.status)}">${mark}</tspan> <tspan>${esc(name)}</tspan>` : esc(name)}</text>`,
    )
    if (node.fold) {
      // Its agents as a strip of dots, as many as the row holds: under its
      // name on a full row, right after it on a short one.
      const dx = isQuiet ? tx + name.length * 5.9 + 10 : tx + 2
      const dy = isQuiet ? y : y + 8
      const room = Math.max(4, Math.floor((w - dx - 32) / 6))
      const tones = new Map<string, string[]>()
      node.fold.forEach((m, j) => {
        spot.set(m.id, { x, y })
        if (j >= room) return
        const tone = dotTone(m.status)
        const list = tones.get(tone) ?? []
        list.push(`M${n1(dx + j * 6)} ${n1(dy)}h0`)
        tones.set(tone, list)
      })
      for (const [tone, parts] of tones) {
        out.push(`<path${tone ? '' : ' class="nr"'} fill="none" stroke="${tone || '#9ba1ab'}" stroke-width="4" stroke-linecap="round" d="${parts.join('')}"/>`)
      }
      if (node.fold.length > room) {
        out.push(`<text class="dim" x="${n1(dx + room * 6)}" y="${n1(dy + 3)}" font-size="9.5" fill="${INK}">+${node.fold.length - room}</text>`)
      }
    }
    if (sub) {
      out.push(
        node.status === 'running'
          ? `<text class="tr" x="${n1(tx)}" y="${n1(y + 11)}" font-size="10" fill="${ACCENT}">${esc(sub)}</text>`
          : `<text class="dim" x="${n1(tx)}" y="${n1(y + 11)}" font-size="10" fill="${INK}">${esc(sub)}</text>`,
      )
    }
    out.push('</g>')
  })
  if (band > 0) out.push(bandSvg(o, id => spot.get(id) ?? { x: ox, y: oy }))
  out.push('</svg>')
  return out.join('')
}

/**
 * A crowd as a ring of dots grouped by type round the main loop, linked to it
 * by bundled hairlines: the more agents, the denser the ring, never smaller.
 */
function radialSvg(nodes: readonly SwarmNode[], o: SwarmOptions): string {
  const { width: w, height: h } = o
  const compact = o.isCompact === true
  const keys = ['', ...nodes.map(node => node.kind || 'agent')]
  const { groupOf, names } = foldGroups(keys)
  const L = layoutRadial(
    groupOf,
    names,
    keys.map((_, i) => i),
  )
  const R = Math.max(20, Math.min(h / 2 - (compact ? 8 : 34), w / 2 - (compact ? 8 : 78)) / L.reach)
  const cx = w / 2
  const cy = h / 2
  const band = compact ? 0 : liveBandHeight(o.places?.length ?? 0, w)
  const out: string[] = [open(w, h + band, !compact, band > 0 ? FLIGHT_CSS : '')]
  const u = (v: number) => v.toFixed(3)

  // Bundled links: one per column of dots, quiet; those to running agents lit.
  const quiet: string[] = []
  const lit: string[] = []
  nodes.forEach((node, k) => {
    const i = k + 1
    if (node.status === 'running') lit.push(radialPath(L, i, u))
    else if (L.lead![i]) quiet.push(radialPath(L, i, u))
  })
  out.push(`<g transform="translate(${n1(cx)} ${n1(cy)}) scale(${R.toFixed(2)})" fill="none" stroke-linecap="round">`)
  if (quiet.length > 0) out.push(`<path class="ln" stroke="#9ba1ab" stroke-opacity=".55" stroke-width=".9" vector-effect="non-scaling-stroke" d="${quiet.join('')}"/>`)
  if (lit.length > 0) out.push(`<path stroke="${ACCENT}" stroke-opacity=".75" stroke-width="1.1" vector-effect="non-scaling-stroke" d="${lit.join('')}"/>`)
  out.push('</g>')

  // Dots by status, one path each.
  const dots = new Map<string, string[]>()
  const spot = new Map<string, { x: number; y: number }>()
  const dotR = Math.max(1.2, L.r[1] !== undefined ? L.r[1]! * R : 2)
  nodes.forEach((node, k) => {
    const i = k + 1
    const x = cx + L.x[i]! * R
    const y = cy + L.y[i]! * R
    spot.set(node.id, { x, y })
    const tone = dotTone(node.status)
    const list = dots.get(tone) ?? []
    list.push(`M${n1(x)} ${n1(y)}h0`)
    dots.set(tone, list)
  })
  for (const [tone, parts] of dots) {
    out.push(
      tone
        ? `<path fill="none" stroke="${tone}" stroke-width="${(dotR * 2).toFixed(2)}" stroke-linecap="round" d="${parts.join('')}"/>`
        : `<path class="nr" fill="none" stroke="#9ba1ab" stroke-width="${(dotR * 2).toFixed(2)}" stroke-linecap="round" d="${parts.join('')}"/>`,
    )
  }

  const mainR = compact ? 6 : 10
  out.push(mainSvg(cx, cy, mainR, MAIN_COLOR, 'main', o.isMainActive === true, o.mainTip ?? 'Main conversation'))
  if (!compact) {
    out.push(
      `<text class="ink hal" x="${n1(cx)}" y="${n1(cy + mainR + 14)}" text-anchor="middle" font-size="10.5" font-weight="600" fill="${INK}">This chat · ${nodes.length}</text>`,
    )
    // A name for each group, outside the ring at its middle.
    for (const g of L.groups ?? []) {
      const n = tallyOf(g.members.map(i => nodes[i - 1]!))
      const bad = n.failed + n.stopped
      out.push(groupLabelSvg(cx, cy, g.mid, g.outer * R + 10, w, g.name, String(g.members.length), n.running > 0 ? ` · ${n.running} running` : '', bad > 0 ? ` · ${bad} ${n.stopped === 0 ? 'failed' : n.failed === 0 ? 'stopped' : 'failed or stopped'}` : ''))
    }
  }
  if (band > 0) out.push(bandSvg(o, id => spot.get(id) ?? { x: cx, y: cy }))
  out.push('</svg>')
  return out.join('')
}

/**
 * A crowd group's name and count, just outside the ring at the group's
 * middle, nudged inward where the panel's edge would cut it.
 */
export function groupLabelSvg(cx: number, cy: number, mid: number, edge: number, w: number, name: string, lead: string, live: string, bad = ''): string {
  const cos = Math.cos(mid)
  const sin = Math.sin(mid)
  const anchor = cos > 0.3 ? 'start' : cos < -0.3 ? 'end' : 'middle'
  let x = cx + cos * edge
  const y = cy + sin * edge + (sin < -0.5 ? -6 : sin > 0.5 ? 10 : 0)
  const shown = clip(name, anchor === 'middle' ? 26 : 18)
  const wide = Math.max(columns(shown) * 6.4, (lead.length + live.length + bad.length) * 5.4)
  if (anchor === 'start') x = Math.min(x, w - 8 - wide)
  else if (anchor === 'end') x = Math.max(x, 8 + wide)
  else x = Math.max(8 + wide / 2, Math.min(w - 8 - wide / 2, x))
  return (
    `<text class="ink hal" x="${n1(x)}" y="${n1(y - 1)}" text-anchor="${anchor}" font-size="11" font-weight="600" fill="${INK}">${esc(shown)}</text>` +
    `<text class="dim hal" x="${n1(x)}" y="${n1(y + 11)}" text-anchor="${anchor}" font-size="10" fill="${INK}">${esc(lead)}${
      live ? `<tspan class="tr" fill="${ACCENT}">${esc(live)}</tspan>` : ''
    }${bad ? `<tspan class="tb" fill="${STATUS_COLOR.failed}">${esc(bad)}</tspan>` : ''}</text>`
  )
}

// ---- small meters ---------------------------------------------------------

/** A rounded bar: how full, of what colour. */
export function meterSvg(fraction: number, color: string, width = 120): string {
  const h = 6
  const f = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0))
  return `${open(width, h)}<rect width="${width}" height="${h}" rx="3" class="ink" fill="${INK}" fill-opacity="0.22"/><rect width="${n1(Math.max(f > 0 ? 3 : 0, f * width))}" height="${h}" rx="3" fill="${color}"/></svg>`
}

/** A token trend: a filled line over the last readings. */
export function sparkSvg(samples: readonly number[], color: string, width = 64, height = 16): string {
  const pts = samples.length > 1 ? [...samples] : [0, samples[0] ?? 0]
  const max = Math.max(1, ...pts)
  const min = Math.min(...pts)
  const span = Math.max(1, max - min)
  const xy = pts.map(
    (v, i) =>
      [1 + (i / (pts.length - 1)) * (width - 2), height - 2 - ((v - min) / span) * (height - 4)] as const,
  )
  const line = xy.map(([x, y]) => `${n1(x)},${n1(y)}`).join(' ')
  return `${open(width, height)}<polygon points="1,${height - 1} ${line} ${width - 1},${height - 1}" fill="${color}" fill-opacity="0.18"/><polyline points="${line}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/></svg>`
}

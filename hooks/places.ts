// Where tool calls go. A tool call is drawn as an action of its own: a streak
// from the agent that made it to the place it worked in, a folder most often,
// or the web, a connector, another agent's CLI. Pure: no drawing surface, no `$`.

import { clip, esc, stripUrls } from './format'

/** What a tool call did, by its tool's name: the colour of its streak. */
export const ACTION_KINDS = [
  { name: 'read', color: '#60a5fa' },
  { name: 'edit', color: '#22c55e' },
  { name: 'run', color: '#f59e0b' },
  { name: 'web', color: '#06b6d4' },
  { name: 'connector', color: '#a78bfa' },
  { name: 'other', color: '#94a3b8' },
  { name: 'agent call', color: '#ec4899' },
] as const

export const READ = 0
export const EDIT = 1
export const RUN = 2
export const WEB = 3
export const CONNECTOR = 4
export const OTHER = 5
/** Work handed to another agent: its CLI run from a shell, or a message to it. */
export const HANDOFF = 6

export function actionKind(tool: string): number {
  const name = tool.toLowerCase()
  if (name.startsWith('mcp__')) return CONNECTOR
  if (/^web|^fetch/.test(name)) return WEB
  if (/^(edit|write|multiedit|notebookedit|apply_patch|filechange|str_replace|create_file)/.test(name)) return EDIT
  if (/^(read|glob|grep|ls$|list_dir|view_image|imageview|notebookread|search)/.test(name)) return READ
  if (/^(bash|shell|local_shell|exec|commandexecution|killshell|terminal)/.test(name)) return RUN
  return OTHER
}

/** Starting an agent is drawn as the agent itself, never as an action. */
const SPAWN_TOOLS = new Set(['Agent', 'Task', 'spawn_agent', 'auto_review'])

export const MARK_FOLDER = 0
export const MARK_SHELL = 1
export const MARK_WEB = 2
export const MARK_PLUG = 3
export const MARK_DOT = 4
export const MARK_AGENT = 5
/** Each in a box 12 wide and 11 tall, strokes alone. */
export const PLACE_MARKS = [
  'M.6 2.6a1.1 1.1 0 0 1 1.1-1.1h2.5l1.3 1.5h4.8a1.1 1.1 0 0 1 1.1 1.1v4.8a1.1 1.1 0 0 1-1.1 1.1H1.7a1.1 1.1 0 0 1-1.1-1.1Z',
  'M1.2 2.5 4.6 5.5 1.2 8.5M6.2 9h4.8',
  'M1 5.5a5 5 0 1 0 10 0a5 5 0 1 0-10 0M1 5.5h10M6 .5c-2.6 2.8-2.6 7.2 0 10M6 .5c2.6 2.8 2.6 7.2 0 10',
  'M3.6.8v2.6M8.4.8v2.6M1.8 3.4h8.4v1.9a4.2 4.2 0 0 1-8.4 0ZM6 9.5v1.3',
  'M3.5 5.5a2.5 2.5 0 1 0 5 0a2.5 2.5 0 1 0-5 0',
  'M.7 5.5h4.6M3.2 3.2 5.5 5.5 3.2 7.8M6.6 5.5a2.4 2.4 0 1 0 4.8 0a2.4 2.4 0 1 0-4.8 0',
]

export type Spot = { name: string; mark: number; kind: number }

/**
 * Where one tool call went and what kind of action it was; undefined for a
 * call that starts an agent. `where` is the folder the index recorded for it
 * ('.' the chat's own folder, '@Name' another agent it called, '' unknown);
 * `root` names the chat's own folder.
 */
export function spotOf(tool: string, where: string, root: string): Spot | undefined {
  if (SPAWN_TOOLS.has(tool)) return undefined
  // '@Name' marks another agent. A folder named like a scoped package starts
  // with '@' too, and Codex's own connectors carry its name: neither is one.
  if (where.startsWith('@') && !where.includes('/') && !/^mcp__codex_apps?__/i.test(tool)) {
    return { name: where.slice(1), mark: MARK_AGENT, kind: HANDOFF }
  }
  const kind = actionKind(tool)
  if (kind === WEB) return { name: 'Web', mark: MARK_WEB, kind }
  if (kind === CONNECTOR) return { name: 'Connectors', mark: MARK_PLUG, kind }
  if (kind === OTHER) return { name: 'Other tools', mark: MARK_DOT, kind }
  if (where.startsWith('@') && !where.includes('/')) return { name: 'Terminal', mark: MARK_SHELL, kind }
  if (where) return { name: where === '.' ? root : where, mark: MARK_FOLDER, kind }
  // An index made before folders were recorded: by what the call was.
  return kind === RUN ? { name: 'Terminal', mark: MARK_SHELL, kind } : { name: 'Files', mark: MARK_FOLDER, kind }
}

// ---- reading a live call ----------------------------------------------------
//
// The same rules as scripts/index_history.py (`cli_of`, `dir_of`, `place_of`),
// so a live call lands in the tile its replay will show it in. A command is
// only ever matched for an agent's name: none of its words are kept here.

const AGENT_CLIS: Record<string, string> = {
  codex: 'Codex CLI',
  claude: 'Claude CLI',
  gemini: 'Gemini CLI',
  aider: 'Aider',
  opencode: 'OpenCode',
  'cursor-agent': 'Cursor agent',
}
// An agent's CLI in command position: first on the line or after a separator,
// past any VAR=value and a runner such as npx. Housekeeping subcommands (a
// version check, plugin or MCP setup) start no agent and are left out.
const CLI_RE =
  /(?:^|[;&|(\n]\s*)(?:\w+=\S+\s+)*(?:(?:npx|bunx|exec|time|nohup|timeout\s+\S+)\s+(?:-\S+\s+)*)?(?:[\w~./\\:-]*[/\\])?(codex|claude|gemini|aider|opencode|cursor-agent)(?:\.cmd|\.exe)?\s+(?!(?:-v|-h|--version|--help|plugin|plugins|mcp|config|doctor|update|upgrade|login|logout|completion|install|marketplace|features|auth|setup-token)\b)/i

/** '@Name' when a tool call hands work to another agent, else ''. */
export function cliOf(tool: string, command: unknown): string {
  const low = tool.toLowerCase()
  if (low.startsWith('mcp__')) {
    const server = low.split('__')[1] ?? ''
    if (/^codex(?:[-_](?:cli|mcp))?$/.test(server)) return '@Codex'
    if (server.includes('agentbus')) return '@Agent bus'
    return ''
  }
  if (typeof command !== 'string' || command === '') return ''
  if (command.includes('codex-companion')) return '@Codex CLI'
  const hit = CLI_RE.exec(command.slice(0, 4000))
  return hit ? `@${AGENT_CLIS[hit[1]!.toLowerCase()] ?? hit[1]}` : ''
}

/** The folder a tool call names, as written; '' when it names none. */
function dirOf(input: Record<string, unknown>): string {
  for (const key of ['file_path', 'notebook_path', 'path']) {
    const raw = input[key]
    if (typeof raw !== 'string' || raw === '') continue
    const val = raw.replace(/\\/g, '/').replace(/\/+$/, '')
    const last = val.slice(val.lastIndexOf('/') + 1)
    // A search may name a folder or a file; a dot marks a file.
    if (key === 'path' && !last.replace(/^\.+/, '').includes('.')) return val
    return val.includes('/') ? val.slice(0, val.lastIndexOf('/')) : ''
  }
  return ''
}

const SCRATCH_RE = /\/scratch-workspaces\/|\/Documents\/Codex\/\d{4}-\d{2}-\d{2}(\/|$)|^\/(private\/)?(var\/folders|tmp)\/|\/AppData\/Local\/Temp(\/|$)/
const TREE_TAIL_RE = /\/(?:\.claude\/)?_?worktrees\/[^/]+(\/.*)?$/
const HOME_RE = /^(?:\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\/Users\/[^/]+)(\/.*)?$/

function norm(path: string): string {
  let out = stripUrls(path).replace(/\\/g, '/').replace(/\/+$/, '')
  if (out.startsWith('file://')) out = out.slice(7)
  return out.startsWith('//?/') ? out.slice(4) : out
}

const lead = (rest: string): string =>
  clip(
    rest
      .split('/')
      .filter(part => part !== '' && part !== '.')
      .slice(0, 2)
      .join('/'),
    28,
  )

/** A short name for a folder, seen from the chat's own folder. */
function placeName(raw: string, cwd: string): string {
  if (raw === '') return ''
  const path = norm(raw)
  const root = norm(cwd)
  const low = path.toLowerCase()
  // A worktree stands for the project it was cut from.
  const tree = TREE_TAIL_RE.exec(path)
  if (tree) return lead(tree[1] ?? '') || '.'
  if (root !== '' && low === root.toLowerCase()) return '.'
  if (root !== '' && low.startsWith(`${root.toLowerCase()}/`)) return lead(path.slice(root.length + 1)) || '.'
  if (SCRATCH_RE.test(path)) return 'Scratch'
  if (!path.startsWith('/') && !/^[A-Za-z]:\//.test(path)) return lead(path) || '.'
  const home = HOME_RE.exec(path)
  if (home) {
    const rest = lead(home[1] ?? '')
    return rest ? clip(`~/${rest}`, 28) : '~'
  }
  return clip(path.split('/').slice(-2).join('/'), 28)
}

/** What a session's own folder is called on a tile. */
export function rootName(cwd: string): string {
  const path = norm(cwd)
  if (path === '' || SCRATCH_RE.test(path)) return 'Chat folder'
  const tree = /\/([^/]+)\/(?:\.claude\/)?_?worktrees\/[^/]+/.exec(path)
  return clip(tree ? tree[1]! : path.slice(path.lastIndexOf('/') + 1) || 'Chat folder', 28)
}

/** Where a call being made now goes: `spotOf`'s `where`, from the call's own input. */
export function whereOf(tool: string, input: Record<string, unknown>, cwd: string): string {
  return cliOf(tool, input.command) || placeName(dirOf(input) || cwd, cwd)
}

// ---- the tiles --------------------------------------------------------------

const INK = '#7b818c'
export const PLACE_H = 34
export const PLACE_GAP = 6
/** How far a picture's contents stay from its panel's edge, in pixels. */
export const PAD = 10

const n1 = (v: number) => v.toFixed(1)

/** The tiles under a swarm: as many places as two rows hold at this width. */
export function placeGrid(count: number, W: number) {
  const perRow = W >= 640 ? 5 : W >= 460 ? 4 : 3
  const shown = Math.min(count, perRow * 2)
  const cols = Math.min(perRow, shown)
  const rows = shown === 0 ? 0 : Math.ceil(shown / perRow)
  const tileW = cols === 0 ? 0 : Math.min(190, (W - 2 * PAD - (cols - 1) * PLACE_GAP) / cols)
  const left = (W - cols * tileW - (cols - 1) * PLACE_GAP) / 2
  return {
    shown,
    tileW,
    height: rows === 0 ? 0 : rows * (PLACE_H + PLACE_GAP) + 2,
    /** How many places the last tile stands for beyond its own: those that did not fit. */
    extra: count - shown,
    /** The tile a place is drawn in. */
    slotOf: (place: number) => Math.min(place, shown - 1),
    x: (slot: number) => left + (slot % perRow) * (tileW + PLACE_GAP),
    y: (slot: number) => Math.floor(slot / perRow) * (PLACE_H + PLACE_GAP),
  }
}

/** A name cut to fit; a path keeps its end, the part that tells it apart. */
function tail(name: string, chars: number): string {
  if (name.length <= chars) return name
  return name.includes('/') ? `…${name.slice(name.length - Math.max(1, chars - 1))}` : clip(name, chars)
}

/**
 * One place: its mark, its name and the track its bar runs on. `inner` is the
 * bar itself, drawn from x 8, y 24 over a track `trackW` wide.
 */
export function tileSvg(x: number, y: number, w: number, name: string, mark: number, trackW: number, inner: string): string {
  const chars = Math.max(4, Math.floor((w - 30) / 5.8))
  return (
    `<g transform="translate(${n1(x)} ${n1(y)})">` +
    `<rect class="ink" fill="${INK}" fill-opacity=".06" width="${n1(w)}" height="${PLACE_H}" rx="8"/>` +
    `<path class="${mark === MARK_AGENT ? 'k6' : 'rule'}" transform="translate(8 6.5)" d="${PLACE_MARKS[mark] ?? PLACE_MARKS[MARK_DOT]}" fill="none" stroke="${INK}" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<text class="ink" fill="${INK}" x="25" y="16" font-size="10.5" font-weight="600">${esc(tail(name, chars))}</text>` +
    `<rect class="ink" fill="${INK}" fill-opacity=".12" x="8" y="24" width="${n1(trackW)}" height="3" rx="1.5"/>` +
    inner +
    '</g>'
  )
}

/** A tile at rest: its bar the share of calls so far, the count beside it. */
export function countedTileSvg(
  x: number,
  y: number,
  w: number,
  name: string,
  mark: number,
  tone: number,
  calls: number,
  most: number,
): string {
  const count = String(calls)
  const trackW = w - 16 - (count.length * 5.4 + 6)
  const share = calls <= 0 ? 0 : Math.max(0.04, calls / Math.max(1, most))
  return tileSvg(
    x,
    y,
    w,
    name,
    mark,
    trackW,
    `<rect x="8" y="24" width="${n1(trackW * share)}" height="3" rx="1.5" fill="${ACTION_KINDS[tone]?.color ?? INK}"/>` +
      `<text class="dim" fill="${INK}" x="${n1(w - 8)}" y="28.5" font-size="9.5" text-anchor="end">${count}</text>`,
  )
}

/** The path a call's streak runs: out from its agent, then down into its tile. */
export function flightPath(x0: number, y0: number, x1: number, y1: number): string {
  // Leaves and lands upright, an even S between: no loops across the picture.
  const dy = y1 - y0
  return `M${n1(x0)} ${n1(y0)}C${n1(x0)} ${n1(y0 + dy * 0.55)} ${n1(x1)} ${n1(y1 - dy * 0.45)} ${n1(x1)} ${n1(y1)}`
}

/** Where in a tile a streak lands: spread a little, by the call's number. */
export function landingX(tileX: number, tileW: number, seed: number): number {
  return tileX + tileW / 2 + ((((seed % 11) + 11) % 11) - 5) * (tileW / 15)
}

/**
 * A tool call in flight: a short bright stroke that runs its path once, from
 * the delay each carries as `--b`. A call to another agent is drawn heavier.
 */
export const FLIGHT_CSS =
  `${ACTION_KINDS.map((kind, i) => `.k${i}{stroke:${kind.color}}`).join('')}` +
  '.ac{fill:none;stroke-width:1.8;stroke-linecap:round;stroke-dasharray:.045 2;stroke-dashoffset:.045;opacity:0;animation:act .9s cubic-bezier(.45,0,.35,1) var(--b,0s) both}' +
  '.ac.k6{stroke-width:2.6;stroke-dasharray:.08 2;animation-duration:1.2s}' +
  '@keyframes act{0%{stroke-dashoffset:.045;opacity:0}12%{opacity:.9}82%{opacity:.9}to{stroke-dashoffset:-1;opacity:0}}'

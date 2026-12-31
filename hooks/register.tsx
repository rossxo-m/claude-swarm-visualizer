import { atom, read, update } from 'claude-code'
import type { AgentInfo, Elements, EngineInterface, Register, RenderElement } from 'claude-code'

import type {
  Activity,
  FlowEntry,
  FeedItem,
  PlaceTally,
  HistoryPlayback,
  IndexStatus,
  Playback,
  SwarmAgent,
  View,
  ViewMode,
} from '../types'
import { TOP_FOLDERS, activityStage } from './activity-stage'
import {
  accountOf,
  buildHistory,
  callBegan,
  callEnded,
  eventsUpTo,
  familySize,
  hasManyAccounts,
  forgetReplay,
  kinOf,
  loadIndex,
  loadReplay,
  realAt,
  runIndexer,
  scopeRows,
  sourcesOf,
  TOOL_KINDS,
  toolOf,
} from './data'
import { controlCenterBase, notePaneDrawn, reportSelection, sidebarUrlFor } from './bridge'
import type { HistoryModel, HostNote, Kin, Prepared, Scope, SessionRow, Sources } from './data'
import {
  clip,
  dayOf,
  fmtAgo,
  fmtClock,
  fmtCost,
  fmtDay,
  fmtDayHeading,
  fmtDuration,
  fmtModelEffort,
  fmtMoment,
  fmtTime,
  fmtTokens,
  fmtTool,
  fmtWeekday,
  isNoiseTool,
  plural,
  stripUrls,
  tidy,
} from './format'
import {
  ACCENT,
  MAIN,
  MAIN_COLOR,
  colorKeyOf,
  colorOfAgentKey,
  colorOfStatus,
  textOfStatus,
  glyphOf,
  isBad,
  isLive,
  liveGraphHeight,
  meterSvg,
  stageOf,
  sparkSvg,
  swarmSvg,
  tallyOf,
  tallyWords,
  wordOf,
  TOOL_LOOK,
} from './graph'
import type { SwarmNode, ToolKind } from './graph'
import { tokenFraction } from './layout'
import { ACTION_KINDS, MARK_AGENT, MARK_DOT, MARK_PLUG, MARK_SHELL, MARK_WEB, rootName, spotOf, whereOf } from './places'
import {
  historyStage,
  historyUntil,
  replayPlaces,
  replayStageHeight,
  replayStageSvg,
  replayUntil,
} from './stage'
import { flowFromRows, flowHeight, flowSentence, flowSvg, kindWord, sideChips } from './flow'
import type { FlowItem, FlowRow } from './flow'

const PANE = 'swarm'
const TITLE = 'Swarm'

const TICK_MS = 250
/** A replay at 1× lasts about this long, however long the chat ran. */
const REPLAY_TARGET_MS = 45_000
const HISTORY_DAYS_PER_SECOND = 3
const SPEEDS = [0.5, 1, 2, 4] as const
const PAGE = 8
/** An index older than this refreshes itself when the chat list opens. */
const STALE_MS = 20 * 60_000

const DEFAULT_VIEW: View = {
  mode: 'live',
  query: '',
  page: 0,
  isSwarmsOnly: false,
  sort: 'recent',
  tool: 'all',
  host: '',
  from: 'chats',
}

const scopeOf = (v: View): Scope => ({
  tool: v.tool ?? 'all',
  host: v.host ?? '',
  account: v.account ?? '',
  section: v.section ?? '',
})
/** The history map for what the view narrows to, its discs grouped as the view asks. */
const historyFor = (rows: SessionRow[], v: View): HistoryModel | undefined =>
  buildHistory(scopeRows(rows, scopeOf(v)), v.group ?? 'folder')
const DEFAULT_PLAYBACK: Playback = { t: 0, duration: 0, isPlaying: false, speed: 1, startedAt: 0, isFamily: false }
const DEFAULT_HISTORY: HistoryPlayback = { day: 0, days: 0, isPlaying: false, speed: 1, startedAt: 0 }

// Bump a shape tag when that value's fields change: it declines what an
// earlier version stored, which outlives a reload.
const agents = atom({ plugin: 'swarm-visualizer', key: 'agents' } as const, [] as SwarmAgent[], {
  shape: 'agents-2',
})
// A workflow's agents are in no `$.agent.list()`: the pane keeps its own record
// of each, from its spawn to the end of its one turn.
const workflowAgents = atom({ plugin: 'swarm-visualizer', key: 'workflowAgents' } as const, [] as SwarmAgent[], {
  shape: 'workflow-1',
})
const activity = atom(
  { plugin: 'swarm-visualizer', key: 'activity' } as const,
  {} as Record<string, Activity>,
  { shape: 'activity-2' },
)
const feed = atom({ plugin: 'swarm-visualizer', key: 'feed' } as const, [] as FeedItem[], {
  shape: 'feed-2',
})
const placesAtom = atom(
  { plugin: 'swarm-visualizer', key: 'places' } as const,
  {} as Record<string, PlaceTally>,
  { shape: 'places-1' },
)
const nowAtom = atom({ plugin: 'swarm-visualizer', key: 'now' } as const, 0, { shape: 'now-1' })
const view = atom({ plugin: 'swarm-visualizer', key: 'view' } as const, DEFAULT_VIEW, {
  shape: 'view-3',
})
const playback = atom({ plugin: 'swarm-visualizer', key: 'playback' } as const, DEFAULT_PLAYBACK, {
  shape: 'playback-2',
})
const history = atom({ plugin: 'swarm-visualizer', key: 'history' } as const, DEFAULT_HISTORY, {
  shape: 'history-2',
})
const indexStatus = atom(
  { plugin: 'swarm-visualizer', key: 'index' } as const,
  { state: 'unknown' } as IndexStatus,
  { shape: 'index-1' },
)
const hasAutoOpened = atom({ plugin: 'swarm-visualizer', key: 'hasAutoOpened' } as const, false, {
  shape: 'opened-1',
})
const cleared = atom({ plugin: 'swarm-visualizer', key: 'cleared' } as const, [] as string[], {
  shape: 'cleared-1',
})
const ioAtom = atom({ plugin: 'swarm-visualizer', key: 'io' } as const, [] as FlowEntry[], { shape: 'io-1' })

// ---- what flows in and out of this chat -------------------------------------
// The same rules as scripts/index_history.py (`tool_io`, `user_turn_io`), so
// the live strip shows what this chat's replay will.

const DOC_EXT =
  /\.(md|markdown|mdx|txt|rtf|pdf|docx?|odt|pages|html?|csv|tsv|xlsx?|numbers|pptx?|key|png|jpe?g|gif|webp|heic|svg|mp4|mov|mp3|wav|ipynb)$/i
const IO_KEEP = 120
const PEER_RE = /<cross-session-message[^>]*?from-name="([^"]{1,80})"/

const baseName = (path: string): string => stripUrls(path).replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || path
const fileKind = (path: string): FlowEntry['kind'] => (DOC_EXT.test(path) ? 'doc' : 'file')

/** What a tool call moves in or out of the chat, or undefined. */
export function ioOfTool(tool: string, input: Record<string, unknown>): Omit<FlowEntry, 'at' | 'n'> | undefined {
  const str = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '')
  if (tool === 'Read' || tool === 'NotebookRead' || ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
    const path = str('file_path') || str('notebook_path')
    if (!path) return undefined
    return { way: tool.endsWith('Read') ? 0 : 1, kind: fileKind(path), label: clip(baseName(path), 60) }
  }
  if (tool === 'Artifact' && (str('action') === '' || str('action') === 'publish') && str('file_path')) {
    return { way: 1, kind: 'doc', label: clip(baseName(str('file_path')), 60) }
  }
  if (tool === 'mcp__ccd_session__start_session') {
    const waits = str('initiation') === 'offer' || str('initiation') === 'own_initiative'
    return { way: 1, kind: waits ? 'proposal' : 'chat', label: clip(str('title') || 'New chat', 60), isWaiting: waits }
  }
  if (['SendMessage', 'mcp__ccd_session_mgmt__send_message', 'mcp__claude-code-remote__send_message'].includes(tool)) {
    const to = str('to') || str('session_id') || str('sessionId')
    if (/^local_|^@parent$|^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(to)) {
      return { way: 1, kind: 'chat', label: to === '@parent' ? 'The chat that started this one' : 'Another chat' }
    }
  }
  return undefined
}

/** What a submitted prompt is, by where it came from, or undefined for a notice. */
export function ioOfPrompt(text: string, origin: string, isMidTurn: boolean): Omit<FlowEntry, 'at' | 'n'> | undefined {
  if (origin === 'composer' || origin === 'bridge' || origin === 'sdk' || origin === 'slack-ping') {
    const label = clip(text.trim() || 'Message', 70)
    return isMidTurn ? { way: 0, kind: 'queued', label, isWaiting: true } : { way: 0, kind: 'prompt', label }
  }
  if (origin === 'peer' || origin === 'peer-send-message' || origin === 'projects-relay' || origin === 'coordinator') {
    const from = PEER_RE.exec(text.slice(0, 800))?.[1]
    return { way: 0, kind: 'chat', label: clip(from ?? 'Another chat', 60) }
  }
  return undefined
}

/** Adds one: a file seen again counts up instead of taking another row. */
export function addFlow(list: readonly FlowEntry[], item: Omit<FlowEntry, 'n'>): FlowEntry[] {
  const repeat = (item.kind === 'doc' || item.kind === 'file') && list.findIndex(
    x => x.way === item.way && x.kind === item.kind && x.label === item.label,
  )
  if (typeof repeat === 'number' && repeat >= 0) {
    return list.map((x, i) => (i === repeat ? { ...x, at: item.at, n: x.n + 1 } : x))
  }
  const next = [...list, { ...item, n: 1 }]
  // Keep what still waits; drop the oldest of the rest.
  while (next.length > IO_KEEP) {
    const old = next.findIndex(x => !x.isWaiting)
    if (old < 0) break
    next.splice(old, 1)
  }
  return next
}

async function noteFlow($: EngineInterface, item: Omit<FlowEntry, 'n'>): Promise<void> {
  try {
    await update($, ioAtom, list => addFlow(list, item))
  } catch {
    // Unrecorded.
  }
}

async function noteToolFlow($: EngineInterface, tool: string, input: Record<string, unknown>): Promise<void> {
  try {
    const item = ioOfTool(tool, input)
    if (item) await noteFlow($, { ...item, at: await $.clock.now() })
  } catch {
    // Unrecorded.
  }
}

/** The in-and-out strip, or rows of words where nothing draws pictures. */
function flowView(kit: Kit, items: readonly FlowItem[], px: number, isThinking: boolean, tool: ToolKind = 'claude'): RenderElement {
  const { Box, Text } = kit
  const room = px < 420 ? 3 : 5
  const rows = Math.max(1, sideChips(items, 0, room).length, sideChips(items, 1, room).length)
  if (kit.Svg) {
    return (
      <Box flexDirection="column">
        {heading(kit, 'In and out')}
        {picture(kit, flowSvg(items, { width: px, isThinking, tool, room }), flowSentence(items), {
          height: flowHeight(rows),
        })}
      </Box>
    )
  }
  const side = (way: 0 | 1) =>
    sideChips(items, way, room).map(c => (
      <Text dimColor={!c.isWaiting} wrap="truncate-end">
        {`${way === 0 ? '→' : '←'} ${c.isWaiting ? 'Waiting · ' : ''}${kindWord(c.kind)}: ${c.label}${c.n > 1 ? ` ×${c.n}` : ''}`}
      </Text>
    ))
  return (
    <Box flexDirection="column">
      {heading(kit, 'In and out')}
      {side(0)}
      {side(1)}
    </Box>
  )
}

/** The elements every view draws with; `Svg` where the surface has one. */
type Kit = Pick<Elements['desktop'], 'Box' | 'Text' | 'Button' | 'Input'> & {
  Svg?: Elements['desktop']['Svg']
}

// ---- what the timer keeps, between ticks ----------------------------------
// Module variables: a reload starts them over, and `session.start` (which a
// reload runs again) reads them back from the stored playheads.

let lastSnapshot = ''
let ticks = 0
let isTicking = false
/** The session's own folder: where a call that names no folder worked. */
let sessionCwd = ''
let lastNowWrite = 0
let isReplayPlaying = false
let isHistoryPlaying = false

// A playhead is not stored tick by tick: the picture plays by itself, and the
// pane keeps where it stood when play began and when that was. Where it
// stands now follows from the clock.
/** Compressed milliseconds of a replay played per millisecond of wall time. */
const replayRate = (pb: Playback): number => Math.max(1, pb.duration / REPLAY_TARGET_MS) * pb.speed

function replayPos(pb: Playback, now: number): number {
  if (!pb.isPlaying) return Math.min(pb.t, pb.duration)
  return Math.min(pb.duration, pb.t + Math.max(0, now - pb.startedAt) * replayRate(pb))
}

/** Days of history played per second of wall time. */
const historyRate = (hp: HistoryPlayback): number => HISTORY_DAYS_PER_SECOND * hp.speed

function historyPos(hp: HistoryPlayback, now: number): number {
  if (!hp.isPlaying) return Math.min(hp.day, hp.days)
  return Math.min(hp.days, hp.day + (Math.max(0, now - hp.startedAt) / 1000) * historyRate(hp))
}
let queued: { sessionId?: string; thenOpen?: boolean } | undefined
let isIndexing = false

const toSwarm = (a: AgentInfo): SwarmAgent => ({
  id: a.id,
  parentId: a.parentId,
  type: a.type,
  description: tidy(a.description),
  label: tidy(a.label.split('\n')[0] ?? a.description),
  status: a.status,
  model: a.model,
  // What it was last sent with, else what it was set to.
  effort: a.lastRequest?.effort ?? a.effort,
  tokenCount: a.tokenCount,
  contextWindowSize: a.contextWindowSize,
  tokenSamples: a.tokenSamples,
  startTime: a.startTime,
  costUsd: a.cost?.usd,
})

/** How an agent's turn ended: the engine calls an API error or a refusal a reason, not an abort. */
const endedAs = (e: { isAborted?: boolean; reason?: string }): string =>
  e.isAborted ? 'killed' : e.reason === 'error' || e.reason === 'refusal' ? 'failed' : 'completed'

/**
 * How and when each agent's latest turn ended, newest last. The engine drops an
 * agent from its list seconds after it ends, sometimes before a refresh saw how.
 */
const outcomes = new Map<string, { status: string; at: number }>()
const OUTCOMES_KEEP = 500
const OUTCOME_STALE_MS = 5000

function noteOutcome(id: string, status: string, at: number): void {
  outcomes.delete(id)
  outcomes.set(id, { status, at })
  if (outcomes.size > OUTCOMES_KEEP) outcomes.delete(outcomes.keys().next().value as string)
}

/** Agents of a chat that ended here (`/clear`), each with that chat's id: the engine lists them a while longer. */
const others = new Map<string, string>()

async function refresh($: EngineInterface, now: number) {
  // Back in that chat, they are its own again.
  const here = others.size > 0 ? await $.session.id() : ''
  const isHere = (a: { id: string }) => (others.get(a.id) ?? here) === here
  const list = (await $.agent.list()).filter(isHere)
  const before = new Map((await read($, agents)).filter(isHere).map(a => [a.id, a]))
  const listed = list.map(info => {
    const a = toSwarm(info)
    if (!isLive(a.status) && a.status !== 'idle') {
      // Its run time stops at the moment it was first seen finished.
      a.endedAt = before.get(a.id)?.endedAt ?? outcomes.get(a.id)?.at ?? now
    } else if (isLive(a.status) && now - (outcomes.get(a.id)?.at ?? now) > OUTCOME_STALE_MS) {
      // Still at work well after a turn ended: that ending was not its last.
      outcomes.delete(a.id)
    }
    return a
  })
  // A workflow's agents, which the list leaves out.
  const ids = new Set(listed.map(a => a.id))
  const wf = (await read($, workflowAgents)).filter(a => isHere(a) && !ids.has(a.id))
  for (const a of wf) ids.add(a.id)
  // The engine drops a finished subagent's task seconds after it ends: one
  // seen before and gone from the list now is over, and stays on the pane, as
  // its last turn ended. When that was not seen, it does not pass for done.
  const dropped = [...before.values()]
    .filter(a => !ids.has(a.id))
    .map(a =>
      isLive(a.status) || a.status === 'idle'
        ? { ...a, status: outcomes.get(a.id)?.status ?? 'unknown', endedAt: outcomes.get(a.id)?.at ?? now }
        : a,
    )
  const next = [...listed, ...wf, ...dropped]
  const json = JSON.stringify(next)
  if (json !== lastSnapshot) {
    lastSnapshot = json
    await update($, agents, () => next)
  }
  // Ages on screen: every second while something runs, seldom otherwise.
  const hasLive = next.some(a => isLive(a.status))
  if (now - lastNowWrite >= (hasLive ? 1000 : 15_000)) {
    lastNowWrite = now
    await update($, nowAtom, () => now)
  }
}

async function index($: EngineInterface) {
  const job = queued
  if (!job || isIndexing) return
  queued = undefined
  isIndexing = true
  await update($, indexStatus, s => ({ ...s, state: 'running' as const, note: undefined }))
  const ran = await runIndexer($, job.sessionId)
  isIndexing = false
  if (!ran.isOk) {
    await update($, indexStatus, s => ({ ...s, state: 'failed' as const, note: ran.note }))
    return
  }
  const loaded = await loadIndex($)
  await update($, indexStatus, () => ({
    state: 'ready' as const,
    generatedAt: loaded?.generatedAt,
    sessions: loaded?.rows.length ?? ran.sessions,
  }))
  // A one-chat run leaves the rest of the list as it was: a full one follows
  // when that is due.
  if (job.sessionId && loaded && needsFullRun(loaded, await $.clock.now())) queued = queued ?? {}
  if (job.thenOpen && job.sessionId) {
    forgetReplay(job.sessionId)
    await openReplay($, job.sessionId, 'chats')
  }
}

async function tick($: EngineInterface) {
  if (isTicking) return
  isTicking = true
  try {
    const now = await $.clock.now()
    ticks++
    if (ticks % 4 === 1) await refresh($, now)
    if (queued && !isIndexing) void index($)

    // A playing picture needs the pane only twice: when the stretch it
    // carries runs out, and when the replay ends.
    if (isReplayPlaying) {
      const pb = await read($, playback)
      if (!pb.isPlaying) isReplayPlaying = false
      else {
        const pos = replayPos(pb, now)
        const prepared = pb.sessionId ? await loadReplay($, pb.sessionId, pb.isFamily) : undefined
        if (pos >= pb.duration || !prepared) {
          isReplayPlaying = false
          await update($, playback, p => ({ ...p, t: p.duration, isPlaying: false }))
        } else if (pos >= replayUntil(prepared, pb.t)) {
          await update($, playback, p => ({ ...p, t: pos, startedAt: now }))
        }
      }
    }
    if (isHistoryPlaying) {
      const hp = await read($, history)
      if (!hp.isPlaying) isHistoryPlaying = false
      else {
        const pos = historyPos(hp, now)
        const loaded = await loadIndex($)
        const model = loaded ? historyFor(loaded.rows, await read($, view)) : undefined
        if (pos >= hp.days || !model) {
          isHistoryPlaying = false
          await update($, history, x => ({ ...x, day: x.days, isPlaying: false }))
        } else if (pos >= historyUntil(model, hp.day)) {
          await update($, history, x => ({ ...x, day: pos, startedAt: now }))
        }
      }
    }
  } finally {
    isTicking = false
  }
}

/**
 * Each workflow run's name by its id, as its Workflow call answered. The
 * call answers as the run starts, usually before its first agent; an agent
 * that started first is named here, the rest as they start.
 */
const runNames = new Map<string, string>()

/** Keeps a run's name from its Workflow call's answer. Never fails the call. */
async function noteRun($: EngineInterface, ran: unknown): Promise<void> {
  try {
    const result = (ran as { result?: { runId?: unknown; workflowName?: unknown } } | undefined)?.result
    const id = result?.runId
    const name = result?.workflowName
    if (typeof id !== 'string' || typeof name !== 'string' || !id || !name) return
    runNames.set(id, name)
    if ((await read($, workflowAgents)).some(a => a.run === id && a.runName !== name)) {
      await update($, workflowAgents, all => all.map(a => (a.run === id ? { ...a, runName: name } : a)))
      await refresh($, await $.clock.now())
    }
  } catch {
    // Unnamed: the run's row reads Workflow.
  }
}

function openPane($: EngineInterface) {
  return $.ui.open({ id: PANE, title: TITLE })
}

/**
 * Opens the pane by itself, once a session: after that it is the person's to
 * close and reopen, and a reload never brings a closed pane back. An open
 * refused for want of a surface (`ui.open: no-surface`) does not count: the
 * next surface to attach asks again.
 */
async function autoOpen($: EngineInterface): Promise<void> {
  try {
    if (await read($, hasAutoOpened)) return
    // Marked first, so two events close together open it once.
    await update($, hasAutoOpened, () => true)
    try {
      await openPane($)
    } catch {
      await update($, hasAutoOpened, () => false)
    }
  } catch {
    // The pane stays shut; /swarm still opens it.
  }
}

/** The index is old, or holds a one-chat run with no full run of this version behind it. */
const needsFullRun = (loaded: { generatedAt: number; isPartial: boolean }, now: number): boolean =>
  loaded.isPartial || now - loaded.generatedAt > STALE_MS

/** Makes sure an index exists and is recent; never blocks on building it. */
async function ensureIndex($: EngineInterface) {
  const loaded = await loadIndex($)
  const now = await $.clock.now()
  if (!loaded) {
    queued = queued ?? {}
    await update($, indexStatus, s => (s.state === 'running' ? s : { ...s, state: 'queued' as const }))
    return undefined
  }
  if (needsFullRun(loaded, now) && !isIndexing) queued = queued ?? {}
  // A saved account the index no longer names (renamed, or gone) would show
  // an empty history: widen to every account instead.
  const saved = (await read($, view)).account
  if (saved && !sourcesOf(loaded.rows).accounts.some(a => a[0] === saved)) {
    await update($, view, v => ({ ...v, account: '', page: 0 }))
  }
  await update($, indexStatus, s =>
    s.state === 'running' || (s.state === 'ready' && s.generatedAt === loaded.generatedAt)
      ? s
      : { state: 'ready' as const, generatedAt: loaded.generatedAt, sessions: loaded.rows.length },
  )
  return loaded
}

async function setMode($: EngineInterface, mode: ViewMode) {
  if (mode === 'chats' || mode === 'history') {
    const loaded = await ensureIndex($)
    if (mode === 'history' && loaded) {
      const model = historyFor(loaded.rows, await read($, view))
      const days = model?.days.length ?? 0
      // Opens on the whole history, every chat in its folder.
      await update($, history, hp =>
        hp.days === days && days > 0 ? hp : { day: days, days, isPlaying: false, speed: 1, startedAt: 0 },
      )
    }
  }
  const now = await $.clock.now()
  if (mode !== 'replay') {
    isReplayPlaying = false
    await update($, playback, p => (p.isPlaying ? { ...p, t: replayPos(p, now), isPlaying: false } : p))
  }
  if (mode !== 'history') {
    isHistoryPlaying = false
    await update($, history, hp => (hp.isPlaying ? { ...hp, day: historyPos(hp, now), isPlaying: false } : hp))
  }
  await update($, view, v => ({ ...v, mode }))
}

async function openReplay($: EngineInterface, id: string, from: View['from'], isFamily = false) {
  const prepared = await loadReplay($, id, isFamily)
  if (!prepared) {
    $.ui.toast('No replay for that chat yet. If it is new, wait for its first reply, then try again.')
    return
  }
  const now = await $.clock.now()
  isHistoryPlaying = false
  await update($, history, hp => (hp.isPlaying ? { ...hp, day: historyPos(hp, now), isPlaying: false } : hp))
  await update($, playback, () => ({
    sessionId: id,
    t: 0,
    duration: prepared.duration,
    isPlaying: true,
    speed: 1,
    startedAt: now,
    isFamily,
  }))
  isReplayPlaying = true
  await update($, view, v => ({ ...v, mode: 'replay' as const, sessionId: id, from }))
}

/** Indexes the chat this session is, then replays it. */
async function replayThisChat($: EngineInterface) {
  const id = await $.session.id()
  queued = { sessionId: id, thenOpen: true }
  await update($, indexStatus, s => ({ ...s, state: 'queued' as const }))
}

async function toggleReplay($: EngineInterface) {
  const now = await $.clock.now()
  const next = await update($, playback, p =>
    p.isPlaying
      ? { ...p, t: replayPos(p, now), isPlaying: false }
      : { ...p, isPlaying: true, startedAt: now, t: p.t >= p.duration ? 0 : p.t },
  )
  isReplayPlaying = next.isPlaying
}

/** Moves the playhead; `to` reads where it stands now. A playing replay plays on from there. */
async function seekReplay($: EngineInterface, to: (p: Playback) => number) {
  const now = await $.clock.now()
  await update($, playback, p => {
    const at = { ...p, t: replayPos(p, now) }
    return { ...at, t: Math.max(0, Math.min(p.duration, to(at))), startedAt: now }
  })
}

async function speedReplay($: EngineInterface) {
  const now = await $.clock.now()
  await update($, playback, p => ({ ...p, t: replayPos(p, now), startedAt: now, speed: nextSpeed(p.speed) }))
}

async function toggleHistory($: EngineInterface) {
  const now = await $.clock.now()
  const next = await update($, history, hp =>
    hp.isPlaying
      ? { ...hp, day: historyPos(hp, now), isPlaying: false }
      : { ...hp, isPlaying: true, startedAt: now, day: hp.day >= hp.days - 0.01 ? 0 : hp.day },
  )
  isHistoryPlaying = next.isPlaying
}

/** Narrows the list and the history to one tool or one machine, or widens them again. */
async function setScope($: EngineInterface, change: (v: View, sources: Sources) => Partial<View>) {
  const loaded = await loadIndex($)
  if (!loaded) return
  const sources = sourcesOf(loaded.rows)
  const next = await update($, view, v => ({ ...v, ...change(v, sources), page: 0 }))
  // The history covers other days now: it opens whole again.
  const days = historyFor(loaded.rows, next)?.days.length ?? 0
  isHistoryPlaying = false
  await update($, history, hp => ({ day: days, days, isPlaying: false, speed: hp.speed, startedAt: 0 }))
}

/** All tools, then each tool that has chats, in turn. */
const nextTool = (v: View, sources: Sources): Partial<View> => {
  const names: View['tool'][] = ['all', ...TOOL_KINDS.filter(k => sources[k] > 0)]
  return { tool: names[(names.indexOf(v.tool ?? 'all') + 1) % names.length] ?? 'all' }
}

const toolName = (k: ToolKind): string => (k === 'claude' ? 'Claude' : TOOL_LOOK[k].name)

const nextHost = (v: View, sources: Sources): Partial<View> => {
  const names = ['', ...sources.hosts.map(h => h[0])]
  return { host: names[(names.indexOf(v.host ?? '') + 1) % names.length] ?? '' }
}

const nextAccount = (v: View, sources: Sources): Partial<View> => {
  const names = ['', ...sources.accounts.map(a => a[0])]
  return { account: names[(names.indexOf(v.account ?? '') + 1) % names.length] ?? '' }
}

const nextSection = (v: View, sources: Sources): Partial<View> => {
  const names = ['', ...sources.sections.map(x => x[0])]
  return { section: names[(names.indexOf(v.section ?? '') + 1) % names.length] ?? '' }
}

/** An account as the pane names it: the account, after its tool when that is not Claude. */
export function accountName(key: string): string {
  const at = key.indexOf(':')
  const tool = key.slice(0, at)
  const name = key.slice(at + 1)
  const shown = name === 'default' ? 'main account' : name
  return tool === 'claude' ? shown : `${toolName(toolOf({ tool }))} ${shown}`
}

type ScopeActions = { onTool: () => void; onHost: () => void; onAccount: () => void; onSection: () => void }

/** The buttons that pick a tool, a machine, an account and a sidebar section, when there is more than one. */
function scopeButtons(kit: Kit, sources: Sources | undefined, v: View, on: ScopeActions): RenderElement[] {
  const { Button } = kit
  const out: RenderElement[] = []
  if (!sources) return out
  const present = TOOL_KINDS.filter(k => sources[k] > 0)
  if (present.length > 1) {
    const label = v.tool && v.tool !== 'all' ? `${toolName(v.tool)} only` : 'Every tool'
    out.push(<Button key="scope-tool" label={label} variant="secondary" onPress={on.onTool} />)
  }
  if (sources.hosts.length > 1) {
    out.push(
      <Button key="scope-host" label={v.host ? `Only ${v.host}` : 'Every machine'} variant="secondary" onPress={on.onHost} />,
    )
  }
  if (hasManyAccounts(sources) || v.account) {
    out.push(
      <Button
        key="scope-account"
        label={v.account ? `Only ${accountName(v.account)}` : 'Every account'}
        variant="secondary"
        onPress={on.onAccount}
      />,
    )
  }
  if (sources.sections.length > 0 || v.section) {
    out.push(
      <Button
        key="scope-section"
        label={v.section ? `Section: ${v.section}` : 'Every section'}
        variant="secondary"
        onPress={on.onSection}
      />,
    )
  }
  return out
}

/**
 * What the list below may lack: a machine the last refresh could not reach, or
 * had no time to copy whole, and what it could not read here. `kept` says that
 * too, and which old replays it left alone because of it.
 */
function hostNotes(
  kit: Kit,
  hosts: HostNote[],
  kept: string | undefined,
  missed: string | undefined,
  now: number,
): RenderElement | null {
  const { Text } = kit
  const notes = hosts
    .filter(h => !h.ok)
    .map(h => `Could not reach ${h.name}${h.at ? `; its chats are from ${fmtAgo(now - h.at)}` : ''}.`)
  for (const h of hosts) {
    if (h.late) notes.push(`${h.late} ${h.late === 1 ? 'chat' : 'chats'} from ${h.name} still to come.`)
  }
  if (kept) notes.push(`${kept}.`)
  else if (missed) notes.push(`Not everything could be read: ${missed}.`)
  if (notes.length === 0) return null
  return (
    <Text dimColor size="footnote">
      {notes.join(' ')}
    </Text>
  )
}

async function seekHistory($: EngineInterface, to: (hp: HistoryPlayback) => number) {
  const now = await $.clock.now()
  await update($, history, hp => {
    const at = { ...hp, day: historyPos(hp, now) }
    return { ...at, day: Math.max(0, Math.min(hp.days, to(at))), startedAt: now }
  })
}

async function speedHistory($: EngineInterface) {
  const now = await $.clock.now()
  await update($, history, hp => ({ ...hp, day: historyPos(hp, now), startedAt: now, speed: nextSpeed(hp.speed) }))
}

const nextSpeed = (speed: number): number =>
  SPEEDS[(SPEEDS.findIndex(s => s === speed) + 1) % SPEEDS.length] ?? 1

// ---- drawing: shared pieces -----------------------------------------------

function tabs(kit: Kit, mode: ViewMode, go: (mode: ViewMode) => void, aside?: RenderElement): RenderElement {
  const { Box, Button } = kit
  const at = mode === 'replay' ? 'chats' : mode
  const tab = (id: ViewMode, label: string) => (
    <Button key={`tab-${id}`} label={label} variant={at === id ? 'primary' : 'secondary'} onPress={() => go(id)} />
  )
  return (
    <Box flexDirection="row" gap={1} alignItems="center" flexWrap="wrap">
      {tab('live', 'Live')}
      {tab('chats', 'Chats')}
      {tab('history', 'History')}
      {aside ?? null}
    </Box>
  )
}

function heading(kit: Kit, text: string, aside?: RenderElement): RenderElement {
  const { Box, Text } = kit
  return (
    <Box flexDirection="row" justifyContent="space-between" alignItems="center">
      <Text weight="semibold">{text}</Text>
      {aside ?? null}
    </Box>
  )
}

/** The longest picture the host takes. */
const HOST_LIMIT = 131_072

function picture(
  kit: Kit,
  source: string,
  alt: string,
  extra?: { height?: number; width?: number; isInteractive?: boolean },
) {
  const { Box, Svg, Text } = kit
  if (!Svg) return null
  // The host drops the whole pane, its buttons too, over one picture too big.
  if (source.length > HOST_LIMIT) return <Text dimColor>There is too much here to draw as one picture.</Text>
  return (
    <Box flexDirection="row" justifyContent="center">
      <Svg source={source} alt={alt} width={extra?.width} height={extra?.height} isInteractive={extra?.isInteractive} />
    </Box>
  )
}

// ---- drawing: live --------------------------------------------------------

/** The pane's body: rows tall, cells across. Lists fill it, and past it the pane scrolls. */
type Fit = { rows: number; cols: number }

/** Lists show at least this many, else as many as the pane's rows, at most `most`. */
const fitCount = (fit: Fit, least: number, most: number): number => Math.max(least, Math.min(most, Math.floor(fit.rows)))

type LiveData = {
  list: SwarmAgent[]
  act: Record<string, Activity>
  recent: FeedItem[]
  places: Record<string, PlaceTally>
  now: number
  px: number
  fit: Fit
  /** What came in and went out; absent, the strip is left out. */
  io?: FlowEntry[]
}

function liveNodes(list: SwarmAgent[]): SwarmNode[] {
  return list.map(a => {
    return {
      id: a.id,
      parent: a.parentId,
      label: a.description || a.type,
      // Coloured by what it does; a workflow's generic type falls back to role or model.
      kind: colorKeyOf({ type: a.type, desc: a.description, model: a.model }),
      // Only what changes when an agent starts or ends: the picture is an
      // image, and a new image on every tool call made the pane flicker.
      sub: a.type,
      status: a.status,
      tip: `${a.description || a.type}\n${a.type}${a.model || a.effort !== undefined ? ` · ${fmtModelEffort(a.model, a.effort)}` : ''}\n${
        wordOf(a.status)
      }`,
      tokens: steppedTokens(a.tokenCount),
      start: a.startTime,
      ...(a.run !== undefined ? { run: a.run, stage: a.stage, runName: a.runName } : {}),
    }
  })
}

/**
 * Tokens rounded to one of eight sizes on the shared log scale, so a node
 * grows in a few steps and its picture is not redrawn on every token.
 * No reading is no reading, never zero.
 */
function steppedTokens(tokens: number): number | undefined {
  if (!Number.isFinite(tokens) || tokens <= 0) return undefined
  const step = Math.round(tokenFraction(tokens) * 8) / 8
  return step <= 0 ? 1 : 2000 * Math.expm1(step * Math.log1p(160))
}

function runTime(a: SwarmAgent, now: number): string {
  return fmtDuration((a.endedAt ?? now) - a.startTime)
}

/** A tile's mark as a character: folder, terminal, web, connector, other, agent. */
const PLACE_GLYPH: Record<number, string> = {
  0: '▤',
  [MARK_SHELL]: '›',
  [MARK_WEB]: '◍',
  [MARK_PLUG]: '⌁',
  [MARK_DOT]: '○',
  [MARK_AGENT]: '⇄',
}
const BAR_CELLS = 14
/** A tile's narrowest: as wide as tiles always were. */
const TILE_MIN = 24
/** A narrow pane's tiles may go this thin, so two still share a row. */
const TILE_NARROW = 20
const TILE_MOST = 48
/** Places shown as tiles; the rest are summed in a line under them. */
const TILES_MOST = 24

/**
 * Where this chat's tool calls went, as rows the pane updates in place. Kept
 * out of the swarm picture: an image is swapped whole, and swapping it on
 * every call made the pane flicker.
 */
function placeTiles(kit: Kit, tiles: { name: string; mark: number; calls: number; tone: number }[], cols: number): RenderElement {
  const { Box, Text } = kit
  // As many tiles a row as fit at their narrowest, then widened to fill it.
  const least = cols < 2 * TILE_MIN + 1 ? TILE_NARROW : TILE_MIN
  const perRow = Math.max(1, Math.floor((cols + 1) / (least + 1)))
  const width = Math.max(least, Math.min(TILE_MOST, Math.floor((cols - (perRow - 1)) / perRow)))
  const cells = Math.round((BAR_CELLS * width) / TILE_MIN)
  const shown = tiles.slice(0, Math.max(8, Math.min(TILES_MOST, perRow * 4)))
  const rest = tiles.slice(shown.length).reduce((n, t) => n + t.calls, 0)
  const most = Math.max(1, ...shown.map(t => t.calls))
  return (
    <Box flexDirection="column" gap={1}>
      {heading(kit, 'Where the tool calls went')}
      <Box flexDirection="row" flexWrap="wrap" gap={1}>
        {shown.map(t => {
          const color = ACTION_KINDS[t.tone]?.color
          const lit = Math.max(1, Math.round((t.calls / most) * cells))
          return (
            <Box flexDirection="column" borderStyle="round" borderDimColor paddingX={1} width={width}>
              <Box flexDirection="row" justifyContent="space-between" gap={1}>
                <Box flexDirection="row" gap={1} flexShrink={1}>
                  <Text color={t.mark === MARK_AGENT ? ACTION_KINDS[t.tone]?.color : undefined} dimColor={t.mark !== MARK_AGENT}>
                    {PLACE_GLYPH[t.mark] ?? '○'}
                  </Text>
                  <Text weight="semibold" wrap="truncate-start">
                    {t.name}
                  </Text>
                </Box>
                <Text dimColor tabular>
                  {String(t.calls)}
                </Text>
              </Box>
              <Box flexDirection="row">
                <Text color={color}>{'━'.repeat(lit)}</Text>
                <Text dimColor>{'━'.repeat(cells - lit)}</Text>
              </Box>
            </Box>
          )
        })}
      </Box>
      {rest > 0 && <Text dimColor size="footnote">{`and ${plural(rest, 'call')} to ${tiles.length - shown.length} more places`}</Text>}
      <Box flexDirection="row" gap={2} flexWrap="wrap">
        {ACTION_KINDS.map(k => (
          <Text dimColor size="footnote">
            <Text color={k.color}>{'━ '}</Text>
            {k.name}
          </Text>
        ))}
      </Box>
    </Box>
  )
}

function liveView(kit: Kit, d: LiveData, onClear: () => void): RenderElement {
  const { Box, Text, Button } = kit
  const { list, act, recent, now, px } = d
  // Where the calls went: other agents first, then the busiest places.
  const spots = Object.entries(d.places).sort(
    (a, b) => (a[1].mark === MARK_AGENT ? 0 : 1) - (b[1].mark === MARK_AGENT ? 0 : 1) || b[1].calls - a[1].calls,
  )
  const tiles = spots.map(([name, tally]) => ({
    name,
    mark: tally.mark,
    calls: tally.calls,
    tone: Math.max(0, tally.kinds.indexOf(Math.max(0, ...tally.kinds))),
  }))
  const running = list.filter(a => isLive(a.status) || a.status === 'idle')
  const done = list.filter(a => !isLive(a.status) && a.status !== 'idle')
  const tally = tallyOf(list)
  const cost = list.reduce((n, a) => n + (a.costUsd ?? 0), 0)
  const tokens = list.reduce((n, a) => n + a.tokenCount, 0)
  const main = act[MAIN]
  const nameOf = (id: string) =>
    id === MAIN ? 'Main' : (list.find(a => a.id === id)?.description ?? 'Agent')
  // A handful of agents sit in two wings of rows: tall enough for the rows.
  const nodes = liveNodes(list)
  const graphH = liveGraphHeight(nodes, px)

  const summary =
    list.length === 0 ? (
      <Text dimColor>No agents in this chat yet.</Text>
    ) : (
      <Box flexDirection="row" gap={2} flexWrap="wrap">
        <Text weight="semibold">{plural(list.length, 'agent')}</Text>
        <Text color={tally.running > 0 ? textOfStatus('running') : undefined} dimColor={tally.running === 0}>
          {`${tally.running} running`}
        </Text>
        {tally.waiting > 0 && <Text color={textOfStatus('waiting')}>{`${tally.waiting} waiting`}</Text>}
        {tally.idle > 0 && <Text dimColor>{`${tally.idle} idle`}</Text>}
        <Text color={tally.done > 0 ? textOfStatus('completed') : undefined} dimColor={tally.done === 0}>
          {`${tally.done} done`}
        </Text>
        {tally.failed > 0 && <Text color={textOfStatus('failed')}>{`${tally.failed} failed`}</Text>}
        {tally.stopped > 0 && <Text color={textOfStatus('killed')}>{`${tally.stopped} stopped`}</Text>}
        {tally.unknown > 0 && <Text dimColor>{`${tally.unknown} unknown`}</Text>}
        <Text dimColor>{`${fmtTokens(tokens)} tokens`}</Text>
        {cost > 0 && <Text dimColor>{fmtCost(cost)}</Text>}
      </Box>
    )

  const card = (a: SwarmAgent) => {
    const c = colorOfStatus(a.status)
    const mine = act[a.id]
    const share = a.contextWindowSize ? a.tokenCount / a.contextWindowSize : 0
    const meta = [a.type, fmtModelEffort(a.model, a.effort), plural(mine?.calls ?? 0, 'tool call'), fmtCost(a.costUsd ?? 0)]
      .filter(Boolean)
      .join(' · ')
    return (
      <Box flexDirection="column" borderStyle="round" borderColor={c} paddingX={1}>
        <Box flexDirection="row" justifyContent="space-between" gap={1}>
          <Box flexDirection="row" gap={1} flexShrink={1}>
            <Text color={textOfStatus(a.status)}>{glyphOf(a.status)}</Text>
            <Text weight="semibold" wrap="truncate-end">
              {a.description || a.type}
            </Text>
          </Box>
          <Text dimColor tabular wrap="clip">
            {runTime(a, now)}
          </Text>
        </Box>
        <Text dimColor size="footnote" wrap="truncate-end">
          {meta}
        </Text>
        {mine?.current ? (
          <Text color={textOfStatus(a.status)} wrap="truncate-end">{`▸ ${fmtTool(mine.current)}`}</Text>
        ) : (
          <Text dimColor wrap="truncate-end">
            {a.status === 'running'
              ? mine?.last
                ? `Thinking · last ran ${fmtTool(mine.last)}`
                : 'Thinking'
              : wordOf(a.status)}
          </Text>
        )}
        {a.label && a.label !== a.description && (
          <Text dimColor size="footnote" maxLines={2}>
            {a.label}
          </Text>
        )}
        {kit.Svg && a.tokenCount > 0 && (
          <Box flexDirection="row" gap={1} alignItems="center">
            <kit.Svg source={sparkSvg(a.tokenSamples, c)} alt="Token use over the last minute" />
            <kit.Svg source={meterSvg(share, c)} alt={`Context ${Math.round(share * 100)}% full`} />
            <Text dimColor size="footnote" tabular wrap="clip">
              {a.contextWindowSize
                ? `${fmtTokens(a.tokenCount)} of ${fmtTokens(a.contextWindowSize)} context`
                : `${fmtTokens(a.tokenCount)} tokens`}
            </Text>
          </Box>
        )}
      </Box>
    )
  }

  const row = (a: SwarmAgent) => {
    const c = colorOfStatus(a.status)
    const doing = isLive(a.status) ? act[a.id]?.current : undefined
    const meta = [
      doing ? `▸ ${fmtTool(doing)}` : '',
      a.type,
      fmtModelEffort(a.model, a.effort),
      plural(act[a.id]?.calls ?? 0, 'tool call'),
      `${fmtTokens(a.tokenCount)} tokens`,
      fmtCost(a.costUsd ?? 0),
    ]
      .filter(Boolean)
      .join(' · ')
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between" gap={1}>
          <Box flexDirection="row" gap={1} flexShrink={1}>
            <Text color={textOfStatus(a.status)}>{glyphOf(a.status)}</Text>
            <Text wrap="truncate-end">{a.description || a.type}</Text>
          </Box>
          <Text dimColor tabular wrap="clip">
            {runTime(a, now)}
          </Text>
        </Box>
        <Text dimColor size="footnote" wrap="truncate-end">
          {meta}
        </Text>
      </Box>
    )
  }

  const isDense = running.length > 6
  const shownRunning = running.slice(0, isDense ? 16 : 6)
  // What went wrong first: the list is short, and that is what it is read for.
  const shownDone = [...done].reverse().sort((a, b) => Number(isBad(b.status)) - Number(isBad(a.status))).slice(0, 12)
  // A screenful of calls, more on a taller pane: the pane scrolls past it.
  const calls = recent.filter(f => !isNoiseTool(f.tool)).slice(-fitCount(d.fit, 8, 60)).reverse()

  return (
    <Box flexDirection="column" gap={1}>
      {summary}
      {picture(
        kit,
        swarmSvg(nodes, {
          width: px,
          height: graphH,
          // Nothing here may change with each tool call: see liveNodes.
          // Busy from its first call of a stretch to ten seconds after its last,
          // so the spark thinks without the picture changing on every call.
          isMainActive: running.length > 0 || (main?.lastAt !== undefined && now - main.lastAt < 10_000),
          mainTip: 'Main conversation',
          emptyText: 'Agents appear here as they start',
        }),
        `Swarm graph: the main conversation with ${plural(list.length, 'agent')}${list.length > 0 ? `, ${tallyWords(tally)}` : ''}`,
        // Drawn in a frame, which is 300 pixels wide unless told: without a width the graph shrinks to fit.
        { height: graphH, width: px, isInteractive: true },
      )}
      {d.io &&
        flowView(
          kit,
          // A file read again counts in the replay, not here: the strip changes
          // only when something new comes in or goes out.
          d.io.map(x => (x.kind === 'doc' || x.kind === 'file' ? { ...x, n: 1 } : x)),
          px,
          running.length > 0 || (main?.lastAt !== undefined && now - main.lastAt < 10_000),
        )}
      {tiles.length > 0 && placeTiles(kit, tiles, d.fit.cols)}
      {shownRunning.length > 0 && (
        <Box flexDirection="column" gap={1}>
          {heading(kit, tally.running === running.length ? 'Running' : 'Running, waiting or idle')}
          {shownRunning.map(isDense ? row : card)}
          {running.length > shownRunning.length && (
            <Text dimColor>{`and ${running.length - shownRunning.length} more`}</Text>
          )}
        </Box>
      )}
      {shownDone.length > 0 && (
        <Box flexDirection="column" gap={1}>
          {heading(kit, 'Finished', <Button key="clear-finished" label="Clear" variant="secondary" onPress={onClear} />)}
          {shownDone.map(row)}
          {done.length > shownDone.length && (
            <Text dimColor>{`and ${done.length - shownDone.length} earlier`}</Text>
          )}
        </Box>
      )}
      {calls.length > 0 && (
        <Box flexDirection="column">
          {heading(kit, 'Recent tool calls')}
          {calls.map((f, k) => (
            <Box flexDirection="row" gap={1}>
              <Box width={9} flexShrink={0}>
                <Text dimColor tabular wrap="clip">
                  {fmtAgo(now - f.at)}
                </Text>
              </Box>
              <Box width={16} flexShrink={0}>
                <Text dimColor={f.agent === MAIN || calls[k - 1]?.agent === f.agent} wrap="truncate-end">
                  {calls[k - 1]?.agent === f.agent ? '〃' : nameOf(f.agent)}
                </Text>
              </Box>
              <Text color={ACTION_KINDS[f.kind ?? -1]?.color} dimColor={f.kind === undefined}>
                {'●'}
              </Text>
              <Box flexShrink={1} flexDirection="row" gap={1}>
                <Text wrap="truncate-end">{fmtTool(f.tool)}</Text>
                {f.place !== undefined && <Text dimColor wrap="truncate-end">{`→ ${f.place}`}</Text>}
              </Box>
            </Box>
          ))}
        </Box>
      )}
    </Box>
  )
}

function liveText(kit: Kit, d: LiveData): RenderElement {
  const { Box, Text } = kit
  const { list, act, now } = d
  const rows: { depth: number; a: SwarmAgent }[] = []
  const known = new Set(list.map(a => a.id))
  const walk = (parent: string | undefined, depth: number) => {
    for (const a of list) {
      const p = a.parentId !== undefined && known.has(a.parentId) ? a.parentId : undefined
      if (p !== parent) continue
      rows.push({ depth, a })
      if (depth < 8) walk(a.id, depth + 1)
    }
  }
  walk(undefined, 1)
  return (
    <Box flexDirection="column">
      <Text color={MAIN_COLOR}>{`✻ Main${act[MAIN]?.current ? `  ▸ ${fmtTool(act[MAIN]!.current!)}` : ''}`}</Text>
      {rows.map(({ depth, a }) => (
        <Text color={textOfStatus(a.status)} dimColor={!isLive(a.status)} wrap="truncate-end">
          {`${'  '.repeat(depth)}${glyphOf(a.status)} ${a.type} · ${clip(a.description, 32)}${
            act[a.id]?.current ? `  ▸ ${fmtTool(act[a.id]!.current!)}` : ''
          }  ${runTime(a, now)}  ${fmtTokens(a.tokenCount)}`}
        </Text>
      ))}
      {list.length === 0 && <Text dimColor>No agents yet. They appear here as they start.</Text>}
    </Box>
  )
}

// ---- drawing: the chat list -----------------------------------------------

/** Where a chat's work came from and went: what it continues, and what picked it up. */
export function workNote(r: SessionRow, kin?: Kin): string {
  const from = r.cont ? kin?.rowOf.get(r.cont) : undefined
  const later = kin?.next.get(r.id)?.length ?? 0
  return [
    from ? (r.contAccount ? `continues a chat from ${accountName(r.contAccount)}` : 'continues a chat') : '',
    later > 0 ? `continued in ${plural(later, 'chat')}` : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

/**
 * How a chat row reads: under a day heading its time alone, the host only when
 * it is not the usual one, and the account only when there is more than one.
 */
type RowLook = { hasHosts?: boolean; hasAccounts?: boolean; home?: string; isDated?: boolean; isAgentsAside?: boolean }

export function sessionMeta(r: SessionRow, kin?: Kin, look: RowLook = {}): string {
  const kids = kin?.kids.get(r.id)?.length ?? 0
  const peers = kin?.peers.get(r.id)?.size ?? 0
  const blocked = r.state === 'blocked' ? (r.needs ? `blocked: ${r.needs}` : 'blocked') : ''
  return [
    r.pinned ? 'pinned' : '',
    toolOf(r) === 'claude' ? '' : toolName(toolOf(r)),
    look.hasHosts && r.host && r.host !== look.home ? r.host : '',
    look.hasAccounts ? accountName(accountOf(r)) : '',
    r.section ?? '',
    r.project,
    blocked || (r.state === 'review_ready' ? 'ready for review' : ''),
    look.isDated ? fmtTime(r.start) : fmtMoment(r.start),
    r.agents > 0 && !look.isAgentsAside ? plural(r.agents, 'agent') : '',
    plural(r.tools, 'tool call'),
    kids > 0 ? `started ${plural(kids, 'chat')}` : '',
    r.parent && kin?.rowOf.has(r.parent) ? ((r.depth ?? 1) > 1 ? `nested ${r.depth} deep` : 'started by a chat') : '',
    workNote(r, kin),
    peers > 0 ? `messages with ${plural(peers, 'chat')}` : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

function sessionRow(kit: Kit, r: SessionRow, onOpen: () => void, kin?: Kin, look: RowLook = {}): RenderElement {
  const { Box, Text, Button } = kit
  return (
    <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={1}>
      <Box flexDirection="column" flexShrink={1}>
        <Text weight="medium" wrap="truncate-end">
          {r.title}
        </Text>
        <Text dimColor size="footnote" wrap="truncate-end">
          {sessionMeta(r, kin, look)}
        </Text>
      </Box>
      <Box flexDirection="row" gap={1} alignItems="center" flexShrink={0}>
        {look.isAgentsAside && r.agents > 0 && (
          <Text size="footnote" tabular color={ACCENT}>
            {plural(r.agents, 'agent')}
          </Text>
        )}
        <Button key={`replay-${r.id}`} label={`Replay ${r.title}`} variant="secondary" onPress={onOpen}>
          Replay
        </Button>
      </Box>
    </Box>
  )
}

function indexLine(kit: Kit, status: IndexStatus, now: number, onRefresh: () => void): RenderElement {
  const { Box, Text, Button } = kit
  const busy = status.state === 'running' || status.state === 'queued'
  const text = busy
    ? status.generatedAt
      ? 'Updating the index…'
      : 'Reading your chat history. The first pass takes a minute or two.'
    : status.state === 'failed'
      ? `Could not index your chats: ${status.note ?? 'unknown error'}`
      : status.generatedAt
        ? `${plural(status.sessions ?? 0, 'chat')} indexed · updated ${fmtAgo(now - status.generatedAt)}`
        : 'No index yet.'
  return (
    <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={1}>
      <Text dimColor size="footnote" color={status.state === 'failed' ? textOfStatus('failed') : undefined}>
        {text}
      </Text>
      {!busy && <Button key="refresh-index" label="Refresh" variant="secondary" onPress={onRefresh} />}
    </Box>
  )
}

type ChatActions = {
  onQuery: (text: string) => void
  onSwarmsOnly: () => void
  onSort: () => void
  onPage: (delta: number) => void
  onOpen: (id: string) => void
  onThisChat: () => void
  onRefresh: () => void
  onTool: () => void
  onHost: () => void
  onAccount: () => void
  onSection: () => void
}

function chatsView(
  kit: Kit,
  rows: SessionRow[] | undefined,
  sources: Sources | undefined,
  hosts: HostNote[],
  kept: string | undefined,
  missed: string | undefined,
  v: View,
  status: IndexStatus,
  now: number,
  on: ChatActions,
  /** Ties across every chat, not only the shown ones: a filter must not hide where work came from. */
  kin?: Kin,
  fit: Fit = { rows: 0, cols: 0 },
): RenderElement {
  const { Box, Text, Button, Input } = kit
  // A page is as many chats as the pane has rows: two to three screens of
  // them at two lines a chat, scrolled; older pages past that.
  const size = fitCount(fit, PAGE, 100)
  const q = v.query.trim().toLowerCase()
  const matches = (rows ?? []).filter(
    r =>
      (!v.isSwarmsOnly || r.agents > 0) &&
      (q === '' ||
        r.title.toLowerCase().includes(q) ||
        r.project.toLowerCase().includes(q) ||
        (r.section ?? '').toLowerCase().includes(q)),
  )
  // The index is newest first; the other order puts the biggest swarms on top.
  if (v.sort === 'agents') matches.sort((a, b) => b.agents - a.agents || b.start - a.start)
  const pages = Math.max(1, Math.ceil(matches.length / size))
  const page = Math.min(v.page, pages - 1)
  const shown = matches.slice(page * size, page * size + size)
  const hasHosts = (sources?.hosts.length ?? 0) > 1
  const hasAccounts = hasManyAccounts(sources) && !v.account
  // This machine goes unsaid; only chats from the others name theirs. The
  // indexer lists the machine it runs on first.
  const home = hosts[0]?.name
  // Newest first, the list falls into days, each under its heading, and a row
  // keeps only its time; a list by size keeps each row's date.
  const isDated = v.sort !== 'agents'
  const look: RowLook = { hasHosts, hasAccounts, home, isDated, isAgentsAside: true }
  const today = dayOf(now)
  const listed: RenderElement[] = []
  let lastDay: number | undefined
  for (const r of shown) {
    const day = dayOf(r.start)
    if (isDated && day !== lastDay) {
      listed.push(
        <Box key={`day-${day}`} paddingTop={lastDay === undefined ? 0 : 1}>
          <Text weight="semibold" size="footnote" dimColor>
            {fmtDayHeading(day, today)}
          </Text>
        </Box>,
      )
      lastDay = day
    }
    listed.push(sessionRow(kit, r, () => on.onOpen(r.id), kin, look))
  }
  return (
    <Box flexDirection="column" gap={1}>
      {indexLine(kit, status, now, on.onRefresh)}
      {hostNotes(kit, hosts, kept, missed, now)}
      <Input
        key="chat-search"
        placeholder="Search by title, project or section"
        value={v.query}
        submitLabel="search"
        onInput={on.onQuery}
        onSubmit={on.onQuery}
      />
      <Box flexDirection="row" gap={1} flexWrap="wrap">
        <Button
          key="swarms-only"
          label={v.isSwarmsOnly ? 'Showing chats with agents' : 'Showing all chats'}
          variant="secondary"
          onPress={on.onSwarmsOnly}
        />
        <Button
          key="chat-sort"
          label={v.sort === 'agents' ? 'Most agents first' : 'Newest first'}
          variant="secondary"
          onPress={on.onSort}
        />
        {scopeButtons(kit, sources, v, on)}
        <Button key="replay-this" label="Replay this chat" variant="secondary" onPress={on.onThisChat} />
      </Box>
      {rows !== undefined && matches.length === 0 && (
        <Text dimColor>{q === '' ? 'No chats to show.' : `No chats match “${v.query.trim()}”.`}</Text>
      )}
      {listed}
      {matches.length > size && (
        <Box flexDirection="row" justifyContent="space-between" alignItems="center">
          <Text dimColor size="footnote" tabular>
            {`${page * size + 1}–${page * size + shown.length} of ${matches.length.toLocaleString('en-US')}`}
          </Text>
          <Box flexDirection="row" gap={1}>
            {page > 0 && <Button key="page-newer" label="Newer" variant="secondary" onPress={() => on.onPage(-1)} />}
            {page < pages - 1 && (
              <Button key="page-older" label="Older" variant="secondary" onPress={() => on.onPage(1)} />
            )}
          </Box>
        </Box>
      )}
    </Box>
  )
}

// ---- drawing: one chat's replay -------------------------------------------

const BUSY_WINDOW_MS = 3500

/** The chats tied to the one being replayed. */
type Ties = {
  self?: SessionRow
  parent?: SessionRow
  /** The chats above it, the top one first, when it sits more than one deep. */
  chain: SessionRow[]
  /** The chat whose work it picks up, and the chats that picked its work up. */
  cont?: SessionRow
  next: SessionRow[]
  kids: SessionRow[]
  peers: { row: SessionRow; count: number }[]
  family: { chats: number; agents: number }
}

function tiesOf(rows: SessionRow[], id: string): Ties {
  const kin = kinOf(rows)
  const row = kin.rowOf.get(id)
  const pick = (ids: readonly string[]) => ids.map(other => kin.rowOf.get(other)).filter((r): r is SessionRow => !!r)
  const chain: SessionRow[] = []
  for (let up = row, guard = 0; up && guard < 16; guard++) {
    const above: string | undefined = up.parent ?? up.fork
    up = above ? kin.rowOf.get(above) : undefined
    if (!up || up.id === id || chain.includes(up)) break
    chain.unshift(up)
  }
  return {
    self: row,
    parent: row?.parent ? kin.rowOf.get(row.parent) : undefined,
    chain: chain.length > 1 ? chain : [],
    cont: row?.cont ? kin.rowOf.get(row.cont) : undefined,
    next: pick(kin.next.get(id) ?? []),
    kids: pick(kin.kids.get(id) ?? []),
    peers: [...(kin.peers.get(id) ?? new Map<string, number>()).entries()]
      .sort((x, y) => y[1] - x[1])
      .map(([other, count]) => ({ row: kin.rowOf.get(other), count }))
      .filter((x): x is { row: SessionRow; count: number } => !!x.row),
    family: familySize(rows, id),
  }
}

type ReplayActions = {
  onBack: () => void
  onToggle: () => void
  onRestart: () => void
  onSpeed: () => void
  onStep: (fraction: number) => void
  onAgent: (direction: 1 | -1) => void
  onFamily: () => void
  onOpen: (id: string) => void
}

function replayView(
  kit: Kit,
  p: Prepared,
  pb: Playback,
  t: number,
  px: number,
  backTo: string,
  ties: Ties | undefined,
  on: ReplayActions,
): RenderElement {
  const { Box, Text, Button } = kit
  const { replay } = p
  const all = replay.agents
  const total = all.length - 1
  const atEnd = t >= p.duration
  const playing = pb.isPlaying && !atEnd
  const stageH = replayStageHeight(p, px)

  const tally = new Map<string, number>()
  for (let i = 1; i < all.length; i++) {
    const key = colorKeyOf(all[i]!)
    tally.set(key, (tally.get(key) ?? 0) + 1)
  }
  const kinds = [...tally.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
  const spots = replayPlaces(p)

  // The lists under the picture are for a moment that holds still.
  const started: number[] = []
  const running: number[] = []
  const busy = new Map<number, string>()
  const calls: { who: string; what: string }[] = []
  let upTo = 0
  if (!playing) {
    for (let i = 1; i < all.length; i++) {
      if (p.spans[i]!.start > t) continue
      started.push(i)
      if (p.spans[i]!.end > t) running.push(i)
    }
    upTo = eventsUpTo(p, t)
    for (let i = upTo - 1; i >= 0 && i > upTo - 600; i--) {
      if (p.eventAt[i]! < t - BUSY_WINDOW_MS) break
      const e = replay.events[i]!
      if (!busy.has(e[1]) && !isNoiseTool(e[2])) busy.set(e[1], e[3] ? `${fmtTool(e[2])} · ${e[3]}` : fmtTool(e[2]))
    }
    for (let i = upTo - 1; i >= 0 && calls.length < 6; i--) {
      const e = replay.events[i]!
      if (isNoiseTool(e[2])) continue
      calls.push({
        who: e[1] === 0 ? 'Main' : all[e[1]]?.desc || 'Agent',
        what: e[3] ? `${fmtTool(e[2])} · ${e[3]}` : fmtTool(e[2]),
      })
    }
  }
  const linked = ties
    ? [
        ...(ties.cont ? [ties.cont] : []),
        ...(ties.parent ? [ties.parent] : []),
        ...ties.next,
        ...ties.kids,
        ...ties.peers.map(x => x.row),
      ]
    : []
  const seen = new Set<string>()
  const others = linked.filter(r => (seen.has(r.id) ? false : (seen.add(r.id), true)))
  const chatsHere = (replay.chats?.length ?? 1) - 1

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="row" gap={1} alignItems="center">
        <Button key="replay-back" label={`‹ ${backTo}`} variant="secondary" onPress={on.onBack} />
        <Text weight="semibold" wrap="truncate-end">
          {replay.title}
        </Text>
      </Box>
      <Text dimColor size="footnote" wrap="truncate-end">
        {[
          replay.project,
          fmtMoment(replay.start),
          `over ${fmtDuration(replay.end - replay.start)}`,
          chatsHere > 0 ? `with the ${plural(chatsHere, 'chat')} it started` : '',
          total - chatsHere > 0 ? plural(total - chatsHere, 'agent') : 'no agents',
          plural(replay.totalEvents, 'tool call'),
        ]
          .filter(Boolean)
          .join(' · ')}
      </Text>
      {ties && (ties.chain.length > 0 || ties.cont || ties.self?.section || ties.self?.state === 'blocked') && (
        <Text dimColor size="footnote" wrap="truncate-end">
          {[
            ties.self?.section ? `In ${ties.self.section}` : '',
            ties.self ? accountName(accountOf(ties.self)) : '',
            ties.chain.length > 0 ? `Nested under ${ties.chain.map(c => clip(c.title, 28)).join(' › ')}` : '',
            ties.cont
              ? `Picks up ${clip(ties.cont.title, 40)}${accountOf(ties.cont) !== accountOf(ties.self ?? ties.cont) ? ` from ${accountName(accountOf(ties.cont))}` : ''}`
              : '',
            ties.self?.state === 'blocked' ? (ties.self.needs ? `Blocked: ${ties.self.needs}` : 'Blocked') : '',
          ]
            .filter(Boolean)
            .join(' · ')}
        </Text>
      )}
      {picture(
        kit,
        replayStageSvg({ width: px, height: stageH, p, t, isPlaying: playing, rate: replayRate(pb) * 1000 }),
        `${playing ? 'Playing' : 'Paused'} at ${fmtClock(realAt(p, t))} of ${replay.title}: ${plural(total, 'agent')} around the main conversation, with a timeline underneath`,
      )}
      {replay.io &&
        replay.io.length > 0 &&
        flowView(kit, flowFromRows(replay.io as FlowRow[], realAt(p, t)), px, playing, toolOf(replay))}
      <Box flexDirection="row" gap={1} alignItems="center" flexWrap="wrap">
        <Button
          key="replay-toggle"
          label={playing ? 'Pause' : atEnd ? 'Play again' : 'Play'}
          variant="primary"
          hotkey="p"
          onPress={on.onToggle}
        />
        <Button key="replay-restart" label="Start again" variant="secondary" onPress={on.onRestart}>
          ↺
        </Button>
        <Button key="replay-speed" label={`${pb.speed}×`} variant="secondary" onPress={on.onSpeed} />
        <Button key="replay-back-10" label="−10%" variant="secondary" hotkey="j" onPress={() => on.onStep(-0.1)} />
        <Button key="replay-fwd-10" label="+10%" variant="secondary" hotkey="l" onPress={() => on.onStep(0.1)} />
        {total > 0 && (
          <Button key="replay-prev-agent" label="‹ Agent" variant="secondary" onPress={() => on.onAgent(-1)} />
        )}
        {total > 0 && (
          <Button key="replay-next-agent" label="Agent ›" variant="secondary" onPress={() => on.onAgent(1)} />
        )}
      </Box>
      {kinds.length > 0 && (
        <Box flexDirection="row" gap={2} flexWrap="wrap">
          <Text dimColor size="footnote">
            <Text color={MAIN_COLOR}>{'● '}</Text>
            main
          </Text>
          {kinds.map(([kind, n]) => (
            <Text dimColor size="footnote">
              <Text color={colorOfAgentKey(kind)}>{kind === 'chat' ? '■ ' : '● '}</Text>
              {`${kind}${n > 1 ? ` ×${n}` : ''}`}
            </Text>
          ))}
        </Box>
      )}
      {spots.length > 0 && (
        <Box flexDirection="column">
          <Text dimColor size="footnote" wrap="truncate-end">
            {`Tool calls by place: ${spots
              .slice(0, 3)
              .map(s => `${s.name} ${s.calls}`)
              .join(' · ')}${spots.length > 3 ? ` · ${plural(spots.length - 3, 'more place')}` : ''}`}
          </Text>
          <Box flexDirection="row" gap={2} flexWrap="wrap">
            {ACTION_KINDS.map(kind => (
              <Text dimColor size="footnote">
                <Text color={kind.color}>{'━ '}</Text>
                {kind.name}
              </Text>
            ))}
          </Box>
        </Box>
      )}
      {ties && others.length > 0 && (
        <Box flexDirection="column">
          {heading(
            kit,
            'Linked chats',
            ties.kids.length > 0 ? (
              <Button
                key="replay-family"
                label={pb.isFamily ? 'Play this chat alone' : `Play with the ${plural(ties.family.chats, 'chat')} it started`}
                variant="secondary"
                onPress={on.onFamily}
              />
            ) : undefined,
          )}
          {others.slice(0, 5).map(r => {
            const how = [
              ties.cont?.id === r.id ? 'this chat picks up its work' : '',
              ties.next.some(k => k.id === r.id) ? 'picked up this work' : '',
              ties.parent?.id === r.id ? 'started this chat' : '',
              ties.kids.some(k => k.id === r.id) ? 'started from here' : '',
              ties.self && accountOf(r) !== accountOf(ties.self) ? accountName(accountOf(r)) : '',
              ties.peers.some(x => x.row.id === r.id)
                ? plural(ties.peers.find(x => x.row.id === r.id)!.count, 'message')
                : '',
            ]
              .filter(Boolean)
              .join(' · ')
            return (
              <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={1}>
                <Box flexDirection="column" flexShrink={1}>
                  <Text wrap="truncate-end">{r.title}</Text>
                  <Text dimColor size="footnote" wrap="truncate-end">
                    {[how, r.section ?? '', r.agents > 0 ? plural(r.agents, 'agent') : ''].filter(Boolean).join(' · ')}
                  </Text>
                </Box>
                <Button key={`open-${r.id}`} label={`Open ${r.title}`} variant="secondary" onPress={() => on.onOpen(r.id)}>
                  Open
                </Button>
              </Box>
            )
          })}
          {others.length > 5 && <Text dimColor size="footnote">{`and ${others.length - 5} more`}</Text>}
        </Box>
      )}
      {playing ? (
        <Text dimColor size="footnote">
          Idle time is skipped. Pause to see what was running at that moment.
        </Text>
      ) : (
        <Text dimColor size="footnote" tabular>
          {`${fmtMoment(replay.start + realAt(p, t), true)} · ${started.length} of ${total} agents started · ${upTo.toLocaleString('en-US')} of ${replay.events.length.toLocaleString('en-US')} tool calls`}
        </Text>
      )}
      {running.length > 0 && (
        <Box flexDirection="column">
          {heading(kit, 'Running at this moment')}
          {running.slice(-8).map(i => {
            const a = all[i]!
            const doing = busy.get(i)
            return (
              <Box flexDirection="row" gap={1}>
                <Text color={textOfStatus('running')}>●</Text>
                <Box width={24} flexShrink={0}>
                  <Text wrap="truncate-end">{a.desc || a.type}</Text>
                </Box>
                <Text dimColor wrap="truncate-end">
                  {doing ? `▸ ${doing}` : [a.type, fmtModelEffort(a.model, (a as { effort?: string | number }).effort)].filter(Boolean).join(' · ')}
                </Text>
              </Box>
            )
          })}
          {running.length > 8 && <Text dimColor>{`and ${running.length - 8} more`}</Text>}
        </Box>
      )}
      {calls.length > 0 && (
        <Box flexDirection="column">
          {heading(kit, 'Latest tool calls')}
          {calls.map(c => (
            <Box flexDirection="row" gap={1}>
              <Box width={22} flexShrink={0}>
                <Text dimColor={c.who === 'Main'} wrap="truncate-end">
                  {c.who}
                </Text>
              </Box>
              <Text wrap="truncate-end">{c.what}</Text>
            </Box>
          ))}
        </Box>
      )}
    </Box>
  )
}

// ---- drawing: all of history ----------------------------------------------

type HistoryLook = NonNullable<View['historyLook']>

type HistoryActions = {
  onGroup: () => void
  onLook: (look: HistoryLook) => void
  onToggle: () => void
  onRestart: () => void
  onSpeed: () => void
  onStep: (days: number) => void
  onOpen: (id: string) => void
}

function historyView(
  kit: Kit,
  m: HistoryModel,
  hp: HistoryPlayback,
  pos: number,
  px: number,
  filters: RenderElement[],
  shown: { kin: Kin; hasHosts: boolean; hasAccounts: boolean; canGroup: boolean },
  look: HistoryLook,
  on: HistoryActions,
): RenderElement {
  const { Box, Text, Button } = kit
  const { kin } = shown
  const isSections = m.by === 'section'
  const disc = isSections ? 'disc' : 'folder'
  const sectionDiscs = m.folders.filter(f => f.isSection).length
  const discs = isSections
    ? [plural(sectionDiscs, 'section'), m.folders.length > sectionDiscs ? plural(m.folders.length - sectionDiscs, 'folder') : '']
        .filter(Boolean)
        .join(' and ')
    : plural(m.folders.length, 'folder')
  const count = m.days.length
  const atEnd = pos >= count
  const playing = hp.isPlaying && !atEnd
  // The day the playhead is in; at the very end, the last day.
  const day = Math.max(0, Math.min(count - 1, Math.ceil(pos) - 1))
  const today = m.days[day]!
  const totals = m.totals[day]!
  const calendarDay = m.firstDay + day
  const stageH = Math.round(Math.max(280, Math.min(470, px * 0.8)))
  const top = today.sessions.slice(0, 6)
  const whole = m.totals[count - 1]!
  // Narrowed to a tool, machine, account or section: ties whose other end is filtered out.
  const inView = new Set(m.rows.map(r => r.id))
  let outside = 0
  if (inView.size < kin.rowOf.size) {
    for (const r of m.rows) {
      for (const other of [r.parent, r.fork, r.cont]) if (other && !inView.has(other) && kin.rowOf.has(other)) outside++
      for (const kid of [...(kin.kids.get(r.id) ?? []), ...(kin.next.get(r.id) ?? [])]) if (!inView.has(kid)) outside++
    }
  }
  // Work picked up from another chat, and how much of it crossed to another account or tool.
  const picked = m.links.filter(l => l.kind === 'continued')
  const across = picked.filter(l => m.rows[l.a]!.contAccount).length
  const work = picked.length === 0 ? '' : ` · ${plural(picked.length, 'chat')} picking up work${across > 0 ? `, ${across} across accounts or tools` : ''}`
  const isActivity = look === 'activity'
  // Both pictures are drawn from the stored playhead, not the clock: a playing
  // picture animates itself, and a source that changed on every redraw made
  // the pane flash and the animation restart.
  const anchor = Math.min(hp.day, count)
  const stage = isActivity
    ? undefined
    : historyStage({
        width: px,
        height: stageH,
        m,
        day: anchor,
        isPlaying: playing,
        rate: historyRate(hp),
        dayLabel: i => `${fmtWeekday(m.firstDay + i)}, ${fmtDay(m.firstDay + i, false)}`,
      })
  const activity = isActivity
    ? activityStage({ width: px, m, day: anchor, isPlaying: playing, rate: historyRate(hp) })
    : undefined
  // The discs with the most chats up to the playhead, as a ranked list: the
  // map names only its biggest discs.
  const busiest = m.folders
    .map(f => ({ name: f.name, color: f.color, chats: f.rows.filter(row => m.at[row]! <= pos).length }))
    .filter(f => f.chats > 0)
    .sort((a, b) => b.chats - a.chats)
    .slice(0, 6)
  const fitNote = !stage
    ? ''
    : [
        stage.cored > 0 ? ` Shaded cores hold the oldest ${plural(stage.cored, 'chat')}.` : '',
        stage.ties.drawn < stage.ties.wanted ? ` ${stage.ties.drawn} of ${plural(stage.ties.wanted, 'link')} drawn.` : '',
        outside > 0
          ? ` ${outside === 1 ? '1 link reaches a chat outside this view and is' : `${outside} links reach chats outside this view and are`} not drawn.`
          : '',
  ].join('')

  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <Text weight="semibold">{`${fmtDay(m.firstDay, false)} – ${fmtDay(m.firstDay + count - 1)}`}</Text>
        <Text dimColor size="footnote" tabular wrap="truncate-end">
          {`${plural(whole.chats, 'chat')} in ${discs} · ${plural(whole.agents, 'agent')} · ${plural(m.links.length, 'link')} between chats${work}`}
        </Text>
      </Box>
      {(filters.length > 0 || shown.canGroup) && (
        <Box flexDirection="row" gap={1} flexWrap="wrap">
          {filters}
          {shown.canGroup && (
            <Button
              key="history-group"
              label={isSections ? 'Discs: sidebar sections' : 'Discs: folders'}
              variant="secondary"
              onPress={on.onGroup}
            />
          )}
        </Box>
      )}
      <Box flexDirection="row" gap={1} alignItems="center">
        <Button
          key="history-look-map"
          label="Map"
          variant={isActivity ? 'secondary' : 'primary'}
          onPress={() => on.onLook('map')}
        />
        <Button
          key="history-look-activity"
          label="Activity"
          variant={isActivity ? 'primary' : 'secondary'}
          onPress={() => on.onLook('activity')}
        />
      </Box>
      {activity
        ? picture(
            kit,
            activity.svg,
            `${playing ? 'Playing from' : 'Paused at'} ${fmtDay(calendarDay)}: chats per week for ${activity.named.join(', ') || 'each folder'} and every other folder, with chats per day as a calendar underneath`,
          )
        : picture(
            kit,
            stage!.svg,
            `${playing ? 'Playing from' : 'Paused at'} ${fmtDay(calendarDay)}: ${plural(totals.chats, 'chat')} so far, each a dot in its ${isSections ? 'sidebar section or folder' : 'folder'}'s disc, with activity per day underneath`,
          )}
      <Box flexDirection="row" gap={1} alignItems="center" flexWrap="wrap">
        <Button
          key="history-toggle"
          label={playing ? 'Pause' : atEnd ? 'Play again' : 'Play'}
          variant="primary"
          hotkey="p"
          onPress={on.onToggle}
        />
        <Button key="history-restart" label="Start again" variant="secondary" onPress={on.onRestart}>
          ↺
        </Button>
        <Button key="history-speed" label={`${hp.speed}×`} variant="secondary" onPress={on.onSpeed} />
        <Button key="history-back-7" label="−1w" variant="secondary" onPress={() => on.onStep(-7)} />
        <Button key="history-back-1" label="−1d" variant="secondary" hotkey="j" onPress={() => on.onStep(-1)} />
        <Button key="history-fwd-1" label="+1d" variant="secondary" hotkey="l" onPress={() => on.onStep(1)} />
        <Button key="history-fwd-7" label="+1w" variant="secondary" onPress={() => on.onStep(7)} />
      </Box>
      {isActivity ? (
        <Text dimColor size="footnote">
          {`Bands: chats a week in the ${TOP_FOLDERS} busiest folders, every other folder in grey. Squares: chats a day, stronger is busier; the outlined one is the day below.`}
        </Text>
      ) : (
      <Text dimColor size="footnote">
        {`Disc: ${isSections ? 'a sidebar section, bold rim; faded discs are folders of chats in none' : 'a folder'} · dot: a chat, bigger with more agents${
          [
            m.rows.some(r => r.tool === 'codex') ? ' · square: Codex' : '',
            m.rows.some(r => r.tool === 'antigravity') ? ' · diamond: Antigravity' : '',
            m.rows.some(r => r.tool === 'cursor') ? ' · triangle: Cursor' : '',
          ].join('')
        }. Lines: orange started, violet forked, green dashes picked up work, grey messaged; a thicker line between two ${disc}s stands for several.${fitNote}`}
      </Text>
      )}
      {busiest.length > 1 && (
        <Box flexDirection="column">
          {heading(kit, isSections ? 'Busiest discs so far' : 'Busiest folders so far')}
          {busiest.map(b => (
            <Box flexDirection="row" gap={1}>
              <Box width={20} flexShrink={0}>
                <Text wrap="truncate-end">{b.name}</Text>
              </Box>
              <Box flexDirection="row" flexShrink={0}>
                <Text color={b.color}>{'━'.repeat(Math.max(1, Math.round((b.chats / busiest[0]!.chats) * 16)))}</Text>
                <Text dimColor>{'━'.repeat(16 - Math.max(1, Math.round((b.chats / busiest[0]!.chats) * 16)))}</Text>
              </Box>
              <Text dimColor tabular>
                {b.chats.toLocaleString('en-US')}
              </Text>
            </Box>
          ))}
        </Box>
      )}
      {playing ? (
        <Text dimColor size="footnote">
          Pause to see that day's chats.
        </Text>
      ) : (
        <Box flexDirection="column" gap={1}>
          {heading(kit, `Chats on ${fmtWeekday(calendarDay)}, ${fmtDay(calendarDay, false)}`)}
          <Text dimColor size="footnote" tabular>
            {`${plural(totals.chats, 'chat')} · ${plural(totals.agents, 'agent')} · ${plural(totals.tools, 'tool call')} up to this day`}
          </Text>
          {top.length === 0 && <Text dimColor>Nothing ran this day.</Text>}
          {top.map(s => {
            const r = m.rows[s.row]!
            return sessionRow(kit, r, () => on.onOpen(r.id), kin, { hasHosts: shown.hasHosts, hasAccounts: shown.hasAccounts })
          })}
          {today.sessions.length > top.length && (
            <Text dimColor size="footnote">{`and ${today.sessions.length - top.length} more that day`}</Text>
          )}
        </Box>
      )}
    </Box>
  )
}

// ---- the module -----------------------------------------------------------

export const register: Register = (on, options) => {
  // When the pane opens by itself: as a chat starts, with its first agent,
  // or never (then /swarm and the right-click menu open it).
  const openWhen = options?.open === 'agents' || options?.open === 'command' ? options.open : 'always'
  // Where ControlCenter's cockpit answers on this machine; `off` switches the
  // bridge off: no file written, no link drawn.
  const controlCenter = controlCenterBase(options?.controlCenter)

  on('session.start', async ($, e, next) => {
    sessionCwd = typeof e.cwd === 'string' ? e.cwd : ''
    await $.command.register({
      name: 'swarm',
      description: 'Swarm visualizer: live agents, any past chat\'s replay, or your whole history',
      argumentHint: '[chats | history | replay]',
    })
    // A reload lands here too: pick the playheads back up where they stood.
    const pb = await read($, playback)
    const hp = await read($, history)
    isReplayPlaying = pb.isPlaying
    isHistoryPlaying = hp.isPlaying
    // An index run that a reload cut off reports to nobody: let it be asked for again.
    if (!isIndexing) {
      await update($, indexStatus, s =>
        s.state === 'running' || (s.state === 'queued' && !queued) ? { ...s, state: s.generatedAt === undefined ? ('unknown' as const) : ('ready' as const) } : s,
      )
    }
    await refresh($, await $.clock.now())
    $.clock.every(TICK_MS, () => {
      void tick($)
    })
    if (openWhen === 'always') void autoOpen($)
    return next(e)
  })

  // `/clear` starts another chat in the same process: the agents listed now are
  // the old one's.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') {
      try {
        // Those on the pane too: the engine may have dropped some already.
        const all = [...(await $.agent.list()), ...(await read($, agents)), ...(await read($, workflowAgents))]
        for (const a of all) if (!others.has(a.id)) others.set(a.id, e.sessionId)
      } catch {
        // They show a while longer.
      }
    }
    return next(e)
  })

  // A surface has started drawing this session: it is the one in front of the
  // person, which ControlCenter's swarm view follows (hooks/bridge.ts).
  on('session.attach', async ($, e, next) => {
    if (controlCenter !== undefined) void reportSelection($)
    // An open made before any surface was attached may have been refused.
    if (openWhen === 'always') void autoOpen($)
    return next(e)
  })

  // The desktop app's right-click menu, anywhere in the transcript.
  on('ui.render', { component: 'ContextMenu' }, ($, e) => {
    const { Button, Text } = $.ui.resolve(e)
    return (
      <Button key="swarm-open" onPress={() => void openPane($)}>
        Open Swarm pane <Text dimColor>Agents, replays and history</Text>
      </Button>
    )
  })

  on('command.run', { command: 'swarm' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'replay') await replayThisChat($)
    await setMode($, arg === 'chats' || arg === 'replay' ? 'chats' : arg === 'history' ? 'history' : 'live')
    await openPane($)
    return {
      text:
        arg === 'replay'
          ? 'Swarm: indexing this chat, then replaying it.'
          : `Swarm pane opened${arg === 'chats' || arg === 'history' ? ` on ${arg}` : ''}.`,
    }
  })

  // The first agent of a session opens the pane; after that it is the
  // person's to close and reopen. Bookkeeping here never fails a spawn.
  on('agent.spawn', async ($, e, next) => {
    const ran = await next(e)
    if (openWhen !== 'command') void autoOpen($)
    // A workflow's agent is in no list: keep it here until its turn ends.
    const id = ran.agentId
    const wf = e.workflow
    if (wf && id) {
      try {
        const now = await $.clock.now()
        const said = tidy(e.description ?? '') || `Workflow agent ${wf.agentIndex}`
        await update($, workflowAgents, all => [
          // ponytail: one left running by a session that ended mid-run stays
          // running here; give it a staleness bound if that shows up.
          ...all.filter(a => a.id !== id).slice(-199),
          {
            id,
            parentId: e.parentAgentId,
            type: 'workflow',
            description: said,
            label: said.split('\n')[0] ?? said,
            run: wf.runId,
            stage: stageOf(said),
            runName: runNames.get(wf.runId),
            status: 'running',
            model: ran.model,
            tokenCount: 0,
            tokenSamples: [],
            startTime: now,
          },
        ])
        await refresh($, now)
      } catch {
        // Unlisted.
      }
    }
    return ran
  })

  // How each agent's turn ended. A workflow agent runs one: its end is the agent's end.
  on('turn.complete', async ($, e, next) => {
    const id = e.agentId
    if (id !== undefined) {
      try {
        const now = await $.clock.now()
        const status = endedAs(e)
        noteOutcome(id, status, now)
        if ((await read($, workflowAgents)).some(a => a.id === id && a.status === 'running')) {
          await update($, workflowAgents, all =>
            all.map(a => (a.id === id ? { ...a, status, endedAt: now } : a)),
          )
          await refresh($, now)
        }
      } catch {
        // Left running.
      }
    }
    return next(e)
  })

  // Counts each agent's tool calls. Nothing here may fail the call itself.
  on('tool.call', async ($, e, next) => {
    // What goes out, and the documents read: see ioOfTool. Never fails the call.
    await noteToolFlow($, e.tool, e as unknown as Record<string, unknown>)
    const who = e.agentId ?? MAIN
    const tool: string = e.tool
    const counts = tool !== 'SubagentHandback'
    const shows = !isNoiseTool(tool)
    let spot: ReturnType<typeof spotOf>
    if (counts) {
      try {
        await update($, activity, all => ({ ...all, [who]: callBegan(all[who], tool, shows) }))
        // The call as an action of its own: where it goes, and its streak.
        spot = shows
          ? spotOf(tool, whereOf(tool, e as Record<string, unknown>, sessionCwd), rootName(sessionCwd))
          : undefined
        const hit = spot
        if (hit) {
          await update($, placesAtom, all => {
            const one = all[hit.name]
            return {
              ...all,
              [hit.name]: {
                mark: hit.mark,
                calls: (one?.calls ?? 0) + 1,
                kinds: ACTION_KINDS.map((_, i) => (one?.kinds[i] ?? 0) + (i === hit.kind ? 1 : 0)),
              },
            }
          })
        }
      } catch {
        // Uncounted.
      }
    }
    try {
      const ran = await next(e)
      if (tool === 'Workflow') await noteRun($, ran)
      return ran
    } finally {
      if (counts) {
        try {
          const now = await $.clock.now()
          await update($, activity, all => ({ ...all, [who]: callEnded(all[who], tool, shows, now) }))
          if (shows) {
            const call: FeedItem = spot ? { at: now, agent: who, tool, place: spot.name, kind: spot.kind } : { at: now, agent: who, tool }
            await update($, feed, list => [...list, call].slice(-60))
          }
        } catch {
          // Unlogged.
        }
      }
    }
  })

  // What comes in: the person's messages (typed mid-turn, they wait in the
  // queue) and other chats' messages. Nothing here may stop a prompt.
  let turnId: string | undefined
  on('prompt.submit', async ($, e, next) => {
    try {
      const item = ioOfPrompt(e.text, e.origin?.kind ?? '', e.turnId !== undefined)
      if (item) await noteFlow($, { ...item, at: await $.clock.now() })
      // Typed by the person, here: this is the session they are in.
      if (controlCenter !== undefined && e.origin?.kind === 'composer') void reportSelection($)
    } catch {
      // Unrecorded.
    }
    return next(e)
  })

  // A new turn has taken what waited in the queue.
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined && e.turnId !== turnId) {
      turnId = e.turnId
      try {
        await update($, ioAtom, list =>
          list.some(x => x.isWaiting && x.kind === 'queued')
            ? list.map(x => (x.isWaiting && x.kind === 'queued' ? { ...x, isWaiting: false } : x))
            : list,
        )
      } catch {
        // Left waiting.
      }
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const kit: Kit = {
      Box: els.Box,
      Text: els.Text,
      Button: els.Button,
      Input: els.Input,
      Svg: e.surface !== 'terminal' && 'Svg' in els ? els.Svg : undefined,
    }
    const { Box, Text } = kit
    const v = await read($, view)
    const px = Math.max(260, Math.min(640, Math.round((e.props.bodyColumns ?? 52) * 7.6)))
    const fit: Fit = { rows: e.props.scroll?.bodyRows ?? 0, cols: e.props.bodyColumns ?? 52 }
    const isWidget = e.props.placement === 'widget'
    // A press here is the person at this session, for ControlCenter to follow.
    const atHand = () => {
      if (controlCenter !== undefined) void reportSelection($)
    }
    const go = (mode: ViewMode) => {
      atHand()
      void setMode($, mode)
    }
    if (controlCenter !== undefined) void notePaneDrawn($, e.props.placement)
    let body: RenderElement

    // The live values are read only where they are drawn: a replay must not
    // be redrawn, and its picture restarted, each time an agent's count moves.
    if (isWidget || v.mode === 'live') {
      const hidden = new Set(await read($, cleared))
      const list = (await read($, agents)).filter(a => !hidden.has(a.id))
      const act = await read($, activity)
      const stored = await read($, nowAtom)
      const now = stored > 0 ? stored : await $.clock.now()
      // Minimized: the graph alone, read at a glance.
      if (isWidget) {
        const tally = tallyOf(list)
        const words = tallyWords(tally, ['running', 'done'])
        return (
          <Box flexDirection="column">
            {picture(
              kit,
              swarmSvg(liveNodes(list), {
                width: 200,
                height: 140,
                isCompact: true,
                isMainActive: tally.running > 0,
              }),
              `${plural(list.length, 'agent')}: ${words}`,
            )}
            <Text dimColor size="footnote">{words}</Text>
          </Box>
        )
      }
      const live: LiveData = {
        list,
        act,
        recent: await read($, feed),
        places: await read($, placesAtom),
        now,
        px,
        fit,
        io: await read($, ioAtom),
      }
      body = kit.Svg
        ? liveView(kit, live, () => {
            void update($, cleared, ids => [
              ...new Set([...ids, ...list.filter(a => !isLive(a.status) && a.status !== 'idle').map(a => a.id)]),
            ])
          })
        : liveText(kit, live)
    } else if (v.mode === 'replay') {
      const pb = await read($, playback)
      const prepared = pb.sessionId ? await loadReplay($, pb.sessionId, pb.isFamily) : undefined
      if (!prepared || !pb.sessionId) {
        body = <Text dimColor>That replay is no longer on disk. Go back to Chats and refresh the index.</Text>
      } else if (!kit.Svg) {
        body = <Text dimColor>A replay needs a surface that draws pictures. Open it in the desktop app.</Text>
      } else {
        const id = pb.sessionId
        const loaded = await loadIndex($)
        const starts = prepared.spans.slice(1).map(s => s.start).sort((a, b) => a - b)
        const t = replayPos(pb, await $.clock.now())
        body = replayView(
          kit,
          prepared,
          pb,
          t,
          px,
          v.from === 'history' ? 'History' : 'Chats',
          loaded ? tiesOf(loaded.rows, id) : undefined,
          {
            onBack: () => go(v.from === 'history' ? 'history' : 'chats'),
            onToggle: () => {
              void toggleReplay($)
            },
            onRestart: () => {
              void seekReplay($, () => 0)
            },
            onSpeed: () => {
              void speedReplay($)
            },
            onStep: fraction => {
              void seekReplay($, p => p.t + p.duration * fraction)
            },
            onAgent: direction => {
              void seekReplay($, p => {
                if (direction === 1) return starts.find(s => s > p.t + 1) ?? p.duration
                return [...starts].reverse().find(s => s < p.t - 400) ?? 0
              })
            },
            onFamily: () => {
              atHand()
              void openReplay($, id, v.from, !pb.isFamily)
            },
            onOpen: other => {
              atHand()
              void openReplay($, other, v.from)
            },
          },
        )
      }
    } else {
      const loaded = await loadIndex($)
      const status = await read($, indexStatus)
      const now = await $.clock.now()
      const onOpenFrom = (from: View['from']) => (id: string) => {
        atHand()
        void openReplay($, id, from)
      }
      const onRefresh = () => {
        queued = queued ?? {}
        void update($, indexStatus, s => ({ ...s, state: 'queued' as const }))
      }
      const sources = loaded ? sourcesOf(loaded.rows) : undefined
      const rows = loaded ? scopeRows(loaded.rows, scopeOf(v)) : undefined
      const kin = loaded ? kinOf(loaded.rows) : undefined
      const onScope = {
        onTool: () => {
          void setScope($, nextTool)
        },
        onHost: () => {
          void setScope($, nextHost)
        },
        onAccount: () => {
          void setScope($, nextAccount)
        },
        onSection: () => {
          void setScope($, nextSection)
        },
      }
      if (v.mode === 'chats') {
        body = chatsView(kit, rows, sources, loaded?.hosts ?? [], loaded?.kept, loaded?.missed, v, status, now, {
          ...onScope,
          onQuery: text => {
            void update($, view, x => ({ ...x, query: text, page: 0 }))
          },
          onSwarmsOnly: () => {
            void update($, view, x => ({ ...x, isSwarmsOnly: !x.isSwarmsOnly, page: 0 }))
          },
          onSort: () => {
            void update($, view, x => ({ ...x, sort: x.sort === 'agents' ? ('recent' as const) : ('agents' as const), page: 0 }))
          },
          onPage: delta => {
            void update($, view, x => ({ ...x, page: Math.max(0, x.page + delta) }))
          },
          onOpen: onOpenFrom('chats'),
          onThisChat: () => {
            atHand()
            void replayThisChat($)
          },
          onRefresh,
        }, kin, fit)
      } else {
        const model = loaded ? historyFor(loaded.rows, v) : undefined
        const hp = await read($, history)
        const filters = scopeButtons(kit, sources, v, onScope)
        if (!model) {
          body = (
            <Box flexDirection="column" gap={1}>
              {indexLine(kit, status, now, onRefresh)}
              {filters.length > 0 && (
                <Box flexDirection="row" gap={1} flexWrap="wrap">
                  {filters}
                </Box>
              )}
              {loaded && loaded.rows.length > 0 && <Text dimColor>No chats on this machine from this tool.</Text>}
            </Box>
          )
        } else if (!kit.Svg) {
          body = <Text dimColor>The history view needs a surface that draws pictures. Open it in the desktop app.</Text>
        } else {
          const at = { ...hp, days: model.days.length }
          const shown = {
            kin: kin ?? kinOf(model.rows),
            hasHosts: (sources?.hosts.length ?? 0) > 1,
            hasAccounts: hasManyAccounts(sources) && !v.account,
            canGroup: (sources?.sections.length ?? 0) > 0 || model.by === 'section',
          }
          body = historyView(kit, model, at, historyPos(at, now), px, filters, shown, v.historyLook ?? 'map', {
            onGroup: () => {
              void update($, view, x => ({ ...x, group: x.group === 'section' ? ('folder' as const) : ('section' as const) }))
            },
            onLook: look => {
              void update($, view, x => ({ ...x, historyLook: look }))
            },
            onToggle: () => {
              void toggleHistory($)
            },
            onRestart: () => {
              void seekHistory($, () => 0)
            },
            onSpeed: () => {
              void speedHistory($)
            },
            onStep: days => {
              void seekHistory($, x => x.day + days)
            },
            onOpen: onOpenFrom('history'),
          })
        }
      }
    }

    // The same swarm, across every tool and at full fidelity, lives in
    // ControlCenter: one press away, opened on this session.
    let aside: RenderElement | undefined
    if (controlCenter !== undefined && 'Link' in els) {
      const { Link } = els
      const href = await sidebarUrlFor($, controlCenter)
      if (href !== undefined) {
        aside = (
          <Text dimColor size="footnote">
            <Link href={href} label="Open in ControlCenter" />
          </Text>
        )
      }
    }
    return (
      <Box flexDirection="column" gap={1}>
        {tabs(kit, v.mode, go, aside)}
        {body}
      </Box>
    )
  })
}

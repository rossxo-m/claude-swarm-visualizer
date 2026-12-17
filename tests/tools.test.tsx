import { expect, test } from 'claude-code/testing'

import { buildHistory, kinOf, scopeRows, sourcesOf, toolOf } from '../hooks/data'
import type { SessionRow } from '../hooks/data'
import { historyTies } from '../hooks/history-ties'
import { historyStage, historyStageSvg } from '../hooks/stage'

const DAY_MS = 86_400_000
const START = 1_795_000_000_000

const row = (id: string, tool: SessionRow['tool'], agents = 0): SessionRow => ({
  id,
  title: id,
  project: 'Example',
  start: START,
  end: START + 60_000,
  agents,
  tools: 3,
  out: 0,
  kinds: {},
  models: [],
  act: [[Math.floor(START / DAY_MS), 3, agents]],
  ...(tool ? { tool } : {}),
})

const ROWS = [row('c1', undefined, 2), row('x1', 'codex'), row('a1', 'antigravity', 1), row('u1', 'cursor')]

test('every tool is counted and can be picked on its own', async () => {
  expect(ROWS.map(toolOf)).toEqual(['claude', 'codex', 'antigravity', 'cursor'])
  const s = sourcesOf(ROWS)
  expect([s.claude, s.codex, s.antigravity, s.cursor]).toEqual([1, 1, 1, 1])
  expect(scopeRows(ROWS, { tool: 'antigravity', host: '' }).map(r => r.id)).toEqual(['a1'])
  expect(scopeRows(ROWS, { tool: 'cursor', host: '' }).map(r => r.id)).toEqual(['u1'])
})

test('on the history map Antigravity is a diamond and Cursor a triangle', async () => {
  const m = buildHistory(ROWS)
  expect(m === undefined).toBe(false)
  const svg = historyStageSvg({
    width: 640,
    height: 360,
    m: m!,
    day: m!.days.length,
    isPlaying: false,
    rate: 1,
    dayLabel: () => '',
  })
  // Settled chats: Claude and Codex as stroked dots, the other two as filled shapes.
  expect(svg.includes('class="g"')).toBe(true)
  expect(svg.includes('class="g z"')).toBe(true)
  // A diamond has four corners, a triangle three.
  // Each shape is written as a move, then its sides relative: two numbers a corner after the first.
  const corners = (cls: string) => {
    const sides = (svg.match(new RegExp(`class="${cls}" d="[^"]*?l([^z"]*)z`))?.[1] ?? '').match(/-?(\d+\.?\d*|\.\d+)/g) ?? []
    return sides.length / 2 + 1
  }
  expect(corners('g')).toBe(4)
  expect(corners('g z')).toBe(3)
})

const tied = (n: number, more: Partial<SessionRow>[] = []): SessionRow[] => [
  ...Array.from({ length: n }, (_, i) => ({ ...row(`s${i}`, undefined), ...(i > 0 ? { parent: 's0' } : {}) })),
  ...more.map((m, i) => ({ ...row(`m${i}`, undefined), ...m })),
]

test('message ties are drawn even when started ties pass the old cap of 700', async () => {
  // 900 chats started from one, and one pair that only messaged.
  const rows = tied(900, [{ msgs: [['m1', 4]] }, {}])
  const m = buildHistory(rows)!
  const kinds = (k: string) => m.links.filter(l => l.kind === k).length
  expect(kinds('started')).toBe(899)
  expect(kinds('messaged')).toBe(1)
})

test('a fork that also names its starter is drawn as a fork', async () => {
  const m = buildHistory(tied(1, [{ fork: 's0', parent: 's0' }]))!
  expect(m.links.map(l => l.kind)).toEqual(['forked'])
})

test('messages either way count once each, and a one-way message once', async () => {
  const rows = tied(1, [{ msgs: [['m1', 3]] }, { msgs: [['m0', 2]] }, { msgs: [['s0', 1]] }])
  const kin = kinOf(rows)
  expect(kin.peers.get('m0')?.get('m1')).toBe(5)
  expect(kin.peers.get('m1')?.get('m0')).toBe(5)
  expect(kin.peers.get('s0')?.get('m2')).toBe(1)
  // On the map, the busiest pairs are ranked by messages either way: one tie per pair.
  expect(buildHistory(rows)!.links.filter(l => l.kind === 'messaged').length).toBe(2)
})

const ENGINE_LIMIT = 131_072

/** Many chats over many folders and days, each started from the one before it in its folder. */
const crowd = (chats: number, folders: number): SessionRow[] =>
  Array.from({ length: chats }, (_, i) => ({
    ...row(`h${i}`, i % 7 === 0 ? 'codex' : i % 11 === 0 ? 'cursor' : undefined, i % 3),
    project: `repo-${i % folders}`,
    start: START + i * 3_600_000,
    end: START + i * 3_600_000 + 60_000,
    act: [[Math.floor((START + i * 3_600_000) / DAY_MS), 3, i % 3]],
    ...(i >= folders ? { parent: `h${i - folders}` } : {}),
    ...(i % 50 === 0 && i > 0 ? { fork: `h${i - 1}`, msgs: [[`h${i - 2}`, 2]] as [string, number][] } : {}),
  }))

test('a map too big for the pane still fits, cores its oldest chats and draws every kind of tie', async () => {
  const m = buildHistory(crowd(16000, 40))!
  const stage = historyStage({ width: 640, height: 560, m, day: m.days.length, isPlaying: false, rate: 3, dayLabel: () => '' })
  expect(stage.svg.length <= ENGINE_LIMIT).toBe(true)
  expect(stage.cored > 0).toBe(true)
  expect(stage.svg.includes('class="cr"')).toBe(true)
  for (const kind of [0, 1, 2]) expect(stage.svg.includes(`class="k k${kind}`)).toBe(true)
})

test('while it plays late in a big history the picture still fits', async () => {
  const m = buildHistory(crowd(7000, 40))!
  for (const back of [3, 20, 60]) {
    const svg = historyStageSvg({ width: 640, height: 560, m, day: m.days.length - back, isPlaying: true, rate: 3, dayLabel: () => '' })
    expect(svg.length <= ENGINE_LIMIT).toBe(true)
  }
})

test('a small map draws every chat as a dot and every tie', async () => {
  const m = buildHistory(crowd(300, 6))!
  const stage = historyStage({ width: 640, height: 560, m, day: m.days.length, isPlaying: false, rate: 3, dayLabel: () => '' })
  expect(stage.cored).toBe(0)
  expect(stage.ties.drawn).toBe(stage.ties.wanted)
})

test('short of room, forks come first and the other kinds take turns', async () => {
  const m = buildHistory(crowd(2000, 1))!
  const n = m.days.length
  const tight = historyTies({ m, day: n, until: n, rate: 3, room: 2000 })
  expect(tight.svg.length <= 2000).toBe(true)
  for (const kind of [0, 1, 2]) expect(tight.svg.includes(`class="k k${kind}`)).toBe(true)
  expect(tight.drawn < tight.wanted).toBe(true)
})

test('several ties between two folders are one thicker arc', async () => {
  const rows = [
    ...['a0', 'a1', 'a2'].map(id => ({ ...row(id, undefined), project: 'A' })),
    ...['b0', 'b1', 'b2'].map((id, i) => ({ ...row(id, undefined), project: 'B', parent: `a${i}` })),
  ]
  const m = buildHistory(rows)!
  const n = m.days.length
  const ties = historyTies({ m, day: n, until: n, rate: 3, room: 10_000 })
  expect(ties.drawn).toBe(3)
  expect((ties.svg.match(/<path /g) ?? []).length).toBe(1)
  expect(ties.svg.includes('stroke-width="0.2"')).toBe(true)
  expect((ties.svg.match(/q/g) ?? []).length).toBe(1)
})

import { expect, test } from 'claude-code/testing'

import { MAX_ROWS, prepare } from '../hooks/data'
import type { Lane, Prepared, Replay } from '../hooks/data'
import { futureAgents, replayStageHeight, replayStageSvg, replayUntil } from '../hooks/stage'

/**
 * A crowd: `n` agents of `long` ms each, one starting every `every` ms, so
 * about long / every run at once. Each makes three calls into one of five folders.
 */
function crowd(n: number, every: number, long: number, order: 'start' | 'shuffled' = 'start'): Replay {
  const at = Array.from({ length: n }, (_, i) => i)
  // A merged family lists one chat's agents after another's, out of start order.
  if (order === 'shuffled') at.sort((a, b) => (a % 2) - (b % 2) || a - b)
  const agents = at.map((k, i) => ({
    id: `a${i}`,
    parent: 0,
    type: ['researcher', 'implementer', 'reviewer'][k % 3]!,
    desc: `task ${k}`,
    model: 'claude-haiku-5-5',
    start: 1000 + k * every,
    end: 1000 + k * every + long,
    tools: 3,
    out: 100,
    ctx: 10_000,
  }))
  const end = 1000 + n * every + long
  const events: [number, number, string, string, string][] = []
  agents.forEach((a, i) => {
    for (let j = 0; j < 3; j++) events.push([a.start + 100 + j * 300, i + 1, 'Read', `f${j}.ts`, `src/p${i % 5}`])
  })
  events.sort((a, b) => a[0] - b[0])
  return {
    v: 7,
    id: 'big',
    title: 'Big crowd',
    project: 'p',
    cwd: '/',
    start: 1_795_000_000_000,
    end: 1_795_000_000_000 + end,
    agents: [
      { id: 'main', parent: -1, type: 'main', desc: 'Main', model: 'claude-opus-5-5', start: 0, end, tools: 1, out: 1, ctx: 1 },
      ...agents,
    ],
    events,
    prompts: [0],
    totalEvents: events.length,
  } as unknown as Replay
}

/** Lanes in one row whose spans overlap. */
function overlaps(p: Prepared): number {
  let n = 0
  for (const row of p.rows.slice(1)) {
    const sorted = [...row].sort((a: Lane, b: Lane) => a.start - b.start)
    let end = Number.NEGATIVE_INFINITY
    for (const lane of sorted) {
      if (lane.start < end) n++
      end = Math.max(end, lane.end)
    }
  }
  return n
}

test('a busy chat gets a row for each agent running at once, up to the cap', async () => {
  // 40 at once: past the 21 rows a timeline used to stop at, every bar on its own.
  const p = prepare(crowd(400, 1500, 60_000))
  expect(p.rows.length - 1).toBe(40)
  expect(overlaps(p)).toBe(0)
  // 75 at once: the cap holds, and lanes past it share rows.
  const busy = prepare(crowd(600, 800, 60_000))
  expect(busy.rows.length - 1).toBe(MAX_ROWS)
  expect(busy.rows.slice(1).reduce((n, row) => n + row.length, 0)).toBe(600)
})

test('the gap between bars adds no rows of its own', async () => {
  // Back to back: two at a time, so two rows would do, but the padding would want more.
  const p = prepare(crowd(300, 30_000, 60_000))
  expect(p.rows.length - 1).toBeLessThan(22)
  expect(overlaps(p)).toBe(0)
})

test('a merged family packs by start, not by the order its chats are listed', async () => {
  const listed = prepare(crowd(400, 1500, 60_000, 'shuffled'))
  expect(listed.rows.length - 1).toBe(40)
  expect(overlaps(listed)).toBe(0)
})

test('more rows thin the lanes, the plot keeps its height, and every bar is drawn', async () => {
  const p = prepare(crowd(400, 1500, 60_000))
  const svg = replayStageSvg({ width: 640, height: replayStageHeight(p, 640), p, t: p.duration / 2, isPlaying: false, rate: 4000 })
  // 22 lanes of 8px and its margin, as a dense timeline always was.
  expect(svg).toContain('fill-opacity=".07"')
  expect(/<rect x="\d+" y="11" width="[\d.]+" height="182" rx="4"/.test(svg)).toBe(true)
  const bars = [...svg.matchAll(/stroke-linecap="round" d="([^"]*)"/g)].map(m => m[1]!).join('')
  // Every agent's bar and the main loop's.
  expect((bars.match(/M/g) ?? []).length).toBe(401)
})

test('a crowd leaves room for its tool-call streaks', async () => {
  const p = prepare(crowd(1000, 1500, 60_000))
  const t = p.duration * 0.1
  const future = futureAgents(p, t)
  expect(future).toBeLessThan(500)
  expect(future).toBeGreaterThan(59)
  expect(replayUntil(p, t)).toBeLessThan(p.duration)
  const svg = replayStageSvg({ width: 640, height: replayStageHeight(p, 640), p, t, isPlaying: true, rate: 4000 })
  expect(svg.length).toBeLessThan(126_001)
  // As many streaks as agents gliding in, give or take: before, a few dozen.
  const streaks = (svg.match(/class="ac k/g) ?? []).length
  const coming = (svg.match(/<g class="a t/g) ?? []).length
  expect(streaks).toBeGreaterThan(150)
  expect(streaks).toBeGreaterThan(coming / 2)
})

test('a small chat still plays every agent in one picture', async () => {
  const p = prepare(crowd(12, 1500, 60_000))
  expect(futureAgents(p, 0)).toBe(500)
  expect(replayUntil(p, 0)).toBe(p.duration)
})

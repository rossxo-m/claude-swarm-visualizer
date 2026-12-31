import { expect, test } from 'claude-code/testing'

import { activityStage } from '../hooks/activity-stage'
import { MAX_DAYS, buildHistory, prepare } from '../hooks/data'
import type { Replay, SessionRow } from '../hooks/data'
import { clip, columns, esc, parseTidy, tidy } from '../hooks/format'
import { PALETTE, liveRows, onLight } from '../hooks/graph'
import type { SwarmNode } from '../hooks/graph'
import { pack } from '../hooks/layout'
import { historyStage, replayStageHeight, replayStageSvg } from '../hooks/stage'

/** The engine refuses a longer picture, and drops the pane with it. */
const ENGINE_LIMIT = 131_072
const DAY = 20_775
const NOW = (DAY + 0.5) * 86_400_000

const chat = (i: number, project: string, day: number): SessionRow => ({
  id: `r${i}`,
  title: `Chat ${i}`,
  project,
  start: day * 86_400_000 + 40_000_000,
  end: day * 86_400_000 + 50_000_000,
  agents: 0,
  tools: 2,
  out: 0,
  kinds: {},
  models: [],
  act: [[day, 2, 0]],
  tool: 'claude',
})

/** `n` agents at work at once, every seventh of them to fail. */
function crowd(n: number): Replay {
  const agents = Array.from({ length: n }, (_, k) => ({
    id: `a${k}`,
    parent: 0,
    type: 'researcher',
    desc: `task ${k}`,
    model: 'claude-haiku-5-5',
    start: 1000 + k * 2,
    end: 61_000 + k * 2,
    tools: 1,
    out: 1,
    ctx: 10_000,
    status: k % 7 === 0 ? 'failed' : 'completed',
  }))
  const end = 61_000 + n * 2
  return {
    v: 17,
    id: 'big',
    title: 'Big',
    project: 'p',
    cwd: '/',
    start: 1_795_000_000_000,
    end: 1_795_000_000_000 + end,
    agents: [
      { id: 'main', parent: -1, type: 'main', desc: 'Main', model: 'm', start: 0, end, tools: 1, out: 1, ctx: 1 },
      ...agents,
    ],
    events: agents.map((a, i) => [a.start + 100, i + 1, 'Read', 'f.ts', `src/p${i % 5}`]),
    prompts: [0],
    totalEvents: n,
  } as unknown as Replay
}

test('thousands of agents at once still make one picture the engine takes', async () => {
  for (const n of [1500, 6000]) {
    const p = prepare(crowd(n))
    for (const [at, isPlaying] of [
      [1500, true],
      [p.duration / 2, true],
      [p.duration / 2, false],
      [p.duration, false],
    ] as const) {
      const svg = replayStageSvg({ width: 560, height: replayStageHeight(p, 560), p, t: at, isPlaying, rate: 4000 })
      expect(svg.length).toBeLessThan(ENGINE_LIMIT)
      expect(svg.includes(`Main chat · ${n}`)).toBe(true)
    }
    // Paused among them, none wears the colour it will end in.
    const half = replayStageSvg({ width: 560, height: 470, p, t: p.duration / 2, isPlaying: false, rate: 4000 })
    expect(half.includes('class="q on"')).toBe(true)
    expect(/class="q( o| a)? fl"/.test(half)).toBe(false)
  }
})

test('a chat with a wrong date does not stretch the calendar past what can be drawn', async () => {
  const recent = Array.from({ length: 50 }, (_, i) => chat(i + 1, `p${i % 5}`, DAY - i))
  for (const wrong of [0, 13_000, DAY + 40_000]) {
    const m = buildHistory([chat(0, 'odd', wrong), ...recent], 'folder', NOW)!
    expect(m.days.length <= MAX_DAYS).toBe(true)
    // The newest real day is there, and the odd chat still counts.
    const isShown = (day: number) => m.days[day - m.firstDay]?.sessions.length === 1
    expect(recent.every(r => isShown(r.act[0]![0]))).toBe(true)
    expect(m.totals[m.totals.length - 1]!.chats).toBe(51)
    for (const isPlaying of [false, true]) {
      const day = isPlaying ? m.days.length / 2 : m.days.length
      expect(activityStage({ width: 560, m, day, isPlaying, rate: 4 }).svg.length).toBeLessThan(ENGINE_LIMIT)
    }
  }
  // However few the newest chats are, and however long the gap before them.
  const last = (days: number[]) => {
    const m = buildHistory(days.map((day, i) => chat(i, 'p', day)), 'folder', NOW)!
    return m.firstDay + m.days.length - 1
  }
  expect(last([0, 1, DAY])).toBe(DAY)
  expect(last([0, ...Array.from({ length: 60 }, (_, i) => DAY - 1100 - i), ...Array.from({ length: 40 }, (_, i) => DAY - i)])).toBe(DAY)
  // Twenty years without a gap keep the newest five.
  const long = buildHistory(Array.from({ length: 7300 }, (_, i) => chat(i, 'p', DAY - i)))!
  expect(long.firstDay + long.days.length - 1).toBe(DAY)
  expect(long.days.length).toBe(MAX_DAYS)
  expect(long.marks.map(mark => mark.text)).toEqual(['2022', '2023', '2024', '2025', '2026'])
})

test('more folders than fit are drawn as plain discs', async () => {
  const rows = Array.from({ length: 6000 }, (_, i) => chat(i, `folder number ${i % 1500}`, DAY - (i % 300)))
  const m = buildHistory(rows)!
  for (const isPlaying of [false, true]) {
    const pic = historyStage({ width: 560, height: 470, m, day: isPlaying ? 150 : 300, isPlaying, rate: 4, dayLabel: () => 'Mon, Nov 1' })
    expect(pic.svg.length).toBeLessThan(ENGINE_LIMIT)
  }
})

test('by section, a folder in none steps back, but not its name', async () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({ ...chat(i, i % 2 ? 'loose' : 'kept', DAY - i), ...(i % 2 ? {} : { section: 'Work' }) }))
  const m = buildHistory(rows as SessionRow[], 'section')!
  for (const isPlaying of [false, true]) {
    const { svg } = historyStage({ width: 560, height: 470, m, day: isPlaying ? 20 : 40, isPlaying, rate: 4, dayLabel: () => 'Mon, Nov 1' })
    const faded = /<g class="fo">(.*?)<\/g>/.exec(svg)?.[1] ?? ''
    expect(faded.includes('class="o')).toBe(true)
    expect(faded.includes('<text')).toBe(false)
    expect(svg.includes('>loose<')).toBe(true)
  }
})

test('hundreds of folders are placed in time, and none overlap', async () => {
  // Before, this ran far past the few seconds a test may take.
  const radii = Array.from({ length: 330 }, (_, i) => Math.max(1.3, 26 / Math.sqrt(i + 1)))
  const at = pack(radii, 2.2, 2)
  let isClear = true
  for (let i = 0; i < radii.length; i++) {
    for (let j = 0; j < i; j++) {
      if (Math.hypot(at.x[i]! - at.x[j]!, at.y[i]! - at.y[j]!) < radii[i]! + radii[j]! + 2.2 - 1e-6) isClear = false
    }
  }
  expect(isClear).toBe(true)
})

test('the live rows are worked out once for a height and its picture', async () => {
  const nodes: SwarmNode[] = [{ id: 'a', label: 'a', status: 'running', tip: '' } as SwarmNode]
  expect(liveRows(nodes)).toBe(liveRows(nodes))
})

// The same list is in scripts/test_index_history.py.
const ODD: [string, string][] = [
  ['\x1b[31mRed\x1b[0m title', 'Red title'],
  ['\x1b]0;window\x07Title', 'Title'],
  ['\x1b]8;;https://h.io/x\x1b\\link\x1b]8;;\x1b\\', 'link'],
  ['a\x00b\x08c\x7fd\x9be', 'abcde'],
  ['half \ud83d here', 'half  here'],
  ['whole \u{1f600} here', 'whole \u{1f600} here'],
  ['none \ufffe\uffff', 'none '],
  ['a\ud83d\ufffeb', 'ab'],
  ['a\ud83d\ufffe\ude00b', 'ab'],
  ['https://\x1b[1mu:pw@h.io/x?k=1', 'https://h.io/x'],
]

test('text the host would refuse is cleaned wherever it is drawn', async () => {
  for (const [raw, want] of ODD) {
    expect(clip(raw, 99)).toBe(want)
    if (!raw.includes('u:pw')) expect(esc(raw)).toBe(want)
  }
  expect(tidy('one\x0btwo\x85three')).toBe('one two three')
  expect(parseTidy('{"a":"\\u001b[1mhi","b":["\\ud83d\\ude00","\\ud83d"]}')).toEqual({ a: 'hi', b: ['\u{1f600}', ''] })
})

test('text is cut by the room it takes, between whole characters', async () => {
  expect(clip('a plain name', 12)).toBe('a plain name')
  expect(clip('a plain name', 8)).toBe('a plain…')
  expect(clip('日本語のとても長い名前です', 12)).toBe('日本語のと…')
  expect(columns('日本語のと…')).toBe(11)
  expect(clip('ab\u{1f600}\u{1f600}\u{1f600}', 6)).toBe('ab\u{1f600}…')
})

test('words in a colour read on the light panel', async () => {
  const light = (hex: string) =>
    [1, 3, 5]
      .map(i => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
      .map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i]!, 0)
  for (const color of PALETTE) expect((light('#f7f7f5') + 0.05) / (light(onLight(color)) + 0.05) >= 4.5).toBe(true)
  const m = buildHistory([chat(0, 'one', DAY)])!
  const pic = historyStage({ width: 560, height: 470, m, day: 1, isPlaying: false, rate: 4, dayLabel: () => 'x' }).svg
  expect(pic.includes(`--t:${onLight(m.folders[0]!.color)}`)).toBe(true)
})

test('a name beside its disc is set from the disc outward', async () => {
  // Discs packed close leave some names room only at a side.
  const rows = Array.from({ length: 1200 }, (_, i) => chat(i, `project ${i % 24}`, DAY - (i % 40)))
  const m = buildHistory(rows)!
  const pic = historyStage({ width: 560, height: 470, m, day: 40, isPlaying: false, rate: 4, dayLabel: () => 'x' }).svg
  const sides = pic.match(/<text class="fl[^>]* x="-?3"[^>]*>/g) ?? []
  expect(sides.length > 0).toBe(true)
  for (const side of sides) expect(side.includes(side.includes('x="3"') ? 'style="text-anchor:start"' : 'style="text-anchor:end"')).toBe(true)
})

test('with Reduce Motion the history map neither zooms nor bounces', async () => {
  const m = buildHistory(Array.from({ length: 60 }, (_, i) => chat(i, `p${i % 6}`, DAY - i)))!
  const pic = historyStage({ width: 560, height: 470, m, day: 10, isPlaying: true, rate: 4, dayLabel: () => 'x' }).svg
  const calm = pic.slice(pic.indexOf('@media (prefers-reduced-motion:reduce){.w'))
  expect(calm.startsWith('@media (prefers-reduced-motion:reduce){.w,.iv,.gw{animation-duration:1ms!important;animation-delay:0s!important}')).toBe(true)
  // Every growing disc and the name riding it carry the class that stills them.
  for (const grows of pic.match(/<(?:circle|g) class="[^"]*\b[oy]\d+"/g) ?? []) expect(grows.includes('gw')).toBe(true)
})

import { expect, test } from 'claude-code/testing'

import { activityModel, activityStage, shadeOf } from '../hooks/activity-stage'
import { buildHistory } from '../hooks/data'
import type { SessionRow } from '../hooks/data'
import { OTHER_COLOR } from '../hooks/graph'

// The test runner has timers; the mod's own type set does not declare them.
declare function setTimeout(run: () => void, ms: number): unknown

const DAY_MS = 86_400_000
const NOW = 1_795_000_000_000
const DAY = Math.floor(NOW / DAY_MS)

/** A chat in `project`, active on `day` days before today. */
const chat = (id: string, project: string, ago: number): SessionRow => ({
  id,
  title: `Chat ${id}`,
  project,
  start: (DAY - ago) * DAY_MS + DAY_MS / 2,
  end: (DAY - ago) * DAY_MS + DAY_MS / 2 + 60_000,
  agents: 0,
  tools: 2,
  out: 0,
  kinds: {},
  models: [],
  act: [[DAY - ago, 2, 0]],
  tool: 'claude',
})

/** Nine folders, the first the busiest, and more chats with no folder than any. */
function fixture(): SessionRow[] {
  const rows: SessionRow[] = []
  for (let k = 0; k < 9; k++) {
    for (let j = 0; j < 30 - k * 3; j++) rows.push(chat(`f${k}-${j}`, `Folder${k}`, (j * 7 + k) % 90))
  }
  for (let j = 0; j < 40; j++) rows.push(chat(`n${j}`, 'No folder', j % 90))
  return rows
}

test('the six busiest folders get a named band each, the rest one grey band', async () => {
  const m = buildHistory(fixture())!
  const a = activityModel(m)
  expect(a.bands.length).toBe(7)
  expect(a.bands[0]!.name).toBe('Other')
  expect(a.bands[0]!.color).toBe(OTHER_COLOR)
  // A chat with no folder is grey already: it joins Other, however busy.
  expect(a.bands.map(b => b.name).sort()).toEqual(['Folder0', 'Folder1', 'Folder2', 'Folder3', 'Folder4', 'Folder5', 'Other'])
  // The busiest band runs down the middle.
  expect(a.bands[Math.ceil(a.bands.length / 2)]!.name).toBe('Folder0')
  // Every chat is counted once, in its band, the week it ran.
  expect(a.bands.reduce((n, b) => n + b.total, 0)).toBe(m.rows.length)
  expect(a.perDay.reduce((n, c) => n + c, 0)).toBe(m.rows.length)
  expect(shadeOf(a, 0)).toBe(0)
  expect(shadeOf(a, Math.max(...a.perDay))).toBe(4)

  const s = activityStage({ width: 560, m, day: 40.5, isPlaying: false, rate: 2 })
  expect(s.named).toEqual(['Folder0', 'Folder1', 'Folder2', 'Folder3', 'Folder4', 'Folder5'])
  for (const name of s.named) expect(s.svg.includes(`>${name}</text>`)).toBe(true)
  expect(s.svg.includes('Chats per week, by folder')).toBe(true)
  expect(s.svg.length).toBeLessThan(126_000)
  // Paused: the day's square is outlined where it stands, nothing animates.
  expect(s.svg.includes('.cl{transform:translate(')).toBe(true)
  expect(s.svg.includes('@keyframes cl')).toBe(false)
  // Another day outlines another square.
  const other = activityStage({ width: 560, m, day: 70.5, isPlaying: false, rate: 2 })
  expect(other.svg).not.toBe(s.svg)
})

test('a playing calendar holds one source while the outline steps along', async () => {
  const m = buildHistory(fixture())!
  const o = { width: 480, m, day: 10, isPlaying: true, rate: 2 }
  const s = activityStage(o)
  expect(s.svg.includes('@keyframes cl')).toBe(true)
  expect(s.svg.includes('animation:go')).toBe(true)
  // Drawn from the stored playhead, the same options give the same picture.
  expect(activityStage({ ...o }).svg).toBe(s.svg)
})

test('years of chats in many folders still fit one picture', async () => {
  const rows: SessionRow[] = []
  for (let i = 0; i < 20_000; i++) rows.push(chat(`c${i}`, `Project${i % 40}`, (i * 7919) % 1825))
  const m = buildHistory(rows)!
  for (const width of [320, 900]) {
    for (const isPlaying of [false, true]) {
      const s = activityStage({ width, m, day: 900, isPlaying, rate: 8 })
      expect(s.svg.length).toBeLessThan(126_000)
      expect(s.named.length).toBe(6)
    }
  }
})

// ---- in the pane ----------------------------------------------------------

const SESSIONS = JSON.stringify({
  generatedAt: NOW,
  sessions: [
    ...Array.from({ length: 12 }, (_, i) => ({ ...chat(`a${i}`, 'alpha-project', i * 3), host: 'mac-box', account: 'default' })),
    ...Array.from({ length: 5 }, (_, i) => ({ ...chat(`b${i}`, 'beta-project', i * 40), host: 'mac-box', account: 'default' })),
  ],
})

const PANE = {
  plugin: 'swarm-visualizer',
  component: 'Pane',
  requestId: 'swarm',
  surface: 'desktop',
  props: {
    title: 'Swarm',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

type Stub = (event: string, hook: (...a: any[]) => unknown) => void

/** The engine's clock: a test moves it on to stand for time passing. */
let clock = NOW

function engine(on: Stub) {
  clock = NOW
  on('command.register', () => ({ value: { command: 'swarm' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('agent.list', () => ({ value: [] }))
  on('clock.every', () => ({ value: undefined }))
  on('clock.now', () => ({ value: clock }))
  on('session.id', () => ({ value: 'live-session' }))
  on('env.get', () => ({ value: '/home/test' }))
  on('fs.exists', (_: unknown, e: { path: string }) => ({ value: /[\\/]sessions\.json$/.test(e.path) }))
  on('fs.read', () => ({ value: SESSIONS }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '{"sessions": 17}', stderr: '' } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: {} }))
}

type Found = { props: { source?: string; alt?: string; variant?: string } } | undefined

/** A press redraws after it answers: wait for what it shows. */
async function shows(ui: { find: (q: any) => Promise<unknown> }, q: object, ok: (x: Found) => boolean): Promise<Found> {
  for (let i = 0; i < 100; i++) {
    const found = (await ui.find(q)) as Found
    if (found && ok(found)) return found
    await new Promise<void>(done => setTimeout(() => done(), 5))
  }
  return undefined
}

test('the history tab toggles between the map and activity over time', async ($, on) => {
  engine(on as Stub)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-history' })

  // The map first.
  const map = await shows(ui, { type: 'Svg' }, x => typeof x?.props.source === 'string')
  expect(map?.props.source?.includes('Chats per week')).toBe(false)
  expect((await ui.find({ type: 'Button', key: 'history-look-map' }) as Found)?.props.variant).toBe('primary')

  await ui.press({ key: 'history-look-activity' })
  const chart = await shows(ui, { type: 'Svg' }, x => !!x?.props.source?.includes('Chats per week'))
  expect(chart).not.toBe(undefined)
  expect(chart?.props.source?.includes('>alpha-project</text>')).toBe(true)
  expect(chart?.props.source?.includes('>beta-project</text>')).toBe(true)
  expect(chart?.props.alt?.includes('chats per week for alpha-project, beta-project')).toBe(true)
  expect((await ui.find({ type: 'Button', key: 'history-look-activity' }) as Found)?.props.variant).toBe('primary')
  // A day's chats are listed under it as before.
  expect(await shows(ui, { type: 'Text', text: /^Chats on / }, x => x !== undefined)).not.toBe(undefined)
  await ui.press({ key: 'history-back-1' })
  expect(await shows(ui, { type: 'Svg' }, x => !!x?.props.source?.includes('Chats per week') && x.props.source !== chart?.props.source)).not.toBe(undefined)

  await ui.press({ key: 'history-look-map' })
  expect(await shows(ui, { type: 'Svg' }, x => !x?.props.source?.includes('Chats per week'))).not.toBe(undefined)
  await ui.unmount()
})

// A new Svg source makes the pane redraw the image and flash. While history
// plays the picture animates itself, so time passing must leave the source be.
for (const look of ['map', 'activity'] as const) {
  test(`a playing ${look} keeps its source as the clock moves on`, async ($, on) => {
    engine(on as Stub)
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    const ui = await $.ui.mount(PANE)
    await ui.press({ key: 'tab-history' })
    if (look === 'activity') {
      await ui.press({ key: 'history-look-activity' })
      expect(await shows(ui, { type: 'Svg' }, x => !!x?.props.source?.includes('Chats per week'))).not.toBe(undefined)
    } else {
      expect(await shows(ui, { type: 'Svg' }, x => typeof x?.props.source === 'string')).not.toBe(undefined)
    }
    await ui.press({ key: 'history-toggle' })
    expect(await shows(ui, { type: 'Button', key: 'history-toggle' }, x => (x as any)?.props.label === 'Pause')).not.toBe(undefined)
    const { source: before, alt } = ((await ui.find({ type: 'Svg' })) as Found)?.props ?? {}
    // Sixteen seconds on, something redraws the pane: here, the look it already has.
    clock = NOW + 16_000
    await ui.press({ key: `history-look-${look}` })
    await new Promise<void>(done => setTimeout(() => done(), 40))
    expect(((await ui.find({ type: 'Svg' })) as Found)?.props.alt).not.toBe(alt)
    const after = ((await ui.find({ type: 'Svg' })) as Found)?.props.source
    expect(typeof after).toBe('string')
    expect(after).toBe(before)
    await ui.unmount()
  })
}

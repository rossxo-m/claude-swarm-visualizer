import { expect, test } from 'claude-code/testing'

// The test runner has timers; the mod's own type set does not declare them.
declare function setTimeout(run: () => void, ms: number): unknown

const NOW = 1_795_000_000_000
const DAY = Math.floor(NOW / 86_400_000)

/** A pane `rows` tall: lists fill it, and the pane scrolls past it. */
const pane = (rows: number, cols = 60) =>
  ({
    plugin: 'swarm-visualizer',
    component: 'Pane',
    requestId: 'swarm',
    surface: 'desktop',
    props: {
      title: 'Swarm',
      isFocused: false,
      bodyColumns: cols,
      placement: 'dock',
      scroll: { offset: 0, bodyRows: rows },
      view: {},
    },
  }) as const

const SESSIONS = JSON.stringify({
  generatedAt: NOW,
  sessions: Array.from({ length: 120 }, (_, i) => ({
    id: `c${i}`,
    title: `Chat number ${i}`,
    project: 'fixture-project',
    start: NOW - (i + 1) * 600_000,
    end: NOW - i * 600_000,
    agents: 0,
    tools: 1,
    out: 10,
    kinds: {},
    models: ['claude-opus-5-5'],
    act: [[DAY, 1, 0]],
    tool: 'claude',
    host: 'mac-box',
    account: 'default',
  })),
})

type Stub = (event: string, hook: (...a: any[]) => unknown) => void

function engine(on: Stub, agents: object[] = []) {
  on('command.register', () => ({ value: { command: 'swarm' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('agent.list', () => ({ value: agents }))
  on('clock.every', () => ({ value: undefined }))
  on('clock.now', () => ({ value: NOW }))
  on('session.id', () => ({ value: 'live-session' }))
  on('env.get', () => ({ value: '/home/test' }))
  on('fs.exists', (_: unknown, e: { path: string }) => ({ value: /[\\/]sessions\.json$/.test(e.path) }))
  on('fs.read', () => ({ value: SESSIONS }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '{"sessions": 120}', stderr: '' } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('tool.call', () => ({ result: {} }))
}

async function appears(ui: { find: (q: any) => Promise<unknown> }, query: object): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    if ((await ui.find(query)) !== undefined) return true
    await new Promise<void>(done => setTimeout(() => done(), 5))
  }
  return false
}

test('a tall pane lists as many chats a page as it has rows', async ($, on) => {
  engine(on as Stub)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount(pane(40))
  await ui.press({ key: 'tab-chats' })
  expect(await appears(ui, { type: 'Text', text: /^1–40 of 120$/ })).toBe(true)
  expect(await appears(ui, { type: 'Button', key: 'replay-c39' })).toBe(true)
  await ui.press({ key: 'page-older' })
  expect(await appears(ui, { type: 'Text', text: /^41–80 of 120$/ })).toBe(true)
  await ui.unmount()
})

test('a short pane keeps the old page of eight', async ($, on) => {
  engine(on as Stub)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount(pane(5))
  await ui.press({ key: 'tab-chats' })
  expect(await appears(ui, { type: 'Text', text: /^1–8 of 120$/ })).toBe(true)
  await ui.unmount()
})

test('a wide pane widens its place tiles and lists more recent calls', async ($, on) => {
  engine(on as Stub)
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  for (let i = 0; i < 20; i++) await $.tool.call({ tool: 'Read', file_path: `/work/app/src/f${i}.ts` })
  const ui = await $.ui.mount(pane(40, 94))
  expect(await appears(ui, { type: 'Text', text: 'Recent tool calls' })).toBe(true)
  // Three tiles a row at 94 cells, each widened from 24 to 30.
  const boxes = (await ui.findAll({ type: 'Box' })) as { props: { width?: number } }[]
  expect(boxes.some(b => b.props.width === 30)).toBe(true)
  expect(boxes.some(b => b.props.width === 24)).toBe(false)
  // All twenty calls, not the last eight: each row has its dot.
  const dots = await ui.findAll({ type: 'Text', text: '●' })
  expect(dots.length).toBeGreaterThan(19)
  await ui.unmount()
})

test('a picture past what the host takes leaves a line in its place, and the buttons', async ($, on) => {
  const agents = Array.from({ length: 9000 }, (_, i) => ({
    id: `a${i}`, type: 'worker', description: `Agent ${i}`, label: `Agent ${i}`, status: 'running', tokenCount: 0, tokenSamples: [], startTime: NOW,
  }))
  engine(on as Stub, agents)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({
    plugin: 'swarm-visualizer', component: 'Pane', requestId: 'swarm', surface: 'desktop',
    props: { title: 'Swarm', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
  } as never)
  expect(await appears(ui, { type: 'Text', text: /too much here to draw/ })).toBe(true)
  expect(await appears(ui, { type: 'Button', key: 'tab-chats' })).toBe(true)
  await ui.unmount()
})

import { expect, test } from 'claude-code/testing'

// The test runner has timers; the mod's own type set does not declare them.
declare function setTimeout(run: () => void, ms: number): unknown

// Nested chats, sidebar sections, two accounts and a chat that picks up
// another's work on the other account.

const PANE = {
  plugin: 'swarm-visualizer',
  component: 'Pane',
  requestId: 'swarm',
  props: {
    title: 'Swarm',
    isFocused: false,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

const NOW = 1_795_000_000_000
const DAY = Math.floor(NOW / 86_400_000)

const row = (id: string, title: string, start: number, extra: Record<string, unknown>) => ({
  id,
  title,
  project: 'webtools',
  start: NOW - start,
  end: NOW - start + 50_000,
  agents: 0,
  tools: 1,
  out: 10,
  kinds: {},
  models: ['claude-opus-5-5'],
  act: [[DAY, 1, 0]],
  tool: 'claude',
  host: 'pc',
  ...extra,
})

const SESSIONS = JSON.stringify({
  v: 14,
  generatedAt: NOW,
  hosts: [{ name: 'pc', ok: true, at: NOW, sessions: 5 }],
  sessions: [
    row('w4', 'Ship the swarm fix', 100_000, {
      account: 'acct-bbbb',
      section: 'Agent tooling',
      cont: 'w3',
      contAccount: 'claude:acct-aaaa',
      state: 'blocked',
      needs: 'approve the push',
    }),
    row('w3', 'Grandchild chat', 200_000, { account: 'acct-aaaa', section: 'Web tools', parent: 'w2', depth: 2, root: 'w1' }),
    row('w2', 'Child chat', 300_000, { account: 'acct-aaaa', section: 'Web tools', parent: 'w1', depth: 1, root: 'w1' }),
    row('w1', 'Root chat', 400_000, { account: 'acct-aaaa', section: 'Web tools', pinned: true }),
    row('w0', 'Loose chat', 500_000, { account: 'acct-bbbb' }),
  ],
})

const REPLAY = (id: string, title: string) =>
  JSON.stringify({
    v: 14,
    id,
    title,
    project: 'webtools',
    cwd: '/work/webtools',
    start: NOW - 400_000,
    end: NOW - 350_000,
    agents: [{ id: 'main', parent: -1, type: 'main', desc: 'Main', model: 'claude-opus-5-5', start: 0, end: 50_000, tools: 1, out: 10, ctx: 1000 }],
    events: [[1000, 0, 'Read', 'notes.md', '.']],
    prompts: [0],
    totalEvents: 1,
  })

type Stub = (event: string, hook: (...a: any[]) => unknown) => void

function engine(on: Stub) {
  on('command.register', () => ({ value: { command: 'swarm' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('agent.list', () => ({ value: [] }))
  on('clock.every', () => ({ value: undefined }))
  on('clock.now', () => ({ value: NOW }))
  on('session.id', () => ({ value: 'live-session' }))
  on('env.get', () => ({ value: '/home/test' }))
  on('fs.exists', () => ({ value: true }))
  on('fs.read', (_: unknown, e: { path: string }) => {
    if (/[\\/]sessions\.json$/.test(e.path)) return { value: SESSIONS }
    const id = /([a-z0-9]+)\.json$/.exec(e.path)?.[1] ?? 'w1'
    return { value: REPLAY(id, id === 'w3' ? 'Grandchild chat' : id === 'w4' ? 'Ship the swarm fix' : 'Root chat') }
  })
  on('process.run', () => ({ value: { exitCode: 0, stdout: '{"sessions": 5}', stderr: '' } }))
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

async function gone(ui: { find: (q: any) => Promise<unknown> }, query: object): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    if ((await ui.find(query)) === undefined) return true
    await new Promise<void>(done => setTimeout(() => done(), 5))
  }
  return false
}

test('the list names section, account, nesting and continued work', async ($, on) => {
  engine(on as Stub)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tab-chats' })
  expect(await appears(ui, { type: 'Text', text: /^Ship the swarm fix$/ })).toBe(true)
  expect(
    await appears(ui, {
      type: 'Text',
      text: /^acct-bbbb · Agent tooling · webtools · .*blocked: approve the push.*continues a chat from acct-aaaa/,
    }),
  ).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^acct-aaaa · Web tools · webtools · .*nested 2 deep.*continued in 1 chat/ })).toBe(
    true,
  )
  expect(await appears(ui, { type: 'Text', text: /^pinned · acct-aaaa · Web tools/ })).toBe(true)
  await ui.unmount()
})

test('the list narrows by account and by sidebar section', async ($, on) => {
  engine(on as Stub)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tab-chats' })
  expect(await appears(ui, { type: 'Button', key: 'scope-account', label: 'Every account' })).toBe(true)

  await ui.press({ key: 'scope-section' })
  expect(await appears(ui, { type: 'Button', key: 'scope-section', label: 'Section: Web tools' })).toBe(true)
  expect(await gone(ui, { type: 'Text', text: /^Ship the swarm fix$/ })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^Root chat$/ })).toBe(true)
  await ui.press({ key: 'scope-section' })
  await ui.press({ key: 'scope-section' })
  expect(await appears(ui, { type: 'Button', key: 'scope-section', label: 'Every section' })).toBe(true)

  await ui.press({ key: 'scope-account' })
  expect(await appears(ui, { type: 'Button', key: 'scope-account', label: /^Only acct-/ })).toBe(true)
  expect(await gone(ui, { type: 'Text', text: /^Loose chat$/ })).toBe(true)
  await ui.unmount()
})

test('narrowed to one account, a chat still says it continues work from the other', async ($, on) => {
  engine(on as Stub)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tab-chats' })
  await ui.press({ key: 'scope-account' })
  await ui.press({ key: 'scope-account' })
  expect(await appears(ui, { type: 'Button', key: 'scope-account', label: 'Only acct-bbbb' })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^Agent tooling · webtools · .*continues a chat from acct-aaaa/ })).toBe(true)
  await ui.unmount()
})

test('the history counts work picked up across accounts and groups discs by sidebar section', async ($, on) => {
  engine(on as Stub)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tab-history' })
  expect(
    await appears(ui, { type: 'Text', text: /^5 chats in 1 folder · .* · 1 chat picking up work, 1 across accounts or tools$/ }),
  ).toBe(true)
  // The day's list names the account, as the chat list does.
  expect(await appears(ui, { type: 'Text', text: /^acct-bbbb · Agent tooling · webtools/ })).toBe(true)

  expect(await appears(ui, { type: 'Button', key: 'history-group', label: 'Discs: folders' })).toBe(true)
  await ui.press({ key: 'history-group' })
  expect(await appears(ui, { type: 'Button', key: 'history-group', label: 'Discs: sidebar sections' })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^5 chats in 2 sections and 1 folder · / })).toBe(true)
  expect(await appears(ui, { type: 'Svg' })).toBe(true)

  // Narrowed to one section, it is one disc.
  await ui.press({ key: 'scope-section' })
  expect(await appears(ui, { type: 'Text', text: /^3 chats in 1 section · / })).toBe(true)
  // The grandchild's work went on in a chat filed elsewhere: said, not drawn.
  expect(await appears(ui, { type: 'Text', text: /1 link reaches a chat outside this view and is not drawn/ })).toBe(true)
  await ui.unmount()
})

test("a replay says where the chat sits and whose work it picks up", async ($, on) => {
  engine(on as Stub)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tab-chats' })
  expect(await appears(ui, { type: 'Button', key: 'replay-w3' })).toBe(true)
  await ui.press({ key: 'replay-w3' })
  expect(await appears(ui, { type: 'Text', text: /^In Web tools · acct-aaaa · Nested under Root chat › Child chat$/ })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^picked up this work · acct-bbbb · Agent tooling/ })).toBe(true)
  await ui.press({ key: 'replay-back' })
  await ui.press({ key: 'replay-w4' })
  expect(await appears(ui, { type: 'Text', text: /Picks up Grandchild chat from acct-aaaa · Blocked: approve the push$/ })).toBe(true)
  await ui.unmount()
})

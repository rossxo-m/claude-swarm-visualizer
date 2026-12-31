import { expect, test } from 'claude-code/testing'

import { callBegan, callEnded, runIndexer } from '../hooks/data'

// The test runner has timers; the mod's own type set does not declare them.
declare function setTimeout(run: () => void, ms: number): unknown

const NOW = 1_795_000_000_000
const PANE = {
  plugin: 'swarm-visualizer',
  component: 'Pane',
  requestId: 'swarm',
  surface: 'desktop',
  props: { title: 'Swarm', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

type Stub = (event: string, hook: (...a: any[]) => unknown) => void

const agent = (id: string, status: string) => ({
  id,
  type: 'researcher',
  description: `Task of ${id}`,
  label: `Task of ${id}`,
  status,
  tokenCount: 10,
  tokenSamples: [],
  startTime: NOW - 5000,
})

function engine(on: Stub, agents: object[], here = () => 'live-session') {
  on('command.register', () => ({ value: { command: 'swarm' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('agent.list', () => ({ value: agents }))
  on('clock.every', () => ({ value: undefined }))
  on('clock.now', () => ({ value: NOW }))
  on('session.id', () => ({ value: here() }))
  on('env.get', () => ({ value: '/home/test' }))
  on('fs.exists', () => ({ value: false }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '{"sessions": 0}', stderr: '' } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('session.end', (_: unknown, e: { sessionId: string }) => ({ sessionId: e.sessionId }))
}

async function appears(ui: { find: (q: any) => Promise<unknown> }, query: object): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    if ((await ui.find(query)) !== undefined) return true
    await new Promise<void>(done => setTimeout(() => done(), 5))
  }
  return false
}

test("after /clear the old chat's agents stay out of the new one", async ($, on) => {
  const listed = [agent('old-1', 'completed')]
  engine(on as Stub, listed)
  await $.session.end({ reason: 'clear', sessionId: 'before', resume: {} } as never)
  // The engine lists it a while longer, beside the new chat's own.
  listed.push(agent('new-1', 'running'))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount(PANE as never)
  expect(await appears(ui, { type: 'Text', text: 'Task of new-1' })).toBe(true)
  expect(await ui.find({ type: 'Text', text: 'Task of old-1' })).toBe(undefined)
  await ui.unmount()
})

test("agents the pane already showed do not follow into the next chat", async ($, on) => {
  let here = 'chat-a'
  const listed = [agent('a-1', 'running'), agent('a-2', 'completed')]
  engine(on as Stub, listed, () => here)
  ;(on as Stub)('agent.spawn', () => ({ model: 'm', agentId: 'a-3' }))
  const start = () => $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await start()
  await $.agent.spawn({
    prompt: 'x', description: 'Task of a-3', subagentType: 'general-purpose', tool_use_id: 't3', fork: false,
    workflow: { runId: 'wf_1', agentIndex: 1 },
  } as never)
  let ui = await $.ui.mount(PANE as never)
  for (const id of ['a-1', 'a-2', 'a-3']) expect(await appears(ui, { type: 'Text', text: `Task of ${id}` })).toBe(true)
  await ui.unmount()
  // One has gone from the engine's list by then, one goes later, and the workflow's never was on it.
  listed.splice(1, 1)
  await $.session.end({ reason: 'clear', sessionId: here, resume: {} } as never)
  here = 'chat-b'
  await start()
  listed.splice(0, 1)
  await start()
  ui = await $.ui.mount(PANE as never)
  expect(await appears(ui, { type: 'Text', text: /^No agents in this chat/ })).toBe(true)
  await ui.unmount()
})

test('back in an earlier chat, its own agents show again', async ($, on) => {
  let here = 'chat-a'
  engine(on as Stub, [agent('a-1', 'running')], () => here)
  const goTo = async (id: string) => {
    await $.session.end({ reason: 'resume', sessionId: here, resume: {} } as never)
    here = id
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  }
  await goTo('chat-b')
  let ui = await $.ui.mount(PANE as never)
  expect(await appears(ui, { type: 'Text', text: /^No agents in this chat/ })).toBe(true)
  await ui.unmount()
  await goTo('chat-a')
  ui = await $.ui.mount(PANE as never)
  expect(await appears(ui, { type: 'Text', text: 'Task of a-1' })).toBe(true)
  await ui.unmount()
})

test('an agent with two calls running shows the one still going', async () => {
  // By hand: the test kit answers nothing else while a call is held.
  const both = callBegan(callBegan(undefined, 'Bash', true), 'Read', true)
  expect([both.current, both.calls]).toEqual(['Read', 2])
  const one = callEnded(both, 'Read', true, NOW)
  expect([one.current, one.last]).toEqual(['Bash', 'Read'])
  expect(callEnded(one, 'Bash', true, NOW).current).toBe(undefined)
  // The engine's own plumbing is counted, and never shown.
  expect(callEnded(callBegan(one, 'ToolSearch', false), 'ToolSearch', false, NOW).current).toBe('Bash')
})

test('the indexer runs with whichever Python there is, and never fails without a word', async () => {
  const tried: string[] = []
  const run = (answer: (python: string) => { exitCode: number; stdout: string; stderr: string }) =>
    runIndexer({
      plugin: { root: '/plugin' },
      process: {
        run: async (argv: string[]) => {
          tried.push(argv[0]!)
          return answer(argv[0]!)
        },
      },
    } as never)
  const ok = { exitCode: 0, stdout: '{"sessions": 3}', stderr: '' }
  const store = { exitCode: 9009, stdout: '', stderr: 'Python was not found; run without arguments to install' }

  expect(await run(() => ok)).toEqual({ isOk: true, sessions: 3 })
  expect(await run(python => (python === 'py' ? ok : store))).toEqual({ isOk: true, sessions: 3 })
  const two = { exitCode: 2, stdout: '', stderr: 'Unknown option: -I\nusage: python [option] ...' }
  expect(await run(python => (python === 'python' ? two : python === 'py' ? ok : store))).toEqual({ isOk: true, sessions: 3 })
  const missing = await run(python => {
    if (python !== 'python') throw new Error(`spawn ${python} ENOENT`)
    return ok
  })
  expect(missing).toEqual({ isOk: true, sessions: 3 })
  expect(tried).toEqual(['python3', 'python3', 'python', 'py', 'python3', 'python', 'py', 'python3', 'python'])
  expect(await run(() => store)).toEqual({ isOk: false, note: 'Python 3 was not found' })

  // One that ran and failed is not run again under another name.
  tried.length = 0
  expect(await run(() => ({ exitCode: 137, stdout: '', stderr: '' }))).toEqual({
    isOk: false,
    note: 'it stopped without a word (exit 137)',
  })
  const late = await run(() => {
    throw new Error('timed out')
  })
  expect(late).toEqual({ isOk: false, note: 'timed out' })
  expect(tried).toEqual(['python3', 'python3'])
})

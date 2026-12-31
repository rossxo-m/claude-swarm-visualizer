import { expect, test } from 'claude-code/testing'
import type { AgentInfo } from 'claude-code'

// The test runner has timers; the mod's own type set does not declare them.
declare function setTimeout(run: () => void, ms: number): unknown

const PANE = {
  plugin: 'swarm-visualizer',
  component: 'Pane',
  requestId: 'swarm',
  props: {
    title: 'Swarm',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const NOW = 1_795_000_000_000
const DAY = Math.floor(NOW / 86_400_000)

const RUNNING: AgentInfo = {
  id: 'a1',
  description: 'Audit auth module',
  type: 'researcher',
  status: 'running',
  kind: 'local_agent',
  taskStatus: 'running',
  label: 'Reading login flow',
  startTime: NOW - 65_000,
  cwd: '/',
  model: 'claude-haiku-5-5',
  contextWindowSize: 200000,
  tokenCount: 12000,
  tokenSamples: [1000, 4000, 12000],
  hasRow: true,
  cost: { usd: 0.012 },
}

const FINISHED: AgentInfo = {
  ...RUNNING,
  id: 'a2',
  description: 'Map routes',
  status: 'completed',
  taskStatus: 'completed',
  label: 'Done',
}

// What the indexer leaves on disk: a Claude chat with two agents, a chat
// without any, and a Codex chat on another machine that the first one started.
const SESSIONS = JSON.stringify({
  v: 7,
  generatedAt: NOW,
  hosts: [
    { name: 'mac-box', ok: true, at: NOW, sessions: 2 },
    { name: 'pc-box', ok: false, at: NOW - 3 * 3_600_000, sessions: 1, error: 'timed out' },
  ],
  sessions: [
    {
      id: 's1',
      title: 'Fixture swarm chat',
      project: 'fixture-project',
      start: NOW - 600_000,
      end: NOW - 60_000,
      agents: 2,
      tools: 5,
      out: 900,
      kinds: { researcher: 2 },
      models: ['claude-opus-5-5', 'claude-haiku-5-5'],
      act: [[DAY, 5, 2]],
      tool: 'claude',
      host: 'mac-box',
      account: 'default',
    },
    {
      id: 's2',
      title: 'Solo chat without agents',
      project: 'fixture-project',
      start: NOW - 900_000,
      end: NOW - 800_000,
      agents: 0,
      tools: 3,
      out: 100,
      kinds: {},
      models: ['claude-opus-5-5'],
      act: [[DAY, 3, 0]],
      tool: 'claude',
      host: 'mac-box',
      account: 'default',
    },
    {
      id: 's3',
      title: 'Codex fixture chat',
      project: 'fixture-project',
      start: NOW - 500_000,
      end: NOW - 100_000,
      agents: 1,
      tools: 2,
      out: 300,
      kinds: { worker: 1 },
      models: ['gpt-test'],
      act: [[DAY, 2, 1]],
      parent: 's1',
      tool: 'codex',
      host: 'pc-box',
      account: 'default',
    },
  ],
})

const CODEX_REPLAY = JSON.stringify({
  v: 7,
  id: 's3',
  title: 'Codex fixture chat',
  project: 'fixture-project',
  cwd: '/',
  start: NOW - 500_000,
  end: NOW - 100_000,
  tool: 'codex',
  agents: [
    { id: 'root', parent: -1, type: 'main', desc: 'Main', model: 'gpt-test', start: 0, end: 400_000, tools: 1, out: 200, ctx: 40_000 },
    { id: 'w1', parent: 0, type: 'worker', desc: 'Port the handler', model: 'gpt-test', start: 4000, end: 20_000, tools: 1, out: 100, ctx: 10_000 },
  ],
  events: [
    [2000, 0, 'shell', 'ls'],
    [6000, 1, 'apply_patch', 'handler.ts'],
  ],
  prompts: [0],
  totalEvents: 2,
})

const REPLAY = JSON.stringify({
  v: 5,
  id: 's1',
  title: 'Fixture swarm chat',
  project: 'fixture-project',
  cwd: '/',
  start: NOW - 600_000,
  end: NOW - 60_000,
  agents: [
    { id: 'main', parent: -1, type: 'main', desc: 'Main', model: 'claude-opus-5-5', start: 0, end: 540_000, tools: 2, out: 500, ctx: 90_000 },
    { id: 'r1', parent: 0, type: 'researcher', desc: 'Find the callers', model: 'claude-haiku-5-5', start: 2000, end: 9000, tools: 2, out: 200, ctx: 30_000 },
    { id: 'r2', parent: 0, type: 'researcher', desc: 'Read the logs', model: 'claude-haiku-5-5', start: 3000, end: 12_000, tools: 1, out: 200, ctx: 20_000 },
  ],
  events: [
    [1000, 0, 'Agent', 'Find the callers'],
    [2500, 1, 'Grep', 'legacyCharge', 'src/billing'],
    [3500, 2, 'Read', 'server.log', 'logs'],
    [5000, 1, 'Read', 'billing.ts', 'src/billing'],
    [11_000, 0, 'Bash', 'npm test', '.'],
  ],
  prompts: [0],
  totalEvents: 5,
})

type Stub = (event: string, hook: (...a: any[]) => unknown) => void

/** How many times the mod has asked for its pane since a test last reset it. */
let opens = 0

/** Stands for the engine: the clock, the agent list and the index on disk. */
function engine(on: Stub, agents: AgentInfo[], index: { sessions?: string; runs?: string[][]; now?: () => number } = {}) {
  opens = 0
  on('command.register', () => ({ value: { command: 'swarm' } }))
  on('ui.open', () => {
    opens++
    return { value: { isPlaced: true } }
  })
  on('agent.list', () => ({ value: agents }))
  on('clock.every', () => ({ value: undefined }))
  on('clock.now', () => ({ value: index.now?.() ?? NOW }))
  on('session.id', () => ({ value: 'live-session' }))
  on('env.get', () => ({ value: '/home/test' }))
  on('fs.exists', (_: unknown, e: { path: string }) => ({
    value:
      /[\\/]sessions\.json$/.test(e.path) || /[\\/]replay[\\/](s[13]|live-session)\.json$/.test(e.path),
  }))
  on('fs.read', (_: unknown, e: { path: string }) => ({
    value: /[\\/]sessions\.json$/.test(e.path) ? (index.sessions ?? SESSIONS) : /[\\/]s3\.json$/.test(e.path) ? CODEX_REPLAY : REPLAY,
  }))
  on('process.run', (_: unknown, e: { argv: string[] }) => {
    index.runs?.push(e.argv.slice(3))
    return { value: { exitCode: 0, stdout: '{"sessions": 2}', stderr: '' } }
  })
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('tool.call', (_: unknown, e: { tool: string }) => ({
    result:
      e.tool === 'Workflow'
        ? { status: 'async_launched', taskId: 't1', runId: 'wf_abc123', workflowName: 'm2-batch2-verify' }
        : {},
  }))
}

/** A press that loads from disk answers before its redraw: wait for it. */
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

test('the live view counts agents and keeps finished ones apart', async ($, on) => {
  engine(on as Stub, [RUNNING, FINISHED])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'Read', file_path: '/x' })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await appears(ui, { type: 'Text', text: /^2 agents$/ })).toBe(true)
  expect((await ui.find({ type: 'Text', text: /running$/ }))?.text).toBe('1 running')
  expect((await ui.find({ type: 'Text', text: /done$/ }))?.text).toBe('1 done')
  expect(await appears(ui, { type: 'Text', text: /^Audit auth module$/ })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^Map routes$/ })).toBe(true)
  // The model reads as a name, not an id.
  expect(await appears(ui, { type: 'Text', text: /Haiku 5\.5/ })).toBe(true)
  expect((await ui.find({ type: 'Text', text: /claude-haiku/ })) === undefined).toBe(true)
  expect(await appears(ui, { type: 'Svg' })).toBe(true)

  // Clearing takes the finished agent off the list and leaves the running one.
  await ui.press({ key: 'clear-finished' })
  expect(await appears(ui, { type: 'Text', text: /^1 agent$/ })).toBe(true)
  expect((await ui.find({ type: 'Text', text: /^Map routes$/ })) === undefined).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^Audit auth module$/ })).toBe(true)
  await ui.unmount()

  const tui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await appears(tui, { type: 'Text', text: /Audit auth module/ })).toBe(true)
  expect((await tui.find({ type: 'Svg' })) === undefined).toBe(true)
  await tui.unmount()
})

test("a workflow's agents join the live view, though no list names them", async ($, on) => {
  engine(on as Stub, [RUNNING])
  ;(on as Stub)('agent.spawn', () => ({ model: 'claude-haiku-5-5', agentId: 'wf-agent-1' }))
  ;(on as Stub)('turn.complete', () => ({ text: '' }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.agent.spawn({
    prompt: 'Review the diff for bugs',
    description: 'Review the diff',
    subagentType: 'general-purpose',
    tool_use_id: 'toolu_wf',
    fork: false,
    workflow: { runId: 'wf_abc123', agentIndex: 1 },
  } as never)
  // The run's Workflow call answers with its name: the map's row for the run takes it.
  await $.tool.call({ tool: 'Workflow', script: 'x' } as never)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await appears(ui, { type: 'Text', text: /^2 agents$/ })).toBe(true)
  const map = (await ui.find({ type: 'Svg' })) as { props?: { source?: string } } | undefined
  expect(map?.props?.source?.includes('>m2-batch2-verify 0/1<')).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^Review the diff$/ })).toBe(true)
  expect((await ui.find({ type: 'Text', text: /running$/ }))?.text).toBe('2 running')

  // Its one turn ends: it is done, and the listed agent still runs.
  await ($ as any).turn.complete({
    answer: 'No bugs.',
    durationMs: 5,
    isAborted: false,
    turnId: 't1',
    agentId: 'wf-agent-1',
    reason: 'answer',
  })
  expect(await appears(ui, { type: 'Text', text: /^1 done$/ })).toBe(true)
  expect((await ui.find({ type: 'Text', text: /running$/ }))?.text).toBe('1 running')
  await ui.unmount()
})

test("an agent's effort reads beside its model: what it was sent with, else what it was set to", async ($, on) => {
  const sent = { ...RUNNING, effort: 'medium', lastRequest: { at: NOW, model: 'claude-haiku-5-5', effort: 'high' } } as never
  const set = { ...FINISHED, model: 'claude-opus-5-5', effort: 'xhigh' } as AgentInfo
  engine(on as Stub, [sent, set])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await appears(ui, { type: 'Text', text: /Haiku 5\.5 high\b/ })).toBe(true)
  expect((await ui.find({ type: 'Text', text: /Haiku 5\.5 medium/ })) === undefined).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /Opus 5\.5 xhigh\b/ })).toBe(true)
  await ui.unmount()
})

test('an agent the engine has dropped from its list stays on the pane, as it ended', async ($, on) => {
  const list: AgentInfo[] = [RUNNING, FINISHED, { ...RUNNING, id: 'a3', description: 'Broke' }, { ...RUNNING, id: 'a4', description: 'Unseen' }]
  engine(on as Stub, list)
  ;(on as Stub)('turn.complete', () => ({ text: '' }))
  ;(on as Stub)('agent.spawn', () => ({ model: 'claude-haiku-5-5', agentId: 'wf-agent-2' }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  // The engine forgets them all: the finished one, and the running ones as they end.
  const ends = (agentId: string, reason: string) =>
    ($ as any).turn.complete({ answer: '', durationMs: 5, isAborted: false, turnId: agentId, agentId, reason })
  await ends('a1', 'answer')
  await ends('a3', 'error')
  list.splice(0, list.length)
  // Any refresh will do; a workflow's spawn asks for one.
  await $.agent.spawn({
    prompt: 'x',
    description: 'Later agent',
    subagentType: 'general-purpose',
    tool_use_id: 'toolu_wf2',
    fork: false,
    workflow: { runId: 'wf_def456', agentIndex: 1 },
  } as never)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await appears(ui, { type: 'Text', text: /^5 agents$/ })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^Map routes$/ })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^Audit auth module$/ })).toBe(true)
  expect((await ui.find({ type: 'Text', text: /done$/ }))?.text).toBe('2 done')
  expect(await appears(ui, { type: 'Text', text: /^1 failed$/ })).toBe(true)
  // Its end was never seen: it does not pass for done.
  expect(await appears(ui, { type: 'Text', text: /^1 unknown$/ })).toBe(true)
  expect((await ui.find({ type: 'Text', text: /running$/ }))?.text).toBe('1 running')
  await ui.unmount()
})

test('an agent sent back to work after a turn ended is not given that ending when it is dropped', async ($, on) => {
  const list: AgentInfo[] = [RUNNING]
  let now = NOW
  engine(on as Stub, list, { now: () => now })
  ;(on as Stub)('turn.complete', () => ({ text: '' }))
  const refreshed = () => $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await refreshed()
  await ($ as any).turn.complete({ answer: '', durationMs: 5, isAborted: false, turnId: 't', agentId: 'a1', reason: 'answer' })
  // A minute on it is at work again, and then gone, its second end unseen.
  now += 60_000
  await refreshed()
  list.splice(0, 1)
  await refreshed()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await appears(ui, { type: 'Text', text: /^1 unknown$/ })).toBe(true)
  expect((await ui.find({ type: 'Text', text: /done$/ }))?.text).toBe('0 done')
  await ui.unmount()
})

test('a workflow agent whose turn ends in an error has failed; one stopped was stopped', async ($, on) => {
  engine(on as Stub, [])
  let n = 0
  ;(on as Stub)('agent.spawn', () => ({ model: 'claude-haiku-5-5', agentId: `wf-end-${++n}` }))
  ;(on as Stub)('turn.complete', () => ({ text: '' }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  for (const [reason, isAborted] of [['error', false], ['refusal', false], ['aborted', true], ['answer', false]] as const) {
    await $.agent.spawn({
      prompt: 'x', description: `one:${reason}`, subagentType: 'general-purpose', tool_use_id: `toolu_${reason}`, fork: false,
      workflow: { runId: 'wf_ends', agentIndex: n },
    } as never)
    await ($ as any).turn.complete({ answer: '', durationMs: 5, isAborted, turnId: `t${n}`, agentId: `wf-end-${n}`, reason })
  }
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await appears(ui, { type: 'Text', text: /^2 failed$/ })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^1 stopped$/ })).toBe(true)
  expect((await ui.find({ type: 'Text', text: /done$/ }))?.text).toBe('1 done')
  await ui.unmount()
})

test('minimised or whole, the pane counts each agent as what it is', async ($, on) => {
  const states = ['running', 'idle', 'pending', 'failed', 'killed', 'completed']
  engine(on as Stub, states.map((status, i) => ({ ...RUNNING, id: `s${i}`, description: `Agent ${status}`, status }) as AgentInfo))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const words = '1 running · 1 waiting · 1 idle · 1 failed · 1 stopped · 1 done'
  const small = await $.ui.mount({ ...PANE, props: { ...PANE.props, placement: 'widget' }, surface: 'desktop' } as never)
  expect(await appears(small, { type: 'Text', text: new RegExp(`^${words}$`) })).toBe(true)
  await small.unmount()

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await appears(ui, { type: 'Text', text: /^6 agents$/ })).toBe(true)
  const map = (await ui.find({ type: 'Svg' })) as { props?: { alt?: string } } | undefined
  expect(map?.props?.alt?.endsWith(`6 agents, ${words}`)).toBe(true)
  for (const part of ['1 running', '1 waiting', '1 idle', '1 done', '1 failed', '1 stopped']) {
    expect(await appears(ui, { type: 'Text', text: new RegExp(`^${part}$`) })).toBe(true)
  }
  await ui.unmount()
})

test('a finished agent keeps the time it ran, however long after its last tool call it ended', async ($, on) => {
  const list = [{ ...RUNNING, startTime: NOW - 20_000 }]
  let now = NOW - 19_000
  engine(on as Stub, list, { now: () => now })
  ;(on as Stub)('turn.complete', () => ({ text: '' }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'Read', file_path: '/x', agentId: 'a1' } as never)
  now = NOW
  await ($ as any).turn.complete({ answer: '', durationMs: 5, isAborted: false, turnId: 't', agentId: 'a1', reason: 'answer' })
  list[0] = { ...list[0]!, status: 'completed' }
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await appears(ui, { type: 'Text', text: /^20s$/ })).toBe(true)
  await ui.unmount()
})

test("the engine's own plumbing stays out of the tool feed", async ($, on) => {
  engine(on as Stub, [RUNNING])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  await $.tool.call({ tool: 'mcp__ccd_turn__update_plan' } as never)
  await $.tool.call({ tool: 'SubagentHandback' } as never)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await appears(ui, { type: 'Text', text: /^Bash$/ })).toBe(true)
  expect((await ui.find({ type: 'Text', text: /update_plan/ })) === undefined).toBe(true)
  expect((await ui.find({ type: 'Text', text: /SubagentHandback/ })) === undefined).toBe(true)
  await ui.unmount()
})

test('a past chat opens from the list and replays', async ($, on) => {
  engine(on as Stub, [])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tab-chats' })
  expect(await appears(ui, { type: 'Button', key: 'replay-s1' })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^Fixture swarm chat$/ })).toBe(true)
  // Every chat is listed; the filter narrows the list to chats that ran agents.
  expect(await appears(ui, { type: 'Text', text: /^Solo chat without agents$/ })).toBe(true)
  await ui.press({ key: 'swarms-only' })
  expect(await gone(ui, { type: 'Text', text: /^Solo chat without agents$/ })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^Fixture swarm chat$/ })).toBe(true)

  await ui.press({ key: 'replay-s1' })
  expect(await appears(ui, { type: 'Button', key: 'replay-toggle' })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^Fixture swarm chat$/ })).toBe(true)
  expect(await appears(ui, { type: 'Svg' })).toBe(true)

  // Stepping and pausing must leave the view standing.
  await ui.press({ key: 'replay-toggle' })
  await ui.press({ key: 'replay-fwd-10' })
  await ui.press({ key: 'replay-next-agent' })
  await ui.press({ key: 'replay-speed' })
  expect(await appears(ui, { type: 'Button', key: 'replay-speed' })).toBe(true)

  await ui.press({ key: 'replay-back' })
  expect(await appears(ui, { type: 'Button', key: 'replay-s1' })).toBe(true)
  await ui.unmount()
})

test('chats from Codex and from another machine are listed, and narrow by tool and machine', async ($, on) => {
  engine(on as Stub, [])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tab-chats' })
  expect(await appears(ui, { type: 'Text', text: /^Codex fixture chat$/ })).toBe(true)
  // The Codex chat says which tool and which machine it ran on.
  expect(await appears(ui, { type: 'Text', text: /^Codex · pc-box · fixture-project/ })).toBe(true)
  // A machine the last refresh missed is named, with how old its chats are.
  expect(await appears(ui, { type: 'Text', text: /Could not reach pc-box/ })).toBe(true)
  // Newest first, chats fall under day headings and each row keeps only its
  // time; this machine goes unnamed, and an agent count sits beside Replay.
  expect(await appears(ui, { type: 'Text', text: /^Today$/ })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^fixture-project · \d{1,2}:\d{2} [AP]M · 5 tool calls · started 1 chat$/ })).toBe(true)
  expect((await ui.find({ type: 'Text', text: /mac-box ·/ })) === undefined).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^2 agents$/ })).toBe(true)

  await ui.press({ key: 'scope-tool' })
  expect(await appears(ui, { type: 'Button', key: 'scope-tool', label: 'Claude only' })).toBe(true)
  expect(await gone(ui, { type: 'Text', text: /^Codex fixture chat$/ })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^Fixture swarm chat$/ })).toBe(true)

  await ui.press({ key: 'scope-tool' })
  expect(await appears(ui, { type: 'Button', key: 'scope-tool', label: 'Codex only' })).toBe(true)
  expect(await gone(ui, { type: 'Text', text: /^Fixture swarm chat$/ })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^Codex fixture chat$/ })).toBe(true)

  await ui.press({ key: 'scope-tool' })
  await ui.press({ key: 'scope-host' })
  expect(await appears(ui, { type: 'Button', key: 'scope-host', label: 'Only mac-box' })).toBe(true)
  expect(await gone(ui, { type: 'Text', text: /^Codex fixture chat$/ })).toBe(true)

  // The history follows the same choice.
  await ui.press({ key: 'tab-history' })
  expect(await appears(ui, { type: 'Text', text: /^2 chats in 1 folder/ })).toBe(true)
  await ui.press({ key: 'scope-host' })
  expect(await appears(ui, { type: 'Button', key: 'scope-host', label: 'Only pc-box' })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^1 chat in 1 folder/ })).toBe(true)
  await ui.unmount()
})

test('a chat plays together with the chat it started', async ($, on) => {
  engine(on as Stub, [])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tab-chats' })
  expect(await appears(ui, { type: 'Text', text: /started 1 chat/ })).toBe(true)
  await ui.press({ key: 'replay-s1' })
  expect(await appears(ui, { type: 'Button', key: 'replay-family' })).toBe(true)
  // The started chat is listed and can be opened on its own.
  expect(await appears(ui, { type: 'Button', key: 'open-s3' })).toBe(true)

  await ui.press({ key: 'replay-family' })
  expect(await appears(ui, { type: 'Button', key: 'replay-family', label: 'Play this chat alone' })).toBe(true)
  expect(await appears(ui, { type: 'Svg' })).toBe(true)

  await ui.press({ key: 'open-s3' })
  expect(await appears(ui, { type: 'Text', text: /^Codex fixture chat$/ })).toBe(true)
  expect(await appears(ui, { type: 'Button', key: 'replay-toggle' })).toBe(true)
  await ui.unmount()
})

test("the history view lists a day's chats and opens one", async ($, on) => {
  engine(on as Stub, [])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tab-history' })
  expect(await appears(ui, { type: 'Text', text: /^Chats on / })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^Fixture swarm chat$/ })).toBe(true)
  expect(await appears(ui, { type: 'Svg' })).toBe(true)

  await ui.press({ key: 'history-toggle' })
  await ui.press({ key: 'history-speed' })
  await ui.press({ key: 'history-restart' })
  expect(await appears(ui, { type: 'Button', key: 'history-toggle' })).toBe(true)

  await ui.press({ key: 'tab-live' })
  expect(await appears(ui, { type: 'Text', text: /No agents/ })).toBe(true)
  await ui.unmount()
})

const pause = (ms: number) => new Promise<void>(done => setTimeout(() => done(), ms))

test('the pane opens by itself as a chat starts, and only once', async ($, on) => {
  engine(on as Stub, [])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  for (let i = 0; i < 100 && opens === 0; i++) await pause(5)
  expect(opens).toBe(1)
  // A reload starts the session again: a pane the person closed stays shut.
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await pause(40)
  expect(opens).toBe(1)
})

test('set to command, the pane waits to be asked for', { options: { open: 'command' } }, async ($, on) => {
  engine(on as Stub, [])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await pause(40)
  expect(opens).toBe(0)
})

test('a replay shows where its tool calls went, folder by folder', async ($, on) => {
  engine(on as Stub, [])
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tab-chats' })
  expect(await appears(ui, { type: 'Button', key: 'replay-s1' })).toBe(true)
  await ui.press({ key: 'replay-s1' })
  // Starting an agent is no action; the chat's own folder goes by its name.
  expect(await appears(ui, { type: 'Text', text: /src\/billing 2 · logs 1 · fixture-project 1/ })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /^━ edit$/ })).toBe(true)
  expect(await appears(ui, { type: 'Svg' })).toBe(true)
  await ui.unmount()
})

test('live tool calls land in their folders, and a call to another agent is told apart', async ($, on) => {
  engine(on as Stub, [])
  await $.session.start({ cwd: '/work/app', surface: 'desktop', isInteractive: true })
  await $.tool.call({ tool: 'Read', file_path: '/work/app/src/ui/panel.ts' })
  await $.tool.call({ tool: 'Bash', command: 'cd /work/app && codex exec "port the handler"' })
  await $.tool.call({ tool: 'Bash', command: 'npm test' })
  // Housekeeping with an agent's CLI starts no agent.
  await $.tool.call({ tool: 'Bash', command: 'claude plugin validate .' })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  // Each place is a tile of its own, the call to another agent first.
  expect(await appears(ui, { type: 'Text', text: 'Where the tool calls went' })).toBe(true)
  for (const name of ['Codex CLI', 'app', 'src/ui']) {
    expect(await appears(ui, { type: 'Text', text: new RegExp(`^${name.replace('/', '\\/')}$`) })).toBe(true)
  }
  // And each call is an action of its own, with where it went.
  expect(await appears(ui, { type: 'Text', text: '→ Codex CLI' })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: '→ src/ui' })).toBe(true)

  // The swarm picture is an image: a new one on every call made the pane
  // flicker, so more calls must leave it exactly as it was.
  const before = (await ui.find({ type: 'Svg' })) as { props: { source?: string } } | undefined
  expect(typeof before?.props.source).toBe('string')
  await $.tool.call({ tool: 'Read', file_path: '/work/app/README.md' })
  await $.tool.call({ tool: 'Grep', pattern: 'x', path: '/work/app/src' })
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(await appears(ui, { type: 'Text', text: '→ src' })).toBe(true)
  const after = (await ui.find({ type: 'Svg' })) as { props: { source?: string } } | undefined
  expect(after?.props.source).toBe(before?.props.source)
  await ui.unmount()
})

for (const [name, index, wants] of [
  ['a full refresh follows a replay when the list has none of its version behind it', { partial: true }, true],
  ['a full refresh follows a replay when the list is old', { generatedAt: NOW - 3_600_000 }, true],
  ['a replay over a fresh list asks for no full refresh', {}, false],
] as const) {
  test(name, async ($, on) => {
    const runs: string[][] = []
    engine(on as Stub, [], { sessions: JSON.stringify({ ...JSON.parse(SESSIONS), ...index }), runs })
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    await $.command.run({ command: 'swarm', args: 'replay' } as unknown as Parameters<typeof $.command.run>[0])
    expect(await appears(ui, { type: 'Button', key: 'replay-toggle' })).toBe(true)
    for (let i = 0; i < 60 && runs.length < 2; i++) await new Promise<void>(done => setTimeout(() => done(), 5))
    expect(runs[0]).toEqual(['--session', 'live-session'])
    expect(runs.slice(1, 2)).toEqual(wants ? [[]] : [])
    await ui.unmount()
  })
}

test('chats says what the last refresh could not read, and what is still to come', async ($, on) => {
  const missed = '2 chats or folders failed'
  const hosts = [
    { name: 'here', ok: true },
    { name: 'far', via: 'far', ok: true, late: 40 },
  ]
  engine(on as Stub, [], { sessions: JSON.stringify({ ...JSON.parse(SESSIONS), missed, hosts }) })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tab-chats' })
  expect(await appears(ui, { type: 'Text', text: /40 chats from far still to come/ })).toBe(true)
  expect(await appears(ui, { type: 'Text', text: /Not everything could be read: 2 chats or folders failed/ })).toBe(true)
  await ui.unmount()
})

test('replays that could not be removed are owned up to', async ($, on) => {
  const kept = '2 replays of chats no longer found were kept: could not read /x'
  engine(on as Stub, [], { sessions: JSON.stringify({ ...JSON.parse(SESSIONS), kept }) })
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'tab-chats' })
  expect(await appears(ui, { type: 'Text', text: /2 replays of chats no longer found were kept/ })).toBe(true)
  await ui.unmount()
})

test('an empty session says so', async ($, on) => {
  on('clock.now', () => ({ value: NOW }))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await appears(ui, { type: 'Text', text: /No agents/ })).toBe(true)
  await ui.unmount()
})

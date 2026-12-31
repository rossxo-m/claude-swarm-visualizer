import { expect, test } from 'claude-code/testing'

import { flowFromRows, flowSentence, flowSvg, sideChips } from '../hooks/flow'
import type { FlowItem } from '../hooks/flow'
import { addFlow, ioOfPrompt, ioOfTool } from '../hooks/register'

declare function setTimeout(run: () => void, ms: number): unknown

const NOW = 1_795_000_000_000

test('a message typed while the chat works waits in the queue; a peer is a chat', async () => {
  expect(ioOfPrompt('fix the tests', 'composer', false)).toEqual({ way: 0, kind: 'prompt', label: 'fix the tests' })
  expect(ioOfPrompt('and the docs too', 'composer', true)).toEqual({
    way: 0,
    kind: 'queued',
    label: 'and the docs too',
    isWaiting: true,
  })
  const peer = 'Another Claude session sent a message:\n<cross-session-message from="uds:/x" from-name="Release coordinator">hi'
  expect(ioOfPrompt(peer, 'peer', false)).toEqual({ way: 0, kind: 'chat', label: 'Release coordinator' })
  // A background notice is neither a person's message nor a chat's.
  expect(ioOfPrompt('done', 'task-notification', false)).toBe(undefined)
})

test('tool calls read and write documents and files, and start or propose chats', async () => {
  expect(ioOfTool('Read', { file_path: '/w/docs/plan.md' })).toEqual({ way: 0, kind: 'doc', label: 'plan.md' })
  expect(ioOfTool('Edit', { file_path: '/w/src/app.ts' })).toEqual({ way: 1, kind: 'file', label: 'app.ts' })
  expect(ioOfTool('mcp__ccd_session__start_session', { title: 'Fix CI', initiation: 'own_initiative' })).toEqual({
    way: 1,
    kind: 'proposal',
    label: 'Fix CI',
    isWaiting: true,
  })
  expect(ioOfTool('mcp__ccd_session__start_session', { title: 'Fix CI', initiation: 'user_asked' })?.kind).toBe('chat')
  expect(ioOfTool('SendMessage', { to: 'local_abc', message: 'x' })?.kind).toBe('chat')
  // A message to a subagent by name is the agent graph's, not another chat.
  expect(ioOfTool('SendMessage', { to: 'researcher', message: 'x' })).toBe(undefined)
  expect(ioOfTool('Bash', { command: 'ls' })).toBe(undefined)
})

test('a file seen again counts up, and what waits outlives the trimming', async () => {
  let list = addFlow([], { at: 1, way: 0, kind: 'queued', label: 'wait for me', isWaiting: true })
  list = addFlow(list, { at: 2, way: 0, kind: 'doc', label: 'plan.md' })
  list = addFlow(list, { at: 3, way: 0, kind: 'doc', label: 'plan.md' })
  expect(list.length).toBe(2)
  expect(list[1]!.n).toBe(2)
  for (let i = 0; i < 200; i++) list = addFlow(list, { at: 10 + i, way: 1, kind: 'file', label: `f${i}.ts` })
  expect(list.length).toBe(120)
  expect(list.some(x => x.isWaiting && x.label === 'wait for me')).toBe(true)
})

test('the strip puts what waits first, counts code files, and the spark thinks only while working', async () => {
  const items: FlowItem[] = [
    { at: 1, way: 0, kind: 'prompt', label: 'Build the strip', n: 1 },
    { at: 2, way: 0, kind: 'doc', label: 'spec.md', n: 3 },
    { at: 3, way: 0, kind: 'file', label: 'a.ts', n: 1 },
    { at: 4, way: 0, kind: 'file', label: 'b.ts', n: 1 },
    { at: 5, way: 0, kind: 'queued', label: 'also queued', n: 1, isWaiting: true },
    { at: 6, way: 1, kind: 'proposal', label: 'Follow-up', n: 1, isWaiting: true },
  ]
  const left = sideChips(items, 0, 5)
  expect(left[0]!.kind).toBe('queued')
  expect(left[left.length - 1]!.label).toBe('2 code files')
  const thinking = flowSvg(items, { width: 600, isThinking: true })
  expect(thinking.includes('class="sw"')).toBe(true)
  expect(thinking.includes('stroke-dasharray="4 3"')).toBe(true)
  expect(thinking.includes('Waits to start')).toBe(true)
  expect(thinking.includes('prefers-reduced-motion')).toBe(true)
  expect(flowSvg(items, { width: 600, isThinking: false }).includes('class="sw"')).toBe(false)
  // A Codex chat keeps its coordinator mark: no spark.
  expect(flowSvg(items, { width: 600, isThinking: true, tool: 'codex' }).includes('class="sw"')).toBe(false)
  // Antigravity and Cursor chats carry their own mark and colour.
  const agy = flowSvg(items, { width: 600, isThinking: true, tool: 'antigravity' })
  expect(agy.includes('class="sw"')).toBe(false)
  expect(agy.includes('M0-.72.72 0 0 .72-.72 0Z')).toBe(true)
  expect(agy.includes('#60a5fa')).toBe(true)
  expect(flowSentence(items)).toBe('In: 1 prompt, 1 queued message, 3 documents, 2 files. Out: 1 proposed chat')
})

test('a replay shows only what had flowed by the playhead', async () => {
  const rows: [number, number, string, string, number?][] = [
    [0, 0, 'prompt', 'Start', 1],
    [5000, 1, 'doc', 'report.md', 2],
    [9000, 0, 'bogus', 'ignored', 1],
  ]
  expect(flowFromRows(rows, 1000).length).toBe(1)
  expect(flowFromRows(rows).length).toBe(2)
  expect(flowFromRows(rows)[1]!.n).toBe(2)
})

type Stub = (event: string, hook: (...a: any[]) => unknown) => void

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

test('the live pane shows what came in and went out', async ($, on) => {
  const stub = on as Stub
  stub('command.register', () => ({ value: { command: 'swarm' } }))
  stub('ui.open', () => ({ value: { isPlaced: true } }))
  stub('agent.list', () => ({ value: [] }))
  stub('clock.every', () => ({ value: undefined }))
  stub('clock.now', () => ({ value: NOW }))
  stub('session.id', () => ({ value: 'live-session' }))
  stub('env.get', () => ({ value: '/home/test' }))
  stub('fs.exists', () => ({ value: false }))
  stub('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  stub('tool.call', () => ({ result: {} }))
  await $.session.start({ cwd: '/work', surface: 'desktop', isInteractive: true })
  // Typed loosely: the union of every tool's input is too deep for tsc here.
  const call = $.tool.call as unknown as (e: object) => Promise<unknown>
  await call({ tool: 'Read', file_path: '/work/docs/brief.md' })
  await call({ tool: 'Write', file_path: '/work/out/report.html', content: 'x' })

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  let found = false
  for (let i = 0; i < 100 && !found; i++) {
    found = (await ui.find({ type: 'Text', text: 'In and out' })) !== undefined
    if (!found) await new Promise<void>(done => setTimeout(() => done(), 5))
  }
  expect(found).toBe(true)
  const pictures = (await ui.findAll({ type: 'Svg' })) as { props: { source?: string; alt?: string } }[]
  const strip = pictures.find(p => p.props.source?.includes('>IN</text>'))
  expect(strip?.props.alt).toBe('In: 1 document. Out: 1 document')
  expect(strip?.props.source?.includes('brief.md')).toBe(true)
  expect(strip?.props.source?.includes('report.html')).toBe(true)
  await ui.unmount()
})

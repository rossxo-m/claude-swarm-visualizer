import { expect, test } from 'claude-code/testing'

import {
  controlCenterBase,
  notePaneDrawn,
  reportSelection,
  resetBridge,
  selectionBody,
  sidebarUrl,
  sidebarUrlFor,
} from '../hooks/bridge'
import type { BridgeEngine } from '../hooks/bridge'

const ID = '11111111-2222-4333-8444-555555555555'
const FILE = '/Users/x/.controlcenter/swarm/selection.json'

test('the selection file carries an id and a time, nothing else', async () => {
  expect(JSON.parse(selectionBody(ID, 1_795_000_000_123.6) ?? '{}')).toEqual({
    v: 1,
    harness: 'claude',
    sessionId: ID,
    at: 1_795_000_000_124,
    by: 'claude-mod',
  })
  // An id the reader would refuse is never written.
  expect(selectionBody('../../etc/passwd', 1)).toBe(undefined)
  expect(selectionBody('', 1)).toBe(undefined)
  expect(selectionBody('a b', 1)).toBe(undefined)
  expect(selectionBody(ID, Number.NaN)).toBe(undefined)
  expect(selectionBody(ID, 0)).toBe(undefined)
})

test('the address is a loopback origin, or the bridge is off', async () => {
  expect(controlCenterBase(undefined)).toBe(undefined)
  expect(controlCenterBase('')).toBe(undefined)
  expect(controlCenterBase(42)).toBe(undefined)
  expect(controlCenterBase('http://localhost:3331/')).toBe('http://localhost:3331')
  // The desktop app links only http://localhost (or https): the same machine, written that way.
  expect(controlCenterBase('http://127.0.0.1:3331')).toBe('http://localhost:3331')
  expect(controlCenterBase('HTTPS://[::1]:3200')).toBe('https://localhost:3200')
  expect(controlCenterBase('http://127.0.0.1')).toBe('http://localhost')
  expect(controlCenterBase('off')).toBe(undefined)
  expect(controlCenterBase('OFF')).toBe(undefined)
  // Not loopback, or carrying a path, a user or a query: refused, never linked.
  expect(controlCenterBase('https://example.com')).toBe(undefined)
  expect(controlCenterBase('http://127.0.0.1:3200/cockpit')).toBe(undefined)
  expect(controlCenterBase('http://user@127.0.0.1:3200')).toBe(undefined)
  expect(controlCenterBase('http://127.0.0.1.example.com')).toBe(undefined)
  expect(controlCenterBase('http://127.0.0.1:3200?x=1')).toBe(undefined)

  expect(sidebarUrl('http://localhost:3200', ID)).toBe(`http://localhost:3200/swarm?session=${ID}`)
  expect(sidebarUrl('http://localhost:3200')).toBe('http://localhost:3200/swarm')
  expect(sidebarUrl('http://localhost:3200', 'a&b=c')).toBe('http://localhost:3200/swarm')
  expect(sidebarUrl(undefined, ID)).toBe(undefined)
})

type Machine = BridgeEngine & {
  at: { now: number; id: string; home: string | undefined }
  files: Map<string, string>
  written: { path: string; text: string }[]
}

/** A stand-in for the machine: a clock, a home, a session id and a few files. */
function machine(paths: string[], home: string | undefined = '/Users/x'): Machine {
  const at = { now: 1_795_000_000_000, id: ID, home }
  const files = new Map<string, string>(paths.map(p => [p, '']))
  const written: { path: string; text: string }[] = []
  return {
    at,
    files,
    written,
    env: { get: async name => (name === 'HOME' ? at.home : undefined) },
    fs: {
      exists: async path => files.has(path),
      read: async path => files.get(path) ?? '',
      write: async (path, text) => {
        files.set(path, text)
        written.push({ path, text })
      },
    },
    clock: { now: async () => at.now },
    session: { id: async () => at.id },
  }
}

test('a selection is written where ControlCenter keeps its state, and only there', async () => {
  resetBridge()
  const m = machine(['/Users/x/.controlcenter'])

  expect(await reportSelection(m)).toBe(true)
  expect(m.written.length).toBe(1)
  expect(m.written[0]?.path).toBe(FILE)
  expect(JSON.parse(m.written[0]?.text ?? '{}')).toEqual({
    v: 1,
    harness: 'claude',
    sessionId: ID,
    at: m.at.now,
    by: 'claude-mod',
  })

  // The same session a moment later is not written again.
  m.at.now += 5_000
  expect(await reportSelection(m)).toBe(false)
  expect(m.written.length).toBe(1)
  // Unless it is forced, or enough time has passed.
  expect(await reportSelection(m, true)).toBe(true)
  m.at.now += 25_000
  expect(await reportSelection(m)).toBe(true)
  expect(m.written.length).toBe(3)

  // Another session wrote in between: this one says so again at once.
  m.files.set(FILE, selectionBody('other-session', m.at.now) ?? '')
  m.at.now += 1_000
  expect(await reportSelection(m)).toBe(true)
  expect(JSON.parse(m.written[3]?.text ?? '{}').sessionId).toBe(ID)

  // A half-written file is replaced, not trusted.
  m.files.set(FILE, '{"v":1,"sess')
  expect(await reportSelection(m)).toBe(true)
  expect(m.written.length).toBe(5)
})

test('no ControlCenter on the machine, or no home: nothing is written', async () => {
  resetBridge()
  const bare = machine([])
  expect(await reportSelection(bare)).toBe(false)
  expect(await reportSelection(bare, true)).toBe(false)
  expect(bare.written.length).toBe(0)

  resetBridge()
  const homeless = machine(['/.controlcenter'], undefined)
  expect(await reportSelection(homeless, true)).toBe(false)
  expect(homeless.written.length).toBe(0)
})

test('a write that fails, or an engine that cannot answer, leaves the pane alone', async () => {
  resetBridge()
  const m = machine(['/Users/x/.controlcenter'])
  m.fs.write = async () => {
    throw new Error('read-only file system')
  }
  expect(await reportSelection(m)).toBe(false)

  resetBridge()
  const mute = machine(['/Users/x/.controlcenter'])
  mute.session.id = async () => {
    throw new Error('no session')
  }
  expect(await reportSelection(mute)).toBe(false)
  expect(await notePaneDrawn(mute, 'dock')).toBe(false)
  // The link still opens the sidebar, on whatever is selected there.
  expect(await sidebarUrlFor(mute, 'http://localhost:3200')).toBe('http://localhost:3200/swarm')
  expect(await sidebarUrlFor(machine([]), 'http://localhost:3200')).toBe(`http://localhost:3200/swarm?session=${ID}`)
})

test('a pane that comes back into view reports its session; one drawn steadily does not', async () => {
  resetBridge()
  const m = machine(['/Users/x/.controlcenter'])

  // First drawn: it is in view.
  expect(await notePaneDrawn(m, 'dock')).toBe(true)
  // Redrawn every second while it stays in view: no further writes.
  for (let i = 0; i < 30; i++) {
    m.at.now += 1_000
    expect(await notePaneDrawn(m, 'dock')).toBe(false)
  }
  expect(m.written.length).toBe(1)

  // Minimized: a widget is not the session in front.
  m.at.now += 60_000
  expect(await notePaneDrawn(m, 'widget')).toBe(false)
  m.at.now += 1_000
  expect(await notePaneDrawn(m, 'widget')).toBe(false)
  // Restored from the widget: back in view.
  m.at.now += 1_000
  expect(await notePaneDrawn(m, 'dock')).toBe(true)

  // Undrawn for a while (another session was on screen), then drawn again.
  m.at.now += 90_000
  expect(await notePaneDrawn(m, 'inline')).toBe(true)
  expect(m.written.length).toBe(3)
})

// The wiring, through the engine: a surface joining the session, a prompt
// typed by the person and the pane being drawn each report the session; a
// prompt from another chat does not; `off` writes nothing and draws no link.

type Stub = (event: string, hook: (...a: any[]) => unknown) => void

function engine(on: Stub, written: string[]) {
  let now = 1_795_000_000_000
  on('command.register', () => ({ value: { command: 'swarm' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('agent.list', () => ({ value: [] }))
  on('clock.every', () => ({ value: undefined }))
  on('clock.now', () => ({ value: (now += 30_000) }))
  on('session.id', () => ({ value: ID }))
  on('env.get', (_: unknown, e: { name: string }) => ({ value: e.name === 'HOME' ? '/Users/x' : undefined }))
  // On Windows the engine hands paths back with backslashes (and may add a drive).
  const tail = (p: string, want: string) => p.replace(/\\/g, '/').endsWith(want)
  on('fs.exists', (_: unknown, e: { path: string }) => ({ value: tail(e.path, '/Users/x/.controlcenter') }))
  on('fs.read', () => ({ value: '' }))
  on('fs.write', (_: unknown, e: { path: string; text: string }) => {
    if (tail(e.path, FILE)) written.push(e.text)
    return { value: undefined }
  })
  on('process.run', () => ({ value: { exitCode: 0, stdout: '{}', stderr: '' } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('session.attach', (_: unknown, e: { clientId: string }) => ({ clientId: e.clientId }))
  on('prompt.submit', (_: unknown, e: { text: string }) => ({ text: e.text }))
}

declare function setTimeout(run: () => void, ms: number): unknown

/** The bridge writes beside the hook, not inside it: give it a moment. */
async function settles(written: string[], n: number): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    if (written.length >= n) return true
    await new Promise<void>(done => setTimeout(() => done(), 5))
  }
  return false
}

const PANE = { plugin: 'swarm-visualizer', component: 'Pane', requestId: 'swarm', props: { id: 'swarm', title: 'Swarm' } } as const

test('an opted-in bridge reports the foreground session', { options: { controlCenter: 'http://localhost:3200' } }, async ($, on) => {
  resetBridge()
  const written: string[] = []
  engine(on, written)

  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  expect(await settles(written, 1)).toBe(true)
  expect(JSON.parse(written[0] ?? '{}').sessionId).toBe(ID)

  await $.prompt.submit({ text: 'fix the tests', origin: { kind: 'composer' } } as never)
  expect(await settles(written, 2)).toBe(true)

  // Another chat's message is not the person looking at this one.
  await $.prompt.submit({ text: 'hi', origin: { kind: 'peer' } } as never)
  await new Promise<void>(done => setTimeout(() => done(), 40))
  expect(written.length).toBe(2)

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' } as never)
  expect(await settles(written, 3)).toBe(true)
  const link = (await ui.find({ type: 'Link' })) as { props: { href?: string; label?: string } } | undefined
  expect(link?.props.label).toBe('Open in ControlCenter')
  expect(link?.props.href).toBe(`http://localhost:3200/swarm?session=${ID}`)
  await ui.unmount()
})

test('by default the mod writes nothing and draws no link', async ($, on) => {
  resetBridge()
  const written: string[] = []
  engine(on, written)

  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await $.prompt.submit({ text: 'fix the tests', origin: { kind: 'composer' } } as never)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' } as never)
  await new Promise<void>(done => setTimeout(() => done(), 40))
  expect(written.length).toBe(0)
  expect(await ui.find({ type: 'Link' })).toBe(undefined)
  await ui.unmount()
})

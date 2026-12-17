// The bridge to ControlCenter. ControlCenter draws the swarm for every tool
// (Claude Code, Codex, Antigravity, Cursor) in one view; this mod tells it
// which Claude session is in front of the person, by writing one small file
// that ControlCenter's sidecar reads while a viewer is open:
//
//   ~/.controlcenter/swarm/selection.json
//   { "v": 1, "harness": "claude", "sessionId": "<id>", "at": <epoch ms>, "by": "claude-mod" }
//
// A file, not a call: the sidecar's secret must not be handed to a plugin, and
// the sidecar refuses every write while it observes. The file carries an id
// and a time, nothing else. On a machine with no ~/.controlcenter nothing is
// written, and with the address set to `off` the bridge does nothing at all.

/**
 * The little of `$` the bridge uses. A hook's `$` satisfies it; so does a
 * plain object in a test.
 */
export type BridgeEngine = {
  env: { get: (name: string) => Promise<string | undefined> }
  fs: {
    exists: (path: string) => Promise<boolean>
    read: (path: string) => Promise<string>
    write: (path: string, text: string) => Promise<unknown>
  }
  clock: { now: () => Promise<number> }
  session: { id: () => Promise<string> }
}

/** The same session is not written again sooner than this. */
const REPEAT_MS = 20_000
/** A pane undrawn this long, then drawn, has come back into view. */
const BACK_AFTER_MS = 4_000

const ID_RE = /^[A-Za-z0-9_-]{1,200}$/
const LOOPBACK_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i

/** The file's whole content, or undefined for an id or a time the reader would refuse. */
export function selectionBody(sessionId: string, at: number): string | undefined {
  if (!ID_RE.test(sessionId) || !Number.isFinite(at) || at <= 0) return undefined
  return JSON.stringify({ v: 1, harness: 'claude', sessionId, at: Math.round(at), by: 'claude-mod' })
}

/**
 * The address as the bridge will use it: a loopback http(s) origin, or
 * undefined (off, or not loopback). The host is always written `localhost`:
 * the desktop app makes a link of `http://localhost` and of nothing else that
 * is not https, and 127.0.0.1 and [::1] are the same machine.
 */
export function controlCenterBase(option: unknown): string | undefined {
  if (typeof option !== 'string') return undefined
  const raw = option.trim().replace(/\/+$/, '')
  const m = LOOPBACK_RE.exec(raw)
  if (m === null) return undefined
  return `${raw.slice(0, raw.indexOf('://')).toLowerCase()}://localhost${m[2] ?? ''}`
}

/** ControlCenter's sidebar route, opened on one session (or on none, when the id is not known). */
export function sidebarUrl(base: string | undefined, sessionId?: string): string | undefined {
  if (!base) return undefined
  return `${base}/swarm${sessionId && ID_RE.test(sessionId) ? `?session=${sessionId}` : ''}`
}

let home: string | undefined
let shownAt = 0
let shownSeat = ''

/** For tests: a reload starts these over, and so must a test. */
export function resetBridge(): void {
  home = undefined
  shownAt = 0
  shownSeat = ''
}

async function selectionFile($: BridgeEngine): Promise<string | undefined> {
  if (home === undefined) home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? ''
  if (home === '') return undefined
  // ControlCenter keeps its state here. Where it is absent there is no reader.
  if (!(await $.fs.exists(`${home}/.controlcenter`))) return undefined
  return `${home}/.controlcenter/swarm/selection.json`
}

/**
 * Says this session is the one in front of the person. Resolves true when the
 * file was written. Never throws: a bridge that cannot write changes nothing
 * about the pane.
 */
export async function reportSelection($: BridgeEngine, isForced = false): Promise<boolean> {
  try {
    const path = await selectionFile($)
    if (path === undefined) return false
    const now = await $.clock.now()
    const id = await $.session.id()
    if (!isForced && (await $.fs.exists(path))) {
      // Another session may have written since: the file, not this module, says who is selected.
      try {
        const text = await $.fs.read(path)
        const seen = (text.length <= 4096 ? JSON.parse(text) : {}) as { sessionId?: unknown; at?: unknown }
        if (seen.sessionId === id && typeof seen.at === 'number' && now - seen.at < REPEAT_MS) return false
      } catch {
        // Unreadable or half-written: write it afresh.
      }
    }
    const body = selectionBody(id, now)
    if (body === undefined) return false
    await $.fs.write(path, body)
    return true
  } catch {
    return false
  }
}

/**
 * Called as the pane is drawn. A pane drawn again after it sat undrawn, or
 * taken out of its minimized form, has come back into view: that is the
 * person switching to this session.
 */
export async function notePaneDrawn($: BridgeEngine, seat: string): Promise<boolean> {
  try {
    const now = await $.clock.now()
    const isBack = seat !== 'widget' && (shownSeat === 'widget' || now - shownAt > BACK_AFTER_MS)
    shownAt = now
    shownSeat = seat
    return isBack ? await reportSelection($) : false
  } catch {
    return false
  }
}

/** The sidebar route for this session. Never throws: with no id it opens on whatever is selected. */
export async function sidebarUrlFor($: BridgeEngine, base: string | undefined): Promise<string | undefined> {
  let id: string | undefined
  try {
    id = await $.session.id()
  } catch {
    id = undefined
  }
  return sidebarUrl(base, id)
}

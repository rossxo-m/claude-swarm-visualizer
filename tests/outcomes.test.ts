import { expect, test } from 'claude-code/testing'

import { prepare } from '../hooks/data'
import type { Replay, ReplayAgent } from '../hooks/data'
import { glyphOf, iconOf, liveGraphHeight, liveRows, swarmSvg, tallyOf, tallyWords, wordOf } from '../hooks/graph'
import type { SwarmNode } from '../hooks/graph'
import { replayStageSvg } from '../hooks/stage'

const RED = '#ef4444'

const node = (id: string, status: string): SwarmNode => ({ id, label: id, kind: 'reviewer', status })

const live = (nodes: SwarmNode[], width = 456) => swarmSvg(nodes, { width, height: liveGraphHeight(nodes, width) })

/** A chat of agents that each run from second `i` to `end`, ended as told. */
function chat(ends: (string | undefined)[], end = 60_000): Replay {
  const agent = (i: number, status?: string): ReplayAgent => ({
    id: `a${i}`, parent: i === 0 ? -1 : 0, type: i === 0 ? 'main' : 'worker', desc: `Agent ${i}`, model: 'm',
    start: i * 1000, end: i === 0 ? 90_000 : end, tools: 0, out: 0, ctx: 0, ...(status ? { status } : {}),
  })
  return {
    id: 'c', title: 'c', project: 'p', cwd: '/', start: 0, end: 90_000, totalEvents: 0, events: [], prompts: [0],
    agents: [agent(0), ...ends.map((status, i) => agent(i + 1, status))],
  }
}

const still = (r: Replay, at: 'end' | number) => {
  const p = prepare(r)
  return replayStageSvg({ width: 456, height: 380, p, t: at === 'end' ? p.duration : at, isPlaying: false, rate: 1000 })
}

/** The classes on the agents' own groups. */
const groups = (svg: string) => [...svg.matchAll(/<g class="((?:on |o |a )?t\d+[^"]*)"/g)].map(m => m[1]!)

test('a replay says how each agent ended, and never Done without word of it', async () => {
  const svg = still(chat(['failed', 'killed', 'interrupted', 'completed', 'unknown', undefined]), 'end')
  const words = [...svg.matchAll(/>(\w+) · worker</g)].map(m => m[1])
  expect(words).toEqual(['Failed', 'Stopped', 'Interrupted', 'Done', 'Unknown', 'Unknown'])
  expect(groups(svg)).toEqual(['t1 fl', 't1 fl', 't1 ir', 't1', 't1', 't1'])
})

test('paused before they end, agents look like the running agents they are', async () => {
  const svg = still(chat(['failed', 'interrupted', 'completed']), 5000)
  expect([...svg.matchAll(/>(\w+) · worker</g)].map(m => m[1])).toEqual(['Running', 'Running', 'Running'])
  expect(groups(svg)).toEqual(['on t1', 'on t1', 'on t1'])
})

test("a crowd's groups count failures apart from what is done", async () => {
  const svg = still(chat(Array.from({ length: 20 }, (_, i) => (i < 3 ? 'failed' : i < 5 ? 'killed' : i < 6 ? 'unknown' : 'completed'))), 'end')
  expect(svg.includes('>14 done · 1 unknown<')).toBe(true)
  expect(svg.includes(' · 3 failed · 2 stopped<')).toBe(true)
})

test("a chat that ended in another's replay is not counted as done", async () => {
  const svg = still(chat(Array.from({ length: 20 }, () => 'ended')), 'end')
  expect(svg.includes('>20 ended<')).toBe(true)
  expect(/\d done/.test(svg)).toBe(false)
})

test('every state has a word and a mark of its own, and falls in one count', async () => {
  const states = ['running', 'pending', 'idle', 'failed', 'killed', 'completed', 'ended', 'no-such-state']
  expect(new Set(states.map(wordOf)).size).toBe(states.length)
  expect(new Set(states.map(glyphOf)).size).toBe(states.length)
  const n = tallyOf(states.map(status => ({ status })))
  expect(Object.values(n)).toEqual([1, 1, 1, 1, 1, 1, 1, 1])
  expect(tallyWords({ ...n, idle: 0, done: 0, ended: 0 }, ['done'])).toBe('1 running · 1 waiting · 1 failed · 1 stopped · 0 done · 1 unknown')
})

test('a reviewer is not drawn with a tick', async () => {
  // The old mark: one stroke down and up, with no curve in it.
  expect(/[QACa]/.test(iconOf('reviewer'))).toBe(true)
})

test('rows too tight for a line of words still show each state by a mark', async () => {
  const nodes = [...Array.from({ length: 22 }, (_, i) => node(`run-${i}`, 'running')), node('broke', 'failed'), node('rests', 'idle')]
  const svg = live(nodes)
  expect(svg.includes('Running ·')).toBe(false)
  expect(new RegExp(`${RED}">✕</tspan> <tspan>broke<`).test(svg)).toBe(true)
  expect(/">◐<\/tspan> <tspan>rests</.test(svg)).toBe(true)
  expect(svg.split('">●</tspan> <tspan>run-').length - 1).toBe(22)
})

test('an idle agent keeps a full row, and is never gathered with the finished', async () => {
  const rows = liveRows([...Array.from({ length: 50 }, (_, i) => node(`done-${i}`, 'completed')), node('rests', 'idle'), node('lost', 'unknown')])
  expect(rows.map(r => r.label)).toEqual(['50 agents done', 'rests', 'lost'])
  expect(rows[1]!.isQuiet === true).toBe(false)
  expect(live([node('rests', 'idle')]).includes('>Idle · reviewer<')).toBe(true)
})

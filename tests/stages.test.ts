import { expect, test } from 'claude-code/testing'

import { clip, stripUrls } from '../hooks/format'
import { ROWS_MAX, liveGraphHeight, liveRows, stageOf, swarmSvg } from '../hooks/graph'
import type { SwarmNode } from '../hooks/graph'
import { whereOf } from '../hooks/places'
import { ioOfPrompt, ioOfTool } from '../hooks/register'

const agent = (id: string, status = 'completed', start?: number): SwarmNode => ({
  id,
  label: id,
  kind: 'reviewer',
  status,
  ...(start !== undefined ? { start } : {}),
})

/** A workflow agent labelled the way a script labels it: `stage:name`. */
const wf = (stage: string, name: string, status = 'completed', run = 'wf_run1', runName?: string): SwarmNode => ({
  id: `${run}-${stage}-${name}`,
  label: stage ? `${stage}:${name}` : name,
  kind: 'workflow',
  status,
  run,
  stage,
  ...(runName ? { runName } : {}),
})

const many = (stage: string, count: number, status = 'completed', run = 'wf_run1') =>
  Array.from({ length: count }, (_, i) => wf(stage, `item-${i}`, status, run))

const labels = (rows: readonly SwarmNode[]) => rows.map(r => r.label)

test('a stage is the label before its colon, and nothing else is', async () => {
  expect(stageOf('refute:scope-cap [opus]')).toBe('refute')
  expect(stageOf('gap:loot-nav')).toBe('gap')
  expect(stageOf('Review the diff')).toBe('')
  expect(stageOf('Note: check the diff')).toBe('')
  expect(stageOf('https://example.com')).toBe('')
})

test('a workflow draws as a row of its own, its stages under it, each with its agents', async () => {
  const nodes = [
    agent('Review M2 Batch 2 diff'),
    wf('refute', 'scope-cap'),
    // The name reached this one only: the run's row still takes it.
    wf('gap', 'loot-nav', 'running', 'wf_run1', 'm2-batch2-verify'),
    wf('refute', 'duel-bias', 'running'),
    wf('refute', 'lure-test', 'failed'),
  ]
  const rows = liveRows(nodes)
  expect(labels(rows)).toEqual([
    'Review M2 Batch 2 diff',
    'm2-batch2-verify 1/4',
    'Refute 1/3',
    'scope-cap',
    'Gap 0/1',
    'loot-nav',
    'duel-bias',
    'lure-test',
  ])
  const run = rows[1]!
  expect(run.isRun).toBe(true)
  expect(run.sub).toBe('2 running · 1 failed')
  const refute = rows[2]!
  expect(refute.isStage).toBe(true)
  expect(refute.parent).toBe(run.id)
  expect(rows[4]!.parent).toBe(run.id)
  expect(refute.sub).toBe('1 running · 1 failed')
  expect(labels(rows.filter(r => r.parent === refute.id))).toEqual(['scope-cap', 'duel-bias', 'lure-test'])
  // What runs or failed has a full row; what finished fine, a short quiet one.
  expect(rows.map(r => r.isQuiet === true)).toEqual([true, false, false, true, false, false, false, false])

  const svg = swarmSvg(nodes, { width: 456, height: liveGraphHeight(nodes, 456) })
  expect(svg.includes('>m2-batch2-verify 1/4<')).toBe(true)
  expect(svg.includes('>Refute 1/3<')).toBe(true)
  expect(svg.includes('>duel-bias<')).toBe(true)
  // A short row has no line under its name; a full one does.
  expect(svg.includes('Done · reviewer')).toBe(false)
  expect(svg.includes('Running · workflow')).toBe(true)
})

test('rows run oldest first, workflows and agents mixed by when they started', async () => {
  const rows = liveRows([
    wf('gap', 'late', 'running', 'wf_a', 'second-flow'),
    agent('newest', 'running', 50),
    { ...wf('gap', 'b', 'running', 'wf_b', 'first-flow'), start: 10 },
    agent('oldest', 'running', 1),
    { ...wf('gap', 'a2', 'running', 'wf_a', 'second-flow'), start: 40 },
    { ...wf('gap', 'a1', 'running', 'wf_a', 'second-flow'), start: 20 },
  ])
  // An agent with no start (kept before starts were) stays ahead of the rest.
  expect(labels(rows)).toEqual([
    'second-flow 0/3',
    'Gap 0/3',
    'late',
    'oldest',
    'first-flow 0/1',
    'Gap 0/1',
    'b',
    'a1',
    'a2',
    'newest',
  ])
  // A run's later agents still hang under its own stage.
  expect(rows[7]!.parent).toBe(rows[1]!.id)
})

test('a finished run folds to one row; a finished stage of a live run too, its failures kept', async () => {
  const rows = liveRows([wf('', 'Review the diff'), wf('', 'Later agent', 'running', 'wf_run2')])
  expect(labels(rows)).toEqual(['Workflow 1/1', 'Workflow 0/1', 'Later agent'])
  expect(rows[0]!.fold?.length).toBe(1)
  expect(rows[0]!.isQuiet).toBe(true)
  expect(rows[2]!.parent).toBe(rows[1]!.id)

  const mixed = liveRows([...many('refute', 3), wf('refute', 'broke', 'failed'), wf('', 'b', 'running')])
  // In a run that names stages, the agents that name none are its Other.
  expect(labels(mixed)).toEqual(['Workflow 3/5', 'Refute 3/4', 'broke', 'Other 0/1', 'b'])
  expect(mixed[1]!.fold?.length).toBe(4)
  expect(mixed[1]!.status).toBe('failed')
  expect(mixed[2]!.parent).toBe(mixed[1]!.id)
})

test('without a workflow, finished agents are short rows; past the limit they gather by time', async () => {
  const few = Array.from({ length: 5 }, (_, i) => agent(`a${i}`))
  expect(labels(liveRows(few))).toEqual(['a0', 'a1', 'a2', 'a3', 'a4'])
  expect(liveGraphHeight(few, 456)).toBe(130)
  // Seventeen is a tree now, not a ring.
  const crowd = Array.from({ length: 17 }, (_, i) => agent(`a${i}`))
  expect(swarmSvg(crowd, { width: 456, height: liveGraphHeight(crowd, 456) }).includes('This chat ·')).toBe(false)

  const long = [
    ...Array.from({ length: 30 }, (_, i) => agent(`early-${i}`, 'completed', i)),
    agent('still-going', 'running', 30),
    ...Array.from({ length: 15 }, (_, i) => agent(`late-${i}`, 'completed', 31 + i)),
  ]
  const rows = liveRows(long)
  expect(labels(rows)).toEqual(['30 agents done', 'still-going', '15 agents done'])
  expect(rows[0]!.fold?.length).toBe(30)

  // Too many running to name, and nothing to fold: the ring.
  const busy = Array.from({ length: 60 }, (_, i) => agent(`b${i}`, 'running'))
  expect(liveRows(busy).length > ROWS_MAX).toBe(true)
  expect(swarmSvg(busy, { width: 456, height: liveGraphHeight(busy, 456) }).includes('This chat · 60')).toBe(true)
})

test('a live workflow keeps a row for each running agent, and the picture grows with it', async () => {
  const nodes = [...many('refute', 20), ...many('gap', 30, 'running')]
  const rows = liveRows(nodes)
  expect(labels(rows).slice(0, 4)).toEqual(['Workflow 20/50', 'Refute 20/20', 'Gap 0/30', 'item-0'])
  expect(rows.length).toBe(33)
  const h = liveGraphHeight(nodes, 456)
  // The run, the gap stage and thirty agents full; the finished stage short.
  expect(h).toBe(Math.round(32.62 * 22 + 34))
  const svg = swarmSvg(nodes, { width: 456, height: h })
  expect(svg.includes('This chat ·')).toBe(false)
  expect(svg.includes('>item-29<')).toBe(true)
  expect(svg.includes('>Gap 0/30<')).toBe(true)
})

test('a workflow too big to name folds its biggest live stages into dots', async () => {
  const nodes = [...many('refute', 150, 'running'), ...many('gap', 30, 'running'), ...many('fix', 6)]
  const rows = liveRows(nodes)
  expect(rows.length <= ROWS_MAX).toBe(true)
  // Only as many fold as must: the biggest is one row, the others keep their names.
  expect(labels(rows).slice(0, 4)).toEqual(['Workflow 6/186', 'Refute 0/150', 'Gap 0/30', 'item-0'])
  expect(rows[1]!.fold?.length).toBe(150)
  expect(rows[2]!.fold === undefined).toBe(true)
  expect(rows.length).toBe(34)
  // A big run that names no stage folds onto its own row, finished or not.
  for (const status of ['completed', 'running']) {
    const flat = liveRows(many('', 100, status))
    expect(flat.length).toBe(1)
    expect(flat[0]!.isRun).toBe(true)
    expect(flat[0]!.fold?.length).toBe(100)
  }
  const svg = swarmSvg(nodes, { width: 456, height: liveGraphHeight(nodes, 456) })
  expect(svg.includes('>item-5<')).toBe(true)
  // 150 dots do not fit one row at this width: the rest are counted.
  expect(/>\+\d+</.test(svg)).toBe(true)
  expect(svg.length < 126_000).toBe(true)
})

// The indexer's half of the same rule is tested on the same list: URLS in scripts/test_index_history.py.
test('what the pane keeps of a URL leaves its credentials and query out', async () => {
  for (const [text, want] of [
    ['https://u:pw@h.io/a/b?token=x#y', 'https://h.io/a/b'],
    ['https://tok@h.io', 'https://h.io'],
    ['see https://h.io/a?k=1, then http://b.io:8080/c#d now', 'see https://h.io/a then http://b.io:8080/c now'],
    ['postgres://u:p@db:5432/app', 'postgres://db:5432/app'],
    ['https://h.io?next=https://b.io/y&token=z', 'https://h.io'],
    ['https://h.io?next=https://u:p@b.io/y&token=z', 'https://…'],
    ['https://a.io/r/https://u:p@b.io/y?t=z', 'https://a.io/r/https://b.io/y'],
    ['https://u:p/w@h.io/x', 'https://…'],
    ['https://u:1#w@h.io/x', 'https://…'],
    ['https://a.io,https://u:p@b.io', 'https://…'],
    ['https://h.io/@scope/x@2', 'https://h.io/@scope/x@2'],
    ['http://localhost:3000/x', 'http://localhost:3000/x'],
    ['https://u:12/FAKE@h.io/x', 'https://…'],
    ['https://u:/FAKE@h.io/x', 'https://…'],
    ['https://u:p@h.io:8080/x', 'https://h.io:8080/x'],
    ['http://[::1]:80/x?y', 'http://[::1]:80/x'],
    ['(https://h.io)', '(https://h.io)'],
    ['a?b#c @d', 'a?b#c @d'],
  ] as const) {
    expect(stripUrls(text)).toBe(want)
    expect(stripUrls(want)).toBe(want)
  }
  // A list written without spaces is one long word, however many are in it.
  expect(stripUrls('[' + '"https://h.io/a",'.repeat(5000))).toContain('h.io')
  expect(stripUrls('https://h.io/a,'.repeat(5000) + 'https://u:FAKE@h.io/x')).not.toContain('FAKE')
  // Stripped before it is cut: a cut inside the user info would hide the '@'.
  expect(clip(`https://${'k'.repeat(60)}@h.io/x`, 48)).toBe('https://h.io/x')
  expect(ioOfPrompt('Open https://u:FAKEPW@h.io/x?token=FAKE', 'composer', false)?.label).toBe('Open https://h.io/x')
  expect(ioOfTool('Read', { file_path: 'https://h.io/x.md?token=a/FAKE' })?.label).toBe('x.md')
  expect(whereOf('Grep', { path: 'https://u:FAKEPW@h.io/src' }, '/w')).toBe('https:/h.io')
  // A command gives the pane an agent's name at most, never its values.
  expect(whereOf('Bash', { command: 'KEY=FAKE codex exec x' }, '/w')).toBe('@Codex CLI')
  expect(whereOf('Bash', { command: 'KEY=FAKE npm test' }, '/w')).toBe('.')
})

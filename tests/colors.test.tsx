import { expect, test } from 'claude-code/testing'

import { colorKeyOf, colorOfAgentKey, colorOfKey, modelFamily } from '../hooks/graph'

test('a specific type colours an agent as it always did', async () => {
  expect(colorKeyOf({ type: 'researcher', desc: 'fix the bug', model: 'claude-opus-5-5' })).toBe('researcher')
  expect(colorKeyOf({ type: 'general-purpose-deep', model: 'claude-opus-5-5' })).toBe('general-purpose-deep')
  expect(colorOfAgentKey('researcher')).toBe(colorOfKey('researcher'))
})

test("a workflow's generic agents take the role their description names", async () => {
  expect(colorKeyOf({ type: 'workflow-subagent', desc: 'review:bugs' })).toBe('reviewer')
  expect(colorKeyOf({ type: 'workflow', desc: 'verify:auth.ts' })).toBe('reviewer')
  expect(colorKeyOf({ type: 'default', desc: 'investigateLeak' })).toBe('researcher')
  expect(colorKeyOf({ type: 'agent', desc: 'fix flaky test' })).toBe('implementer')
  expect(colorKeyOf({ type: 'general-purpose', desc: "You are reviewing one task's implementation" })).toBe('reviewer')
  expect(colorKeyOf({ type: 'general-purpose', desc: 'You are implementing Task 5' })).toBe('implementer')
  expect(colorKeyOf({ type: 'general-purpose', desc: 'Favorited payouts', model: 'claude-sonnet-5-5' })).toBe('sonnet')
})

test('with no role in the description, the model family colours it', async () => {
  expect(colorKeyOf({ type: 'workflow-subagent', desc: 'r1961', model: 'claude-opus-5-5' })).toBe('opus')
  expect(colorKeyOf({ type: 'workflow', desc: 'lane 3', model: 'claude-haiku-4-5-20251001' })).toBe('haiku')
  expect(colorKeyOf({ type: 'agent', desc: 'product_gaps', model: 'gpt-6.1-sol' })).toBe('gpt')
  expect(colorKeyOf({ type: 'default', desc: '', model: '' })).toBe('default')
  expect(modelFamily('claude-fable-5-2')).toBe('fable')
})

test('the generic types no longer collapse onto one colour', async () => {
  const keys = [
    colorKeyOf({ type: 'workflow-subagent', desc: 'x1', model: 'claude-opus-5-5' }),
    colorKeyOf({ type: 'workflow', desc: 'x2', model: 'claude-haiku-5-5' }),
    colorKeyOf({ type: 'default', desc: 'x3', model: 'claude-sonnet-5-5' }),
    colorKeyOf({ type: 'workflow', desc: 'x4', model: 'claude-fable-5-2' }),
  ]
  expect(new Set(keys.map(colorOfAgentKey)).size).toBe(4)
  // Model hues stay clear of the role hues.
  const roles = ['reviewer', 'researcher', 'implementer'].map(colorOfKey)
  for (const m of ['opus', 'sonnet', 'haiku', 'fable']) expect(roles.includes(colorOfAgentKey(m))).toBe(false)
})

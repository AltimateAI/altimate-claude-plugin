import { expect, test } from 'claude-code/testing'

import { modelContextToastText } from './model-context-copy'

const view = { name: 'orders', materialized: 'table', columns: 9, tests: 6, upstreamDepth: 2, downstreamDepth: 0 }

test('an app reads the model context in plain words, with no depth arrows', () => {
  expect(modelContextToastText(view, true)).toBe('◆ orders: table · 9 columns in schema.yml · 6 tests · 2 levels upstream')
  expect(modelContextToastText({ ...view, columns: 1, tests: 1, upstreamDepth: 1, materialized: null }, true)).toBe('◆ orders: model · 1 column in schema.yml · 1 test · 1 level upstream')
  expect(modelContextToastText({ ...view, upstreamDepth: 0 }, true)).toBe('◆ orders: table · 9 columns in schema.yml · 6 tests · no upstream models')
})

test('the terminal line names the depth in levels', () => {
  expect(modelContextToastText(view, false)).toBe('◆ model context · orders: table · 9 columns in schema.yml · 6 tests · 2 levels up, none down')
})

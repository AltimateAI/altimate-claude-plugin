import { expect, test } from 'claude-code/testing'

import { scalesLinearly } from './scaling.testkit'

const spin = (steps: number) => {
  let total = 0
  for (let i = 0; i < steps; i++) total += Math.sqrt(i)
  return total
}

test('work that grows linearly passes', { timeoutMs: 60_000 }, async () => {
  await scalesLinearly(n => spin(n * 2000), 400)
})

test('work that grows quadratically fails, however it is sized', { timeoutMs: 120_000 }, async () => {
  for (const size of [100, 300]) {
    await expect(scalesLinearly(n => spin(n * n), size)).rejects.toThrow(/as long/)
  }
})

test('work too quick to measure at any size passes: nothing that cheap can hide quadratic growth', async () => {
  await scalesLinearly(() => undefined, 10)
})

test('a small side under the floor is never the whole comparison: it is grown until it clears it', { timeoutMs: 60_000 }, async () => {
  const sizes: number[] = []
  await scalesLinearly(n => {
    sizes.push(n)
    return spin(n * 4000)
  }, 1)
  // The first size is far under the floor; the sizes timed afterwards are larger.
  expect(Math.max(...sizes)).toBeGreaterThan(sizes[0]! * 4)
})

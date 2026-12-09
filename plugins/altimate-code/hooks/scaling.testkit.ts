// Scaling check for work whose cost should stay linear: time the same operation at N and at 4N and
// compare, so a slow or loaded machine slows both sides alike. A quadratic operation would take 16x.
const HANG_GUARD_MS = 60_000
const MAX_RATIO = 8
const ROUNDS = 3
const NOISE_FLOOR_MS = 10

const now = () => performance.now()

export async function scalesLinearly(run: (size: number) => unknown | Promise<unknown>, size: number): Promise<void> {
  const best = async (n: number) => {
    let least = Infinity
    for (let round = 0; round < ROUNDS; round++) {
      const started = now()
      await run(n)
      least = Math.min(least, now() - started)
    }
    return least
  }
  await run(size) // warm up
  const small = await best(size)
  const large = await best(size * 4)
  if (large > HANG_GUARD_MS) throw new Error(`took ${Math.round(large)} ms at ${size * 4}, over the ${HANG_GUARD_MS} ms hang guard`)
  // Timings under a few ms are noise. A small side under the floor next to a large side that is no longer trivial compares nothing
  // (the floored ratio would pass it): the size is too small for the check, so it fails. When both sides are trivially quick it passes.
  if (small < NOISE_FLOOR_MS && large > NOISE_FLOOR_MS * 4) throw new Error(`the small side took ${small.toFixed(1)} ms at ${size}, under the ${NOISE_FLOOR_MS} ms noise floor, but ${(size * 4)} took ${large.toFixed(1)} ms: use a larger size`)
  const ratio = large / Math.max(small, NOISE_FLOOR_MS)
  if (ratio >= MAX_RATIO) throw new Error(`4x the input took ${ratio.toFixed(1)}x as long (${small.toFixed(1)} ms -> ${large.toFixed(1)} ms); linear is about 4x, quadratic 16x`)
}

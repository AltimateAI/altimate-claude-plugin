// Scaling check for work whose cost should stay linear: time the same operation at N and at 4N and
// compare, so a slow or loaded machine slows both sides alike. A quadratic operation would take 16x.
const HANG_GUARD_MS = 60_000
const MAX_RATIO = 8
const ROUNDS = 3
// Scheduling jitter on a loaded runner is a few ms to tens of ms, whatever the work: a side this long is not decided by it.
const NOISE_FLOOR_MS = 30
// A side this long is still well above timer resolution: its ratio means something, if less than one over the floor.
const MEASURABLE_MS = 5
// A size too quick to measure is doubled, up to this many times, before the check gives up and fails.
const MAX_DOUBLINGS = 8
// A ratio over the limit is measured again this many times, keeping each side's least: load only ever adds time, and quadratic work stays over the limit.
const RETRIES = 2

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
  // The small side must clear the noise floor, or the ratio compares nothing: 1 ms against 16 ms would pass as "within 8x of the floor"
  // however badly the work grows. A size too quick to measure is doubled until it can be: quadratic work gets there sooner, never later.
  let small = await best(size)
  for (let doubled = 0; small < NOISE_FLOOR_MS && doubled < MAX_DOUBLINGS; doubled++) {
    size *= 2
    small = await best(size)
  }
  let large = await best(size * 4)
  if (large > HANG_GUARD_MS) throw new Error(`took ${Math.round(large)} ms at ${size * 4}, over the ${HANG_GUARD_MS} ms hang guard`)
  // Still under the floor after growing the input 256 times: quadratic work would long since have been measurable, so quick work
  // passes, provided four times that input is as quick. A small side that is at least measurable is compared by its ratio; one
  // too quick to time at all, next to a large side over the floor, is inconclusive.
  if (small < MEASURABLE_MS) {
    if (large >= NOISE_FLOOR_MS) throw new Error(`the small side took ${small.toFixed(1)} ms at ${size}, too quick to time even after doubling it ${MAX_DOUBLINGS} times, but ${size * 4} took ${large.toFixed(1)} ms: use a larger size`)
    return
  }
  let ratio = large / small
  for (let retry = 0; retry < RETRIES && ratio >= MAX_RATIO; retry++) {
    small = Math.min(small, await best(size))
    large = Math.min(large, await best(size * 4))
    ratio = large / small
  }
  if (ratio >= MAX_RATIO) throw new Error(`4x the input took ${ratio.toFixed(1)}x as long (${small.toFixed(1)} ms -> ${large.toFixed(1)} ms); linear is about 4x, quadratic 16x`)
}

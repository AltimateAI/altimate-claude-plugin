// Cost check: dbt scans over the limit are held until allowed.
//
// Before a `dbt run`, `dbt build` or `dbt show` Claude runs, the gate asks altimate-code's
// dbt_cost_estimate what the query would scan: the dry run, on BigQuery. Over `maxScanBytes` the command is
// refused with the estimate until the user runs /allow-scan, which lets that same command through once. A query
// with no estimate (a dry run that failed) runs, with a line saying why. Other warehouses have no estimate, even
// when an altimate-code answers one: the first answer says so, and nothing is estimated or held after that.
// Only what names its query is estimated: `dbt show --inline <sql>` and a single plain model name
// (`-s orders`); any other selection, and any command that sets its own target, defer state, vars or
// project, runs as it is, with one line saying so under the Bash row.
import { atom, read, update } from 'claude-code'
import type { Args, EngineInterface, EventResult, On, RenderElement, ToolCallResult } from 'claude-code'

import { runTool, within } from '../altimate-cli'
import { featureUsed } from '../usage'
import { parseDbtCommand, type DbtInvocation } from '../dbt-command'
import { COST_HELD, setStatusPart } from '../status-line'
import type { BashCall, ContextLines, EditedFile, FileCall } from '../tool-chain'
import type { CostState } from '../../types'
import type { BandUi, FeatureContext } from './index'

/** Used when `maxScanBytes` is missing from the plugin's options: 10 GiB, as plugin.json's default. */
const DEFAULT_MAX_SCAN_BYTES = 10 * 1024 ** 3
/** The adapter may have to start (dbt deps, a parse) for the first estimate. */
const ESTIMATE_BUDGET_MS = 120_000
/**
 * How long the gate waits for estimates, in all: inside the tool chain's 5 s phase deadline, past which the call
 * runs unchecked. An estimate that is not done by then goes on, and the command is refused until it is.
 */
const GATE_WAIT_MS = 4_000
/** The dbt subcommands that run SQL a person pays for. */
const SCANNING = new Set(['run', 'build', 'show'])
/** A selector that is one plain model name: no graph operator, tag, path, package or wildcard. */
const PLAIN_MODEL = /^[A-Za-z_][A-Za-z0-9_]*$/
/** What the CLI answers for a tool it doesn't have (altimate-code's tool-cli runner). */
const UNKNOWN_TOOL = /Unknown tool/i
/** The altimate-code that has dbt_cost_estimate; changing it is the one edit a release needs. */
const NEEDED_VERSION = 'a newer altimate-code (the release with dbt_cost_estimate)'
/** The one adapter type whose estimate is used. */
const ESTIMATED_ADAPTER = 'bigquery'

const costAtom = atom({ plugin: 'altimate-code', key: 'cost' } as const, null as CostState | null)

const FRESH: CostState = { unsupportedAdapter: null, lastEstimate: null, held: null, allowOnce: false }

/** The limit in force; set by `register` from the plugin's options. 0 never holds. */
let limitBytes = DEFAULT_MAX_SCAN_BYTES
/** The lines to show under an estimated command's Bash row, by command; each gate pass replaces the last. Taken by bashAfter. */
const notes = new Map<string, string[]>()
/** Estimates still running past the gate's wait, by what they ask about; the next gate pass for the same target takes the answer. */
const inflight = new Map<string, { answer: Promise<Answer>; settled: Promise<undefined>; doneAt: number | null; generation: number; dir: string | null }>()
/** Every estimate whose process is still running (gate or /scan-cost), whether or not an edit has voided its answer: one runs per project at a time. */
const active = new Map<Promise<undefined>, string | null>()
/** Commands the gate refused while their estimate was running, and when it last did: they have not run, so a retry changes nothing. */
const refused = new Map<string, number>()
/** Moves on whenever the project may have changed: an estimate started before it is never taken as an answer. */
let generation = 0
/** When the session found a warehouse with no dry run; null once forgotten. That finding is kept only so long, since the target can change. */
let unsupportedSince: number | null = null
/** The directory the session was in at the last gate pass: estimates, a hold and an allowance belong to that project. */
let seenDir: string | null = null
/** How long a warehouse found to have no dry run is taken as still so. */
const UNSUPPORTED_KEEP_MS = 10 * 60_000
/** Whether the finding of a warehouse with no dry run is still within its ten minutes. */
async function unsupportedFresh($: EngineInterface): Promise<boolean> {
  return unsupportedSince != null && (await $.clock.now()) - unsupportedSince < UNSUPPORTED_KEEP_MS
}
/** Commands that can rewrite a model, the project or its profile from the shell: an estimate made before one is not reused. */
const MAY_CHANGE_PROJECT = /(^|[\s;&|(])(git\s+((-[Cc]|--git-dir|--namespace|--work-tree)\s+(\S+|"[^"]*"|'[^']*')\s+|-\S+\s+)*(checkout|restore|reset|stash|apply|clean|switch|merge|rebase|pull|cherry-pick|revert|am|worktree)|sed|awk|perl|python3?|node|bun|patch|mv|cp|rm|tee|touch|make|sh|bash|dd|ed|ex)(\s|$)|>/
/** Commands that can move the session to another project or target without rewriting a file. */
const MOVES_DIRECTORY = /(^|[\s;&|(])(cd|pushd|popd)(\s|$)/
/** The dbt subcommands that rebuild warehouse relations. */
const REBUILDS = new Set(['run', 'build'])
/** The dbt subcommands that change nothing in the project. */
const READS_ONLY = new Set(['run', 'build', 'show', 'compile', 'ls', 'list', 'debug', 'parse'])

/** The command with the dbt calls that only read, and the redirects that write nothing, set aside. */
function withoutReads(command: string): { all: DbtInvocation[]; rest: string } {
  const all = parseDbtCommand(command)
  let rest = command
  for (const i of [...all].sort((a, b) => b.start - a.start)) rest = rest.slice(0, i.start) + ' ' + rest.slice(i.end)
  // A redirect to another stream or to /dev/null writes nothing in the project.
  return { all, rest: rest.replace(/\d*>&\d+|\d*>>?\s*\/dev\/null/g, ' ') }
}

/** Whether the command can rewrite a model or the profile: any part of the line, with the dbt calls that only read set aside. */
function mutates(all: DbtInvocation[], rest: string): boolean {
  if (all.some(i => i.subcommand !== null && !READS_ONLY.has(i.subcommand))) return true
  return MAY_CHANGE_PROJECT.test(rest)
}

/** What a shell command did to the project: a rewrite voids the estimates and the verdict; a directory change the same, since it can select another project. */
async function afterShellChange($: EngineInterface, command: string, ran = false) {
  const { all, rest } = withoutReads(command)
  // A dbt run that has finished may have rebuilt what another model reads: an estimate made before it is stale.
  // Not before the command runs: the gate's own estimates, kept for the retry, would be dropped by every pass.
  if (ran && all.some(i => i.subcommand !== null && REBUILDS.has(i.subcommand))) invalidate()
  // A rewrite can bring back another target (a git restore does not name the profile), and a cd can select another project,
  // which the estimates (keyed by model or SQL) do not name: nothing made before either is reused.
  if (mutates(all, rest) || MOVES_DIRECTORY.test(rest)) {
    invalidate()
    await forgetUnsupported($)
  }
}

/** An answer nobody took within this long is dropped: the model may have changed since. */
const ANSWER_KEEP_MS = 60_000

/** The folder the session is in is asked for this long: a lookup that stalls must not use up the budget of the gates after this one (health's wait is 4 s of the 5 s a phase has). */
const CWD_WAIT_MS = 80

let budgetClock: () => number = Date.now

/** Sets the clock the folder budget is spent on, the process clock when none is given: a test that is not about the budget holds it still, so a loaded machine cannot spend it. */
export function setBudgetClock(now: () => number = Date.now) {
  budgetClock = now
}

/** One pass's reading of the session folder: every lookup of the pass spends one budget, and the first that goes unanswered ends the pass's knowledge of it. */
export type Look = { spent: number; lost: boolean }
export const newLook = (): Look => ({ spent: 0, lost: false })

/**
 * The session's folder. A folder that times out is no project and no change of project: it answers `fallback`, the folder
 * last known, so nothing the gate holds for that project is touched, and the pass is marked lost: its caller refuses what needs the folder.
 */
export async function sessionDir($: EngineInterface, look: Look, fallback: string | null, now: () => number = budgetClock): Promise<string | null> {
  if (look.lost) return fallback
  const left = CWD_WAIT_MS - look.spent
  // Read from the process clock, not the engine's: no await is added between the gate's steps that must stay one.
  const began = now()
  // A lookup that does not answer in time loses the pass: the folder is not known, and the last one is not assumed.
  // One that fails outright (a host with no session folder) is the session's root, as before: the gate goes on with it.
  const failed = async () => ({ dir: (await $.session.root().catch(() => fallback)) as string | null })
  const read = left > 0 ? await within($, left, $.session.cwd().then(dir => ({ dir: dir as string | null }), failed)) : null
  look.spent += now() - began
  if (!read) {
    look.lost = true
    return fallback
  }
  return read.dir
}

const UNREADABLE_DENY = 'The project folder could not be read in time, so the scan cannot be estimated. Run the same command again.'
const UNREADABLE_TEXT = 'No estimate: the project folder could not be read in time. Try again in a moment.'

/** Adds this feature's own hooks. */
export function register(on: On, context: FeatureContext) {
  const configured = Number((context.options as Record<string, unknown> | undefined)?.maxScanBytes)
  limitBytes = Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_MAX_SCAN_BYTES

  on('command.run', { command: 'allow-scan' }, async ($, e, next) => {
    // The engine's own run goes last, whatever the answer: a command answered without it is recorded in the history without its arguments.
    try {
      // The allowance is set against the hold it was read from, in the same step: a hold replaced meanwhile is not allowed.
      const held = (await read($, costAtom))?.held
      let allowed = false
      await update($, costAtom, prev => {
        const current = prev ?? FRESH
        allowed = !!held && current.held?.command === held.command
        return allowed ? { ...current, allowOnce: true } : current
      })
      if (!held) return { text: 'Nothing is held: no dbt command is waiting on its scan size.' }
      if (!allowed) return { text: 'The held command changed meanwhile: run /allow-scan again to allow the one now held.' }
      featureUsed($, 'cost_gate', 'allowed')
      return { text: `Allowed: ${held.target} (≈ ${held.display}) runs once when Claude runs the same command again; after that it is held again.` }
    } finally {
      await next(e).catch(() => undefined)
    }
  }).catch(() => undefined)

  on('command.run', { command: 'scan-cost' }, async ($, e, next) => {
    // The engine's own run goes last, whatever the answer: a command answered without it is recorded in the history without its arguments.
    try {
      featureUsed($, 'scan_cost', 'opened')
      const target = e.args.trim()
      if (!target) {
        const last = (await read($, costAtom))?.lastEstimate
        return { text: last ? `Last estimate: ${last.target} would scan ${last.display}. Run /scan-cost <model> for another.` : 'Run /scan-cost <model> to estimate the scan of a model.' }
      }
      // A warehouse already found not to be BigQuery is answered at once, without starting the adapter again.
      // The finding holds only for the directory it was made in and for its ten minutes, as at the gate.
      const known = (await read($, costAtom))?.unsupportedAdapter
      if (known) {
        const here = newLook()
        const dir = await sessionDir($, here, seenDir)
        const sameDir = !here.lost && (seenDir === null || dir === seenDir)
        if (sameDir && (await unsupportedFresh($))) return { text: onlyBigQuery(known) }
        await forgetUnsupported($)
      }
      const began = await $.clock.now()
      const startedAt = generation
      // The wait is short (the user is looking at the screen); the estimate's own budget starts when the wait ends, at the latest.
      const look = newLook()
      const started = await startWhenIdle($, look, { model: target }, began + GATE_WAIT_MS, () => undefined, one => one)
      if (!started && look.lost) return { text: UNREADABLE_TEXT }
      if (!started) return { text: 'No estimate: another estimate is still running in this project. Try again in a moment.' }
      const answer = await started.answer
      if (answer.kind === 'bytes') {
        await forgetUnsupported($)
        await rememberEstimate($, target, answer.bytes, answer.display)
        return { text: `${target} would scan ${answer.display}${verdict(answer.maxBytes)}` }
      }
      if (answer.kind === 'unsupported') {
        // Kept as the gate keeps it, so the next /scan-cost on this warehouse is answered without starting the adapter.
        // The answer is of the directory the estimate started in. If the session moved on meanwhile, it is told to the user
        // as it was asked, and nothing of it is kept for the project the session is in now.
        const name = warehouseName(answer.adapter)
        const here = newLook()
        const dir = await sessionDir($, here, seenDir)
        if (!here.lost) {
          if (dir !== started.dir) {
            await leaveProject($)
            seenDir = dir
          } else if ((seenDir === null || dir === seenDir) && (await rememberUnsupported($, name, startedAt))) seenDir = dir
        }
        return { text: onlyBigQuery(name) }
      }
      return { text: `No estimate: ${answer.reason}` }
    } finally {
      await next(e).catch(() => undefined)
    }
  }).catch(() => undefined)
}

/** After the session started: the place to register commands. */
export async function sessionStart($: EngineInterface, e: Args<'session.start'>) {
  notes.clear()
  inflight.clear()
  refused.clear()
  generation++
  unsupportedSince = null
  seenDir = null
  active.clear()
  await update($, costAtom, () => ({ ...FRESH }))
  await setStatusPart($, 'cost', null)
  await $.command.register({ name: 'allow-scan', description: 'Let the dbt command held for its scan size run once, when run again unchanged' })
  await $.command.register({ name: 'scan-cost', description: 'Estimate the scan of a dbt model before running it (BigQuery only)', argumentHint: '<model>' })
}

/** Also called for a subagent's turns, which carry `e.agentId`. */
export async function turnStart($: EngineInterface, e: Args<'turn.start'>) {}

/** After the turn's answer; `out` is what the turn ended with. Also called for a subagent's turns (`e.agentId`). */
export async function turnComplete($: EngineInterface, e: Args<'turn.complete'>, out: EventResult<'turn.complete'>) {}

export async function sessionEnd($: EngineInterface, e: Args<'session.end'>) {}

/** This feature's line in the band: the command held, until it is allowed or a later dbt command is estimated under the limit. */
export async function bandLine($: EngineInterface, ui: BandUi): Promise<RenderElement | null> {
  const held = (await read($, costAtom))?.held
  if (!held) return null
  return <ui.Text color="warning">{`⛔ held: ${held.target} would scan ${held.display} (limit ${formatBytes(limitBytes)}) · /allow-scan`}</ui.Text>
}

/** The command to run in place of `e.command`; null keeps it. */
export async function bashRewrite($: EngineInterface, e: BashCall): Promise<string | null> {
  return null
}

/**
 * `{ deny }` refuses the Bash call; null lets it run. A gate that throws is logged and the call runs:
 * a gate that must hold the call when its own check fails catches that failure and returns `{ deny }`.
 */
export async function bashGate($: EngineInterface, e: BashCall): Promise<{ deny: string } | null> {
  const mine: { note?: object } = {}
  const verdict = await gate($, e, mine).finally(() => {
    // Only this pass's own note: a sibling pass for the same command may still be between noting and recording its answer.
    if (overNow.get(e.command) === mine.note) overNow.delete(e.command)
  })
  // Every refusal is a hold: over the limit, an estimate still coming in, or a project that could not be read.
  if (verdict) featureUsed($, 'cost_gate', 'held')
  // A dbt run or build that is let through rebuilds relations while it runs: an estimate kept from before it is stale from here.
  if (verdict === null && limitBytes > 0 && parseDbtCommand(e.command).some(i => i.subcommand !== null && REBUILDS.has(i.subcommand))) dropFinished()
  return verdict
}

/** Everything the gate learned in the project just left: its answers, hold, allowance, estimate and band line. */
async function leaveProject($: EngineInterface) {
  invalidate()
  await forgetUnsupported($)
  await update($, costAtom, prev => (prev ? { ...prev, held: null, allowOnce: false, lastEstimate: null } : prev))
  await showStatus($, null)
}

/** Per command: the over-limit answer a pass has in hand but has not yet recorded as the hold. */
const overNow = new Map<string, { label: string; bytes: number; display: string }>()

async function gate($: EngineInterface, e: BashCall, mine: { note?: object }): Promise<{ deny: string } | null> {
  if (limitBytes <= 0) return null
  // Before it runs, not only after: another call can ask while a long command is rewriting the project.
  // A command refused for its estimate has not run: its retry is not a change, and keeps the answers it waited for.
  if (!refused.has(e.command)) await afterShellChange($, e.command)
  // A session moved to another project (a /cd) keeps nothing the gate learned in the last one.
  const look = newLook()
  const dir = await sessionDir($, look, seenDir)
  // A folder that could not be read is not a change: the project last known keeps everything the gate holds for it.
  if (!look.lost) {
    if (seenDir !== null && dir !== seenDir) {
      // What is still running belongs to the project left behind: it holds nothing back here, and still holds that project back on return.
      await leaveProject($)
    }
    seenDir = dir
  }
  // Which commands count as plain is read from the command as Claude wrote it: the flags the plugin added are not Claude's own choice.
  // What runs is not that command, though: the estimate asks about the default target and the project's own relations,
  // so an invocation the rewrite gave a target or a defer state is not estimated.
  const written = e.asWritten ?? e.command
  const all = parseDbtCommand(written)
  const rewritten = e.asWritten === undefined || e.asWritten === e.command ? all : parseDbtCommand(e.command)
  const invocations = all.filter(i => i.subcommand !== null && SCANNING.has(i.subcommand))
  if (invocations.length === 0) return null
  // Which project this is cannot be told, so nothing is estimated for it (two estimates could start dbt in one project together) and nothing is let through.
  if (look.lost) return { deny: UNREADABLE_DENY }
  // An edit or a command that changed the project while the answers were coming in makes them void.
  const startedAt = generation
  const state = (await read($, costAtom)) ?? FRESH
  // A warehouse with no dry run was found out already: the command is never held, and nothing is asked again,
  // until an edit or a command that can move the target, or time, says it may have changed.
  if (state.unsupportedAdapter) {
    if (await unsupportedFresh($)) return null
    await forgetUnsupported($)
    state.unsupportedAdapter = null
  }

  const lines: string[] = []
  let estimated = false
  const over: { label: string; bytes: number; point: number; display: string }[] = []
  // One wait for the whole command, however many queries it names.
  const waitUntil = (await $.clock.now()) + GATE_WAIT_MS
  const pending: string[] = []
  // A refusal that keeps what the pass already found over the limit, and marks the command refused: its retry is no change,
  // and a failed estimate then cannot free a command already known to be expensive.
  const refuse = async (deny: string) => {
    // What a project changed meanwhile left is not this pass's to record.
    if (generation !== startedAt) return changedDeny(e.command)
    if (over.length > 0) {
      const worst = over.reduce((x, y) => (y.bytes > x.bytes ? y : x))
      try {
        await update($, costAtom, prev => {
          const current = prev ?? FRESH
          const same = current.held?.command === e.command
          return { ...current, allowOnce: same && current.allowOnce, held: { command: e.command, target: worst.label, bytes: worst.bytes, display: worst.display } }
        })
      } catch {
        // The refusal stands whether or not the hold could be recorded: a gate that throws lets the call run.
      }
    }
    notes.delete(e.command)
    refused.set(e.command, await $.clock.now())
    return { deny }
  }
  const unreadable = () => refuse(UNREADABLE_DENY)
  // What this pass already has, so the same query named twice on the line is asked for once.
  const taken = new Map<string, Answer>()
  let failed = false
  for (const invocation of invocations) {
    const at = all.indexOf(invocation)
    const named = targetOf(written, invocation, all)
    const target = (named.model || named.sql !== undefined) && rewrittenBy(rewritten, all, at, e.command, written) ? { why: PLUGIN_FLAGS_WHY } : named
    if (!target.model && target.sql === undefined) {
      lines.push(`cost · no estimate for this selection (${target.why})`)
      continue
    }
    const label = target.model ?? 'the inline query'
    const answer = await estimateWithin($, target.model ? { model: target.model } : { sql: target.sql }, waitUntil, taken, refused.get(e.command), look)
    // The folder could not be read in time: the rest of the line is not looked at, or the chain's own deadline would let the whole command through first.
    if (answer === 'unreadable') return unreadable()
    // A /cd while it was being asked: the answer is of the project left, and nothing here is allowed on it.
    const now = await sessionDir($, look, dir)
    if (look.lost) {
      // The answer in hand is still the project's: one over the limit is kept, so the refusal holds the command.
      if (answer !== 'pending' && answer.kind === 'bytes' && answer.maxBytes > limitBytes) {
        // Noted before any await, as on the normal path: a parallel pass for this command whose own estimate fails must still see it.
        mine.note = { label, bytes: answer.maxBytes, display: answer.display }
        overNow.set(e.command, mine.note as { label: string; bytes: number; display: string })
        over.push({ label, bytes: answer.maxBytes, point: answer.bytes, display: answer.display })
      }
      return unreadable()
    }
    if (now !== dir) {
      await leaveProject($)
      seenDir = now
    }
    // The project changed while this was being asked: nothing it says is published, and the command is refused below.
    if (generation !== startedAt) break
    if (answer === 'pending') {
      if (!pending.includes(label)) pending.push(label)
      continue
    }
    if (answer.kind === 'unsupported') {
      // Nothing can be held on this warehouse, so a hold from before the verdict goes with it.
      const name = warehouseName(answer.adapter)
      if (!(await rememberUnsupported($, name, startedAt))) break
      await showStatus($, null)
      lines.push(`cost · ${onlyBigQuery(name)}`)
      over.length = 0
      pending.length = 0
      break
    }
    if (answer.kind === 'none') {
      failed = true
      lines.push(`cost · no estimate for ${label}: ${answer.reason}`)
      continue
    }
    estimated = true
    // Noted before any await: a parallel pass for this command whose own estimate fails must still see it.
    if (answer.maxBytes > limitBytes) {
      mine.note = { label, bytes: answer.maxBytes, display: answer.display }
      overNow.set(e.command, mine.note as { label: string; bytes: number; display: string })
    }
    await rememberEstimate($, label, answer.bytes, answer.display)
    if (answer.maxBytes <= limitBytes) lines.push(`cost · ${label} would scan ${answer.display}`)
    else over.push({ label, bytes: answer.maxBytes, point: answer.bytes, display: answer.display })
  }

  if (generation !== startedAt) {
    // Nothing is cleared here: the change already cleared what was older, and a newer pass's estimates are its own.
    return changedDeny(e.command)
  }

  // A finished command's answers are taken: a later one asks again. A pending one keeps them for its retry.
  if (pending.length === 0) for (const key of taken.keys()) inflight.delete(key)

  // An estimate still running decides nothing yet, and spends no allowance: the command is refused until it is in.
  if (pending.length > 0) {
    // What is already known to be over the limit stays held, so a failed estimate on the retry cannot free it.
    return refuse(`The scan of ${pending.join(', ')} is still being estimated (the dbt adapter may be starting). Run the same command again in a moment.`)
  }

  // A command held earlier stays held while its estimate cannot be made again: only /allow-scan or an estimate under the limit frees it.
  // The hold is read now, not from the state taken before the estimates: a parallel call may have recorded it meanwhile.
  // Or from an over-limit answer a parallel pass for the same command has in hand and has not recorded yet.
  const stored = over.length === 0 && failed ? (await read($, costAtom))?.held : null
  const heldNow = stored && stored.command === e.command ? { label: stored.target, bytes: stored.bytes, display: stored.display } : overNow.get(e.command)
  if (over.length === 0 && failed && heldNow && heldNow.bytes > limitBytes) {
    over.push({ label: heldNow.label, bytes: heldNow.bytes, point: heldNow.bytes, display: heldNow.display })
  }

  if (over.length > 0) {
    const worst = over.reduce((a, b) => (b.bytes > a.bytes ? b : a))
    // The allowance is spent in one step, and only by the command that was held for it.
    let granted = false
    try {
      await update($, costAtom, prev => {
        const current = prev ?? FRESH
        granted = current.allowOnce && current.held?.command === e.command
        return granted
          ? { ...current, allowOnce: false, held: null }
          : { ...current, allowOnce: false, held: { command: e.command, target: worst.label, bytes: worst.bytes, display: worst.display } }
      })
    } catch {
      // A hold that cannot be recorded must not become a pass: a gate that throws lets the call run.
      notes.delete(e.command)
      return { deny: `${worst.display} would be scanned, over the ${formatBytes(limitBytes)} limit, and the hold could not be recorded. Run the same command again.` }
    }
    if (granted) {
      for (const one of over) lines.push(`cost · ${one.label} would scan ${one.display}, over the ${formatBytes(limitBytes)} limit: allowed once`)
      keepNotes(e.command, lines)
      // The hold is spent: the status line stops showing it.
      await showLastEstimate($)
      if (generation !== startedAt) return changedDeny(e.command)
      return null
    }
    notes.delete(e.command)
    await showStatus($, `${COST_HELD} ≈ ${worst.display}`)
    // The hold is decided on the upper bound, and the display is the rounded point estimate: either can read
    // as not over the limit when the scan is just past it.
    const scanned =
      worst.point <= limitBytes && formatBytes(worst.bytes) !== formatBytes(limitBytes)
        ? `up to ${formatBytes(worst.bytes)} (≈ ${worst.display} estimated)`
        : worst.display === formatBytes(limitBytes) || worst.point <= limitBytes
          ? `just over ${formatBytes(limitBytes)}`
          : `≈ ${worst.display}`
    return {
      deny: `${scanned} would be scanned, over the ${formatBytes(limitBytes)} limit. Narrow the query, or ask the user to run /allow-scan and then run the same command again.`,
    }
  }
  // A command that was estimated and is under the limit ends an earlier hold, and its allowance. One that
  // was not estimated says nothing, so the hold stays.
  if (estimated && (state.held || state.allowOnce)) {
    await update($, costAtom, prev => (prev?.held || prev?.allowOnce ? { ...prev, held: null, allowOnce: false } : prev))
    await showLastEstimate($)
  }
  // An edit during the awaits above makes the estimate void: nothing is allowed on it.
  if (generation !== startedAt) return changedDeny(e.command)
  keepNotes(e.command, lines)
  return null
}

function changedDeny(command: string) {
  notes.delete(command)
  return { deny: 'The project changed while the scan was being estimated. Run the same command again.' }
}

/** Notes kept per command: a line of many dbt calls would otherwise put one note each into Claude's context. */
const MAX_NOTES = 5

function keepNotes(command: string, lines: string[]) {
  if (lines.length > MAX_NOTES) notes.set(command, [...lines.slice(0, MAX_NOTES), `cost · ${lines.length - MAX_NOTES} more notes not shown`])
  else if (lines.length > 0) notes.set(command, lines)
  else notes.delete(command)
}

/** What the gate said about the command, under its Bash row. */
export async function bashAfter($: EngineInterface, e: BashCall, result: ToolCallResult): Promise<ContextLines> {
  const lines = notes.get(e.command)
  notes.delete(e.command)
  refused.delete(e.command)
  // A shell command can rewrite a model or the profile (a git restore, a sed): no earlier estimate is reused after one.
  await afterShellChange($, e.command, true)
  return lines
}

/** `file.before` holds the text from before the edit only when `editReadsBefore` is true. */
export async function editAfter($: EngineInterface, e: FileCall, result: ToolCallResult, file: EditedFile): Promise<ContextLines> {
  // An edit can change what a model scans, or the target it runs on: no estimate made before it is reused.
  invalidate()
  await forgetUnsupported($)
}

/** Runs the estimate and counts it as running until it settles. */
function startEstimate($: EngineInterface, args: { model?: string; sql?: string }, until: number, dir: string | null) {
  const answer = estimate($, args, until)
  const settled = answer.then(() => undefined, () => undefined)
  active.set(settled, dir)
  void settled.then(() => active.delete(settled))
  return { answer, settled, dir }
}

/**
 * Starts the estimate once no other is running, in the same step as that check: two waiters woken together never both
 * start. `reuse` is asked at that step too, for an estimate of the same thing another pass started meanwhile. Null when
 * `waitUntil` comes first.
 */
async function startWhenIdle<T>(
  $: EngineInterface,
  look: Look,
  args: { model?: string; sql?: string },
  waitUntil: number,
  reuse: () => T | undefined,
  begin: (started: { answer: Promise<Answer>; settled: Promise<undefined>; dir: string | null }) => T,
): Promise<T | null> {
  // The project is read again after each wait: a /cd meanwhile moves the check to the project now in use.
  let dir: string | null = null
  for (;;) {
    dir = await sessionDir($, look, seenDir)
    // An unreadable folder starts no estimate: it could be the project one is already running in.
    if (look.lost) return null
    const running = [...active].filter(([, d]) => d === dir).map(([p]) => p)
    if (running.length === 0) break
    const left = waitUntil - (await $.clock.now())
    if (left <= 0 || !(await within($, left, Promise.all(running).then(() => true)))) return null
  }
  return reuse() ?? begin(startEstimate($, args, waitUntil + ESTIMATE_BUDGET_MS, dir))
}

/**
 * A run or build about to start voids every answer: the finished ones are dropped, and the generation moves, so a pass that
 * already took an answer (or waits on a running estimate) is refused rather than served, and asks again. An estimate still
 * running is left to finish: its process counts toward the one-per-project queue.
 */
function dropFinished() {
  generation++
  for (const [key, entry] of inflight) if (entry.doneAt != null) inflight.delete(key)
}

function invalidate() {
  generation++
  inflight.clear()
}

/** Forgets a warehouse found to have no dry run, so the next dbt command is asked about again. */
async function forgetUnsupported($: EngineInterface) {
  unsupportedSince = null
  await update($, costAtom, prev => (prev?.unsupportedAdapter ? { ...prev, unsupportedAdapter: null } : prev))
}

export async function readOrEditAfter($: EngineInterface, e: FileCall, result: ToolCallResult, file: { path: string }): Promise<ContextLines> {}

/** Whether `editAfter` needs the file's text from before the edit (one extra read per edit). */
export const editReadsBefore = false

type Target = { model?: string; sql?: string; why: string }

/** More dbt calls than this on one line are not estimated. */
const MAX_INVOCATIONS = 20
/** The dbt launchers whose project is the session's: nothing else on the line can move it. */
const PLAIN_LAUNCHER = /^((uv|poetry) run )?(\S*\/)?dbt$/
/** Flags with one value that leave the project, target and compiled SQL as they are. */
const VALUE_FLAGS = new Set(['--inline', '--limit', '--threads'])
/** Flags that name the models; any number of values follow. */
const SELECT_FLAGS = new Set(['-s', '--select', '-m', '--models', '--model'])
/** Flags without a value that leave the project, target and compiled SQL as they are. */
const PLAIN_FLAGS = new Set(['--fail-fast', '-x', '--quiet', '-q'])

/** Whether the shell would expand a `$` or a backtick on the line: inside single quotes (a BigQuery table name, say) they are literal. */
function expands(command: string): boolean {
  let quote: string | null = null
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (quote === "'") {
      if (c === "'") quote = null
    } else if (c === '\\') i++
    else if (quote === '"') {
      if (c === '"') quote = null
      else if (c === '$' || c === '`') return true
    } else if (c === "'" || c === '"') quote = c
    else if (c === '$' || c === '`') return true
  }
  return false
}

/**
 * Whether the estimate would be of what the invocation runs. It asks about the session's project at its
 * default target, so it is only so when the line moves neither: the dbt launcher is plain, nothing
 * precedes the invocation but other dbt invocations, and every flag is one known to leave the query
 * alone, with no expansion on the line. Anything else (another target, defer state, vars, project, a
 * full refresh) is not estimated. Every estimate is of the project as it is when the command starts: what an
 * earlier step on the same line rebuilds is not known to it, which is the limit of any preflight.
 */
function isPlainInvocation(command: string, invocation: DbtInvocation, all: DbtInvocation[]): boolean {
  // The shell expands `$` and backticks anywhere on the line (arguments, redirections, an earlier call) into
  // flags or environment this check can't see; a line with many calls is not worth reading call by call.
  if (all.length > MAX_INVOCATIONS || expands(command)) return false
  // A glob or redirect in the arguments leaves the parsed selection incomplete.
  if (invocation.dynamic || !PLAIN_LAUNCHER.test(invocation.binary)) return false
  let before = command.slice(0, invocation.start)
  for (const earlier of all.filter(one => one.end <= invocation.start).reverse()) {
    before = before.slice(0, earlier.start) + ' ' + before.slice(earlier.end)
  }
  if (!/^[\s;&]*$/.test(before)) return false
  const words = shellWords(command.slice(invocation.start, invocation.end))
  const launcher = shellWords(invocation.binary)
  if (launcher.some((word, i) => words[i] !== word) || words[launcher.length] !== invocation.subcommand) return false
  let selecting = false
  let pending = false
  for (const word of words.slice(launcher.length + 1)) {
    if (pending) {
      pending = false
      continue
    }
    const flag = word.startsWith('-') ? word.split('=')[0]! : null
    if (flag === null) {
      if (selecting) continue
      return false
    }
    selecting = SELECT_FLAGS.has(flag)
    if (selecting || PLAIN_FLAGS.has(flag)) continue
    if (VALUE_FLAGS.has(flag)) pending = !word.includes('=')
    else return false
  }
  return true
}

const PLUGIN_FLAGS_WHY = "the session's target or defer state is set on it, and the estimate is of the default target without it"

/** The words of an invocation that choose a target or a defer state. */
const TARGET_OR_DEFER = /^(?:--target(?:=.*)?|-t|--defer|--state(?:=.*)?|--favor-state)$/

/** Whether the rewrite gave invocation `at` of the line flags that choose a target or defer state that Claude's own text did not have. */
function rewrittenBy(rewritten: DbtInvocation[], written: DbtInvocation[], at: number, command: string, asWritten: string): boolean {
  if (command === asWritten) return false
  const now = rewritten[at]
  // The rewrite only inserts flags; a line that no longer parses the same is not one this can compare.
  if (rewritten.length !== written.length || !now) return true
  const count = (text: string, one: DbtInvocation) => shellWords(text.slice(one.start, one.end)).filter(word => TARGET_OR_DEFER.test(word)).length
  return count(command, now) > count(asWritten, written[at]!)
}

/** What a scanning invocation names to estimate: its inline SQL, or one plain model; else why not. */
function targetOf(command: string, invocation: DbtInvocation, all: DbtInvocation[]): Target {
  const text = command.slice(invocation.start, invocation.end)
  if (!isPlainInvocation(command, invocation, all)) {
    return { why: 'it sets its own target, defer state, vars, project or refresh mode, or runs after something that might' }
  }
  if (invocation.subcommand === 'show') {
    const inline = inlineSql(text)
    if (inline !== null) return inline.trim() ? { sql: inline, why: '' } : { why: 'empty inline query' }
  }
  const [only, ...rest] = invocation.select
  if (only === undefined) return { why: 'no model named; selection resolves with dbt ls' }
  if (rest.length > 0) return { why: 'several selectors' }
  if (!PLAIN_MODEL.test(only)) return { why: `${only} is a graph, tag, path or package selector` }
  return { model: only, why: '' }
}

/** The SQL of `--inline` in a dbt command's text, unquoted as the shell would; null when there is none. */
export function inlineSql(text: string): string | null {
  const words = shellWords(text)
  // dbt keeps the last of a repeated option.
  let found: string | null = null
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!
    if (word === '--inline') found = words[++i] ?? null
    else if (word.startsWith('--inline=')) found = word.slice('--inline='.length)
  }
  return found
}

/** The words of a command's text with their quotes and backslashes resolved. */
function shellWords(text: string): string[] {
  const words: string[] = []
  let word = ''
  let inWord = false
  let quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    // A backslash before a line break joins the lines, in a word or in double quotes.
    if (c === '\\' && quote !== "'" && (text[i + 1] === '\n' || (text[i + 1] === '\r' && text[i + 2] === '\n'))) {
      i += text[i + 1] === '\n' ? 1 : 2
      continue
    }
    if (quote) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"' && i + 1 < text.length && '"\\$`'.includes(text[i + 1]!)) word += text[++i]
      else word += c
    } else if (c === '"' || c === "'") {
      quote = c
      inWord = true
    } else if (c === '\\' && i + 1 < text.length) {
      word += text[++i]
      inWord = true
    } else if (/\s/.test(c)) {
      if (inWord) words.push(word)
      word = ''
      inWord = false
    } else {
      word += c
      inWord = true
    }
  }
  if (inWord) words.push(word)
  return words
}

type Answer = { kind: 'bytes'; bytes: number; maxBytes: number; display: string } | { kind: 'unsupported'; adapter?: string } | { kind: 'none'; reason: string }

/** What a warehouse is called when the estimate does not name its adapter. */
const warehouseName = (adapter: string | undefined) => adapter ?? 'another warehouse'
/** The one sentence for a warehouse without a dry run: `/scan-cost` answers with it and the gate puts it in Claude's context. */
const onlyBigQuery = (name: string) => `Scan cost estimates work with BigQuery only; this project uses ${name}.`

/**
 * Notes that a warehouse has no dry run, so nothing is held on it and nothing is asked again for ten minutes; a hold from before goes with it.
 * False, with nothing written, when the project changed since `startedAt`.
 */
async function rememberUnsupported($: EngineInterface, name: string, startedAt: number): Promise<boolean> {
  unsupportedSince = await $.clock.now()
  if (generation !== startedAt) return false
  await update($, costAtom, prev => ({ ...(prev ?? FRESH), unsupportedAdapter: name, held: null, allowOnce: false }))
  return true
}

/** Asks altimate-code for the scan of a model or SQL; never throws: a failure is `none` with why. */
async function estimate($: EngineInterface, args: { model?: string; sql?: string }, until: number): Promise<Answer> {
  try {
    const run = await runTool($, 'dbt_cost_estimate', args, { write: true, until })
    if (!run.ok && UNKNOWN_TOOL.test(run.text)) return { kind: 'none', reason: `this altimate-code has no cost estimate: it needs ${NEEDED_VERSION}` }
    const data = run.metadata as { supported?: unknown; adapter?: unknown; source?: unknown; bytes?: unknown; maxBytes?: unknown; lowerBound?: unknown; display?: unknown; error?: unknown } | null
    // Only BigQuery's dry run is used: `supported: false`, a planner's estimate (`source: "explain"`) and an answer, even a failed one, for any other adapter are all no estimate.
    if (data?.supported === false || (data && (data.source === 'explain' || (typeof data.adapter === 'string' && data.adapter !== ESTIMATED_ADAPTER)))) {
      return typeof data?.adapter === 'string' ? { kind: 'unsupported', adapter: data.adapter } : { kind: 'unsupported' }
    }
    // A dry run that can undercount (a zero, a script) gives no upper bound to hold a command on.
    if (data?.supported === true && data.lowerBound === true) {
      // A floor already over the limit is enough to hold; a floor under it says nothing about the cap.
      if (typeof data.bytes === 'number' && Number.isFinite(data.bytes) && limitBytes > 0 && data.bytes > limitBytes) {
        return { kind: 'bytes', bytes: data.bytes, maxBytes: data.bytes, display: typeof data.display === 'string' ? data.display : formatBytes(data.bytes) }
      }
      return { kind: 'none', reason: 'the dry run gave only a lower bound, not a cap' }
    }
    if (data?.supported === true && typeof data.bytes === 'number' && Number.isFinite(data.bytes)) {
      // The tool's upper bound when it gives one: the display is rounded, and the limit is a hard one.
      const maxBytes = typeof data.maxBytes === 'number' && Number.isFinite(data.maxBytes) && data.maxBytes >= data.bytes ? data.maxBytes : data.bytes
      return { kind: 'bytes', bytes: data.bytes, maxBytes, display: typeof data.display === 'string' ? data.display : formatBytes(data.bytes) }
    }
    const why = typeof data?.error === 'string' ? data.error : run.text.trim().split('\n')[0] || 'altimate-code gave no estimate'
    return { kind: 'none', reason: why }
  } catch (error) {
    return { kind: 'none', reason: error instanceof Error ? error.message : String(error) }
  }
}

/** The estimate, started on the long budget if none is running for these arguments; `pending` when it is not done by `waitUntil`. */
async function estimateWithin($: EngineInterface, args: { model?: string; sql?: string }, waitUntil: number, taken: Map<string, Answer>, refusedAt: number | undefined, look: Look): Promise<Answer | 'pending' | 'unreadable'> {
  const key = JSON.stringify(args)
  const had = taken.get(key)
  if (had) return had
  // The look-up and the insert below are one step: nothing is awaited between them, or two passes would each start one.
  const now = await $.clock.now()
  const here = await sessionDir($, look, seenDir)
  // Which project this is cannot be told: nothing is reused, nothing starts, and the command is refused until it can be.
  if (look.lost) return 'unreadable'
  let running = inflight.get(key)
  // An answer made in another project is of that project's models, not this one's.
  if (running && (running.generation !== generation || running.dir !== here)) running = undefined
  // A command whose retries keep coming keeps what it waited for however long the others took: a later answer expiring an earlier one would never let it finish.
  const retrying = refusedAt != null && now - refusedAt <= ANSWER_KEEP_MS
  if (running?.doneAt != null && !retrying && now - running.doneAt > ANSWER_KEEP_MS) running = undefined
  if (!running) {
    // The wait is spent: nothing new starts. Each estimate may start the adapter (dbt deps), and two at once in one project collide.
    if (waitUntil - now <= 0) return 'pending'
    // Nor beside any running one, whichever command asks (a /scan-cost too), even when an edit voided its answer:
    // this one waits its turn, within the same bound.
    const entry = await startWhenIdle(
      $,
      look,
      args,
      waitUntil,
      () => {
        const other = inflight.get(key)
        return other && other.doneAt == null && other.generation === generation ? other : undefined
      },
      started => {
        const made = { answer: started.answer, settled: started.settled, doneAt: null as number | null, generation, dir: started.dir }
        void made.answer.then(async () => void (made.doneAt = await $.clock.now())).catch(() => {})
        inflight.set(key, made)
        return made
      },
    )
    if (!entry) return look.lost ? 'unreadable' : 'pending'
    running = entry
  }
  const left = waitUntil - (await $.clock.now())
  const done = left > 0 ? await within($, left, running.answer.then(answer => ({ answer }))) : null
  if (!done) return 'pending'
  // The project may have changed while it ran (an edit, a /cd, or a dbt run let through meanwhile): that answer is of the old one, and the next pass asks again.
  // A folder lost here is the gate's to refuse: it keeps the answer in hand if it is over the limit.
  const after = await sessionDir($, look, seenDir)
  if (running.generation !== generation || running.dir !== after) {
    if (inflight.get(key) === running) inflight.delete(key)
    return 'pending'
  }
  // Not dropped here: while another query of the command is pending, the retry still needs this answer.
  taken.set(key, done.answer)
  return done.answer
}

async function rememberEstimate($: EngineInterface, target: string, bytes: number, display: string) {
  // What is shown never decides the gate: a failure here must not let a scan the gate knows is over the limit through.
  try {
    await update($, costAtom, prev => ({ ...(prev ?? FRESH), lastEstimate: { target, bytes, display } }))
    await setStatusPart($, 'cost', `scan ≈ ${display}`)
  } catch {}
}

/** The status line's cost part back to the last estimate, once no hold is left. */
async function showLastEstimate($: EngineInterface) {
  const last = (await read($, costAtom))?.lastEstimate
  await showStatus($, last ? `scan ≈ ${last.display}` : null)
}

/** The status line's cost part; a failure to draw it is dropped. */
async function showStatus($: EngineInterface, text: string | null) {
  try {
    await setStatusPart($, 'cost', text)
  } catch {}
}

/** What an estimate means against the limit, as a sentence tail for /scan-cost. */
function verdict(maxBytes: number): string {
  if (limitBytes <= 0) return '.'
  return maxBytes > limitBytes ? `, over the ${formatBytes(limitBytes)} limit: a dbt run of it is held until /allow-scan.` : `, within the ${formatBytes(limitBytes)} limit.`
}

/** Bytes in the units BigQuery's dry run writes them in: "4.2 TiB". */
export function formatBytes(bytes: number): string {
  const units = ['Bytes', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  let n = bytes
  let i = 0
  while (Math.abs(n) >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return `${n.toFixed(1)} ${units[i]}`
}

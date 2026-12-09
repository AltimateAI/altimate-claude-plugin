// The one `tool.call` hook the features share. Bash and file-edit handling runs in fixed phases, so
// a rewrite is seen by the gate and by what runs after:
//
//   bashRewrite → bashGate → callStart → next(e) → bashAfter → editAfter → readOrEditAfter
//
// `callStart` is not a phase that decides anything: it lets a feature note what it needs of the call as it
// was before it ran (the conversation it is in), and it cannot refuse or change the call.
//
// Within a phase the features run in the order features/index.ts calls them. A feature that throws is
// logged and skipped: its failure never stops or alters the call on its own. After-phases are awaited,
// so they stay quick and leave slow work to `later`. Context lines they return are appended to the
// call's result, after any the call already carries. Each phase has a deadline (PHASE_TIMEOUT_MS, longer for editAfter: PHASE_DEADLINES): one
// that does not answer in time is logged and the call goes on as if no feature had spoken in it.
import type { On, ToolCallInput, ToolCallResult } from 'claude-code'

import { within } from './altimate-cli'
import {
  EDIT_AFTER_TIMEOUT_MS,
  EDIT_READS_BEFORE,
  featuresBashAfter,
  featuresBashDropped,
  featuresBashGate,
  featuresBashRewrite,
  featuresCallStart,
  featuresEditAfter,
  featuresReadOrEditAfter,
} from './features'

/**
 * A Bash call. `asWritten` is set for the gate only: the command as Claude wrote it, before any feature rewrote it, for a
 * gate that judges what Claude asked for and not the flags the plugin added.
 */
export type BashCall = ToolCallInput & { tool: 'Bash'; command: string; asWritten?: string }
export type FileCall = ToolCallInput & { tool: 'Read' | 'Edit' | 'Write' | 'MultiEdit'; file_path: string }
/**
 * The file an edit landed in. `before` is its text before the call, read only when a feature asks
 * for it (`editReadsBefore`); null when not read, missing, or too big for `$.fs.read`.
 */
export type EditedFile = { path: string; before: string | null }

/** Context lines for Claude, appended to the call's result. */
export type ContextLines = readonly string[] | void | null | undefined

export type Phase = 'bashRewrite' | 'bashGate' | 'bashAfter' | 'editAfter' | 'readOrEditAfter'

/** The phases in the order a call goes through them; `next(e)` runs between bashGate and bashAfter. */
export const PHASES: readonly Phase[] = ['bashRewrite', 'bashGate', 'bashAfter', 'editAfter', 'readOrEditAfter']

/**
 * How long one phase may take, in milliseconds. A phase that runs longer is given up on: the call is
 * passed through unchanged (no refusal, no rewrite, no added context) and the timeout is logged.
 *
 * The deadline covers all the features' work in a phase together, not each feature: a gate still running at it
 * is given up on and the call runs. A gate that must hold the call therefore bounds its own check well inside
 * this and returns `{ deny }` when the check runs out of time.
 */
export const PHASE_TIMEOUT_MS = 5_000

/** A phase's own deadline when it is not PHASE_TIMEOUT_MS: the edit phase holds an edit's result for a slow check. */
const PHASE_DEADLINES: Partial<Record<Phase | 'readBefore' | 'callStart' | 'bashDropped', number>> = { editAfter: EDIT_AFTER_TIMEOUT_MS }

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit'])

/** The Bash call in `e`, or null when it is no Bash call with a command. */
export function bashCallOf(e: ToolCallInput): BashCall | null {
  return e.tool === 'Bash' && typeof (e as { command?: unknown }).command === 'string' ? (e as BashCall) : null
}

/** The file a Read, Edit, MultiEdit or Write call names, or null. */
export function filePathOf(e: ToolCallInput): string | null {
  const path = (e as { file_path?: unknown }).file_path
  return (e.tool === 'Read' || EDIT_TOOLS.has(e.tool)) && typeof path === 'string' ? path : null
}

/** `result` with `lines` appended to its context; the result itself when there are none. */
export function withContext(result: ToolCallResult, lines: readonly string[]): ToolCallResult {
  if (lines.length === 0) return result
  return { ...result, context: [...(result.context ?? []), ...lines] } as ToolCallResult
}

/** What each phase does, for one call; the hook binds them to the features (features/index.ts). */
export type ChainSteps = {
  bashRewrite: (e: BashCall) => Promise<string>
  bashGate: (e: BashCall) => Promise<{ deny: string } | null>
  /** Before the call runs, after the rewrites and the gate: what a feature notes of the call as it was. Never refuses or changes it. */
  callStart?: (e: ToolCallInput) => Promise<void>
  bashAfter: (e: BashCall, result: ToolCallResult) => Promise<string[]>
  /** Told when a Bash call will not reach bashAfter because a gate refused it or its result is a refusal. */
  bashDropped?: (e: BashCall) => Promise<void>
  editAfter: (e: FileCall, result: ToolCallResult, file: EditedFile) => Promise<string[]>
  readOrEditAfter: (e: FileCall, result: ToolCallResult, file: { path: string }) => Promise<string[]>
  /** The file's text before an edit; called only when `readsBefore` is set. */
  readBefore: (path: string) => Promise<string | null>
  readsBefore: boolean
  /** Runs one phase's work under its deadline: null when the work did not finish in time or failed. */
  limit: <T>(work: Promise<T>, ms: number) => Promise<T | null>
  /** Where a phase that timed out is logged. */
  log: (text: string) => void
}

/** The phase's value, or `fallback` (logged) when it ran out of time, failed or threw. */
async function bounded<T>(steps: ChainSteps, phase: Phase | 'readBefore' | 'callStart' | 'bashDropped', fallback: T, run: () => Promise<T>): Promise<T> {
  try {
    // Wrapped, so a legitimate null value is told apart from the deadline's null.
    const ms = PHASE_DEADLINES[phase] ?? PHASE_TIMEOUT_MS
    const done = await steps.limit(Promise.resolve().then(run).then(value => ({ value })), ms)
    if (done) return done.value
  } catch {
    // The deadline itself failed: only this phase is dropped, the later ones (the gate) still run.
  }
  try {
    steps.log(`tool chain · ${phase} did not finish within ${PHASE_DEADLINES[phase] ?? PHASE_TIMEOUT_MS} ms or failed: the call goes on unchanged`)
  } catch {
    // A logger that throws does not drop the phases after this one.
  }
  return fallback
}

/** The phases before the call: rewrites, then the gate. `deny` set means the call must not run. */
export async function beforeCall(input: ToolCallInput, steps: ChainSteps): Promise<{ e: ToolCallInput; deny: { deny: string } | null; before: string | null }> {
  let e = input
  const bash = bashCallOf(e)
  if (bash) {
    const command = await bounded(steps, 'bashRewrite', bash.command, () => steps.bashRewrite(bash))
    if (command !== bash.command) e = { ...e, command } as ToolCallInput
    const deny = await bounded(steps, 'bashGate', null, () => steps.bashGate({ ...bash, command, asWritten: bash.command }))
    if (deny) {
      await bounded<void>(steps, 'bashDropped', undefined, async () => steps.bashDropped?.({ ...bash, command }))
      return { e, deny, before: null }
    }
  }
  if (steps.callStart) await bounded<void>(steps, 'callStart', undefined, () => steps.callStart!(e))
  const path = filePathOf(e)
  const before = path && EDIT_TOOLS.has(e.tool) && steps.readsBefore ? await bounded(steps, 'readBefore', null, () => steps.readBefore(path)) : null
  return { e, deny: null, before }
}

/** The phases after the call ran: bashAfter, editAfter, readOrEditAfter; their lines go to `context`. */
export async function afterCall(e: ToolCallInput, result: ToolCallResult, before: string | null, steps: ChainSteps): Promise<ToolCallResult> {
  if (result.deny !== undefined) {
    const dropped = bashCallOf(e)
    if (dropped) await bounded<void>(steps, 'bashDropped', undefined, async () => steps.bashDropped?.(dropped))
    return result
  }
  const lines: string[] = []
  const bash = bashCallOf(e)
  if (bash) lines.push(...(await bounded<string[]>(steps, 'bashAfter', [], () => steps.bashAfter(bash, result))))
  const path = filePathOf(e)
  if (path && !result.isError) {
    if (EDIT_TOOLS.has(e.tool)) lines.push(...(await bounded<string[]>(steps, 'editAfter', [], () => steps.editAfter(e as FileCall, result, { path, before }))))
    lines.push(...(await bounded<string[]>(steps, 'readOrEditAfter', [], () => steps.readOrEditAfter(e as FileCall, result, { path }))))
  }
  return withContext(result, lines)
}

/**
 * Registers the chain's `tool.call` hook. It names the tools it handles, since a plugin holds only one
 * `tool.call` hook without a matcher and the lineage half's is that one.
 */
export function installToolChain(on: On) {
  on('tool.call', { tool: /^(Bash|Read|Edit|Write|MultiEdit)$/ }, async ($, input, next) => {
    const steps: ChainSteps = {
      bashRewrite: e => featuresBashRewrite($, e),
      bashGate: e => featuresBashGate($, e),
      callStart: e => featuresCallStart($, e),
      bashAfter: (e, result) => featuresBashAfter($, e, result),
      bashDropped: e => featuresBashDropped($, e),
      editAfter: (e, result, file) => featuresEditAfter($, e, result, file),
      readOrEditAfter: (e, result, file) => featuresReadOrEditAfter($, e, result, file),
      readBefore: path => $.fs.read(path),
      readsBefore: EDIT_READS_BEFORE,
      limit: (work, ms) => within($, ms, work),
      log: text => $.ui.log(text, { to: 'debug' }),
    }
    // The chain failing never stops the call: it then runs as it came, and its result goes back as is.
    const pre = await beforeCall(input, steps).catch(() => ({ e: input, deny: null, before: null }))
    if (pre.deny) return pre.deny
    const result = await next(pre.e)
    return afterCall(pre.e, result, pre.before, steps).catch(() => result)
  }).catch(() => undefined)
}

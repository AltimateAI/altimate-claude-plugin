// The plugin's one status line, built from parts: the integrations part first, then each feature's, in
// the features' order, then the altimate-code version notice, which is long, so it never hides the others.
// Each part is set by its owner; setting one draws the whole line again.
import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

/** The features, in the order the plugin calls them (features/index.ts calls each by name in this order). */
export const FEATURE_IDS = ['runs', 'defer', 'toModel', 'comments', 'cost', 'health', 'sqlGraph', 'docs', 'cteProfile', 'savings'] as const
export type FeatureId = (typeof FEATURE_IDS)[number]
export type StatusPartId = 'integrations' | 'altimateCode' | FeatureId

/** The order the parts are drawn in. */
export const STATUS_ORDER: readonly StatusPartId[] = ['integrations', ...FEATURE_IDS, 'altimateCode']

const parts = atom({ plugin: 'altimate-code', key: 'statusParts' } as const, {} as Record<string, string>)

/** The line the parts make: joined with ` · `; feature parts alone get the plugin's mark in front. */
export function statusLineOf(current: Record<string, string>): string | undefined {
  const shown = STATUS_ORDER.map(id => current[id]).filter((part): part is string => typeof part === 'string' && part !== '')
  if (shown.length === 0) return undefined
  if (!current.integrations) shown.unshift('⚡ Altimate')
  return shown.join(' · ')
}

/** What the cost part starts with while a command is held for its scan size: the status line reads it as a problem. */
export const COST_HELD = 'scan held'

/**
 * Whether something is wrong: a provider needing attention, a newer altimate-code to install, a health issue or a held command. The engine draws a pinned
 * plugin line with a warning mark and the plugin's name, which is right for that and wrong for plain facts: the plain
 * facts go to the StatusLine row instead (see `plainStatusLine`).
 */
export function isStatusProblem(current: Record<string, string>): boolean {
  return /needs attention/.test(current.integrations ?? '') || Boolean(current.altimateCode) || Boolean(current.health) || (current.cost ?? '').startsWith(COST_HELD)
}

/** The line to draw as the status row when nothing is wrong; undefined otherwise (the pinned line carries it). */
export function plainStatusLine(current: Record<string, string>): string | undefined {
  return isStatusProblem(current) ? undefined : statusLineOf(current)
}

function pin($: EngineInterface, current: Record<string, string>) {
  $.ui.status(isStatusProblem(current) ? statusLineOf(current) : undefined)
}

/** The parts as set now, read through the atom so the StatusLine row is drawn again when one changes. */
export function readStatusParts($: EngineInterface) {
  return read($, parts)
}

// The parts as last drawn: a /clear empties the session's state, and the line is the process's, so they are put back.
let drawnParts: Record<string, string> = {}
// The parts drawn when a /clear ended the conversation, until the next one has them back.
let beforeClear: Record<string, string> | null = null

/** Sets one part (null or empty removes it) and draws the status line again. */
export async function setStatusPart($: EngineInterface, id: StatusPartId, text: string | null) {
  // A part its owner removes after a /clear is not brought back with the parts kept from before it.
  if (beforeClear && !text) delete beforeClear[id]
  await update($, parts, prev => {
    const next = { ...prev }
    if (text) next[id] = text
    else delete next[id]
    return next
  })
  drawnParts = await read($, parts)
  pin($, drawnParts)
}

// The parts that describe the machine rather than the conversation: they hold after a /clear. A feature's part
// comes from its session state, which a /clear empties; the feature draws it again when it has it back.
const KEPT_ACROSS_CLEAR: readonly StatusPartId[] = ['integrations', 'altimateCode']

/** At a /clear: keeps the machine's parts drawn now, which a part set before restoreStatusParts must not replace. */
export function keepStatusParts() {
  const kept = Object.fromEntries(KEPT_ACROSS_CLEAR.filter(id => drawnParts[id]).map(id => [id, drawnParts[id]!]))
  beforeClear = { ...(beforeClear ?? {}), ...kept }
}

/** After a /clear: the parts drawn before it, under any the new conversation has set already. */
export async function restoreStatusParts($: EngineInterface) {
  const kept = beforeClear
  if (!kept) return
  // Read when the write applies, so a part removed while it waits stays removed; let go only once written, and only
  // if no later /clear kept a snapshot of its own meanwhile.
  await update($, parts, prev => ({ ...kept, ...prev }))
  if (beforeClear === kept) beforeClear = null
  drawnParts = await read($, parts)
  pin($, drawnParts)
}

/**
 * Clears every part at a session's start: the parts outlive a session, so a part an earlier session
 * set is not drawn again before its owner has set it in this one.
 */
export async function clearStatusParts($: EngineInterface) {
  drawnParts = {}
  beforeClear = null
  await update($, parts, () => ({}))
  $.ui.status(undefined)
}

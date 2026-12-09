import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Busy, Expanded, Form, IntegrationsStatus, Provider, ProviderId, WorkspaceChoice } from '../types'
import { MISSING_BINARY, altimateCodeNotice, later, parseJson, runAltimate } from './altimate-cli'
import { appOnly } from './dbt-mods-core'
import { isApp, paneHeader, section } from './desktop-kit'
import { featureBandLines, featuresSessionStart, registerFeatures } from './features'
import { narrowBand, registerLineage, startLineage } from './lineage'
import { startReviewNotices } from './review-notices'
import { clearStatusParts, plainStatusLine, readStatusParts, setStatusPart } from './status-line'
import { registerTaskImpact, startTaskImpact, taskBand } from './task-impact'
import { installToolChain } from './tool-chain'
import { mustBePlaced, sessionStarted } from './usage'
import { workspaceModsShown, workspaceModsUnset } from './workspace-mods'

const PANE = 'altimate-integrations'
const PANE_TITLE = 'Altimate integrations'
const COMMAND = 'integrations'
// The CLI waits up to 30 s for its state lock and each of its network calls is
// cut off after 20 s (15 s for a provider check), so every timeout here is well
// above the calls a command can make before and while holding the lock.
// Local state and a status read: 30 s lock wait + a workspace read + a catalog fetch.
const DEFAULT_TIMEOUT_MS = 90_000
// Sync and disconnect of one provider: a workspace lookup + 30 s lock wait + a provider
// check + up to 8 workspace calls.
// Connect and update add a catalog fetch and a second lock wait before the lock, and
// two binding lookups inside it, so they sit at the top of this budget; a run that
// outlasts it is reported as failed and is never started again.
// Sync all makes one such call per provider, in turn, so no single call can outlast this budget.
const WORKSPACE_TIMEOUT_MS = 300_000
// The browser sign-in waits for the person to finish in the browser.
const SIGN_IN_TIMEOUT_MS = 300_000

// Bump the shape tag when IntegrationsStatus changes: a stored value of an
// older shape is dropped instead of being drawn with missing fields.
const status = atom({ plugin: 'altimate-code', key: 'status' } as const, null, {
  shape: 'integrations-status-4',
})
const busy = atom({ plugin: 'altimate-code', key: 'busy' } as const, null as Busy | null)
const message = atom({ plugin: 'altimate-code', key: 'message' } as const, null as string | null)
// Whether this session's background scans have started: the terminal's start does them, an app's first draw does.
const scansStarted = atom({ plugin: 'altimate-code', key: 'scansStarted' } as const, false)
const isBandHidden = atom({ plugin: 'altimate-code', key: 'isBandHidden' } as const, false)
// What the person dismissed, by provider: the state, source and account it was found in. Kept in the plugin
// store, so a dismissal holds across sessions and ends by itself when that provider is found anew.
const DISMISSED_KEY = 'integrations-band-dismissed'
const dismissed = atom({ plugin: 'altimate-code', key: 'dismissed' } as const, {} as Record<string, string>)
const expanded = atom({ plugin: 'altimate-code', key: 'expanded' } as const, null as Expanded | null)
const form = atom({ plugin: 'altimate-code', key: 'form' } as const, null as Form | null)
const formMessage = atom({ plugin: 'altimate-code', key: 'formMessage' } as const, null as string | null)
// The workspaces the user can link this folder to; null while the picker is closed.
const workspaces = atom({ plugin: 'altimate-code', key: 'workspaces' } as const, null as WorkspaceChoice[] | null)
const typed = atom({ plugin: 'altimate-code', key: 'typed' } as const, {} as Record<string, string>)
// The person's choice of whether new integrations are offered when a session starts: null follows the plugin setting.
const BAND_OFFER_KEY = 'integrations-band-offer'
// Set once the person has been told that /integrations and /comments are off until the `workspaceMods` setting is turned on.
const MODS_NOTICE_KEY = 'workspace-mods-off-notice'
const bandOffer = atom({ plugin: 'altimate-code', key: 'bandOffer' } as const, null as boolean | null)
// The provider whose details are open in the desktop pane, and whether the raw output of a failed read is shown.
const detailsOf = atom({ plugin: 'altimate-code', key: 'detailsOf' } as const, null as ProviderId | null)
const errorDetails = atom({ plugin: 'altimate-code', key: 'errorDetails' } as const, false)

/** What a dismissal is held against: the same provider found in the same place with the same account is the same offer. */
const offerKey = (one: Provider) => [one.state, (one.found?.source ?? one.source)?.label ?? '', (one.found?.account ?? one.account) ?? ''].join('|')

/** Tells, once, a person who used the workspace Mods before they were switched off by default how to turn them back on. */
// Starts and attaches that arrive while the notice is being checked share that one check and write; a later one reads the stored mark.
let noticeClaim: Promise<void> | null = null
const workspaceModsNotice = ($: EngineInterface) =>
  (noticeClaim ??= workspaceModsNoticeOnce($)
    .catch(() => {})
    .finally(() => {
      noticeClaim = null
    }))

async function workspaceModsNoticeOnce($: EngineInterface) {
  const kept = async (key: string) => (await Promise.resolve().then(() => $.store.get(key)).catch(() => null)) ?? null
  if ((await kept(MODS_NOTICE_KEY)) === true) return
  const saved = await kept(DISMISSED_KEY)
  const used = (saved && typeof saved === 'object' && Object.keys(saved).length > 0) || typeof (await kept(BAND_OFFER_KEY)) === 'boolean'
  if (!used) return
  await Promise.resolve().then(() => $.store.set(MODS_NOTICE_KEY, true)).catch(() => {})
  await Promise.resolve($.ui.toast('◆ /integrations and /comments are off now. Turn on the "workspaceMods" plugin setting to get them back.', { timeoutMs: 12000 })).catch(() => {})
}

async function loadDismissed($: EngineInterface) {
  const saved = await Promise.resolve().then(() => $.store.get(DISMISSED_KEY)).catch(() => null)
  const valid = saved && typeof saved === 'object' ? Object.entries(saved as Record<string, unknown>).filter(([, one]) => typeof one === 'string') : []
  lastDismissed = Object.fromEntries(valid) as Record<string, string>
  await update($, dismissed, () => lastDismissed)
  const offer = await Promise.resolve().then(() => $.store.get(BAND_OFFER_KEY)).catch(() => null)
  lastOffer = typeof offer === 'boolean' ? offer : null
  await update($, bandOffer, () => lastOffer)
}

/**
 * Keeps the person's choice of offering new integrations, for this session and the next ones. A choice that matches the
 * plugin setting is no override: it is cleared, so the setting keeps deciding.
 */
async function saveBandOffer($: EngineInterface, on: boolean, setting: boolean) {
  const kept = on === setting ? null : on
  lastOffer = kept
  await update($, bandOffer, () => kept)
  await Promise.resolve().then(() => $.store.set(BAND_OFFER_KEY, kept)).catch(() => $.ui.toast('Could not save this choice: it holds for this session only.'))
}

async function saveDismissed($: EngineInterface, next: Record<string, string>) {
  lastDismissed = next
  await update($, dismissed, () => next)
  // Kept for this session either way; say so when it cannot be kept for the next ones.
  await Promise.resolve().then(() => $.store.set(DISMISSED_KEY, next)).catch(() => $.ui.toast('Could not save this choice: it holds for this session only.'))
}

/** The providers the band offers now: found on this machine, and not dismissed in the place and account they were found in. */
async function foundOffers($: EngineInterface): Promise<Provider[]> {
  const current = await readStatus($)
  const turnedDown = await readDismissed($)
  return (current?.providers ?? []).filter(one => (one.state === 'detected' || one.found) && turnedDown[one.id] !== offerKey(one))
}

/** Dismisses what the band offers now, for good: it comes back only for a provider found anew, or from the pane. */
async function dismissOffers($: EngineInterface, offered: Provider[]) {
  await saveDismissed($, { ...(await readDismissed($)), ...Object.fromEntries(offered.map(one => [one.id, offerKey(one)])) })
}

const ICON: Record<Provider['state'], string> = {
  connected: '●',
  expired: '⚠',
  rejected: '⚠',
  detected: '◐',
  available: '◌',
  not_found: '○',
}

const SYNC_LABEL: Record<Provider['sync'], string> = {
  synced: 'synced to workspace',
  local: 'stored locally',
  pending: 'ready to sync',
  blocked: 'local only (sync blocked)',
}

const STATE_COLOR: Record<Provider['state'], string> = {
  connected: 'success',
  expired: 'warning',
  rejected: 'warning',
  detected: 'warning',
  available: 'suggestion',
  not_found: 'inactive',
}

async function runCli($: EngineInterface, args: string[], timeoutMs = DEFAULT_TIMEOUT_MS) {
  return runAltimate($, ['integrations', ...args], timeoutMs)
}

function parseStatus(text: string): IntegrationsStatus | null {
  const value = parseJson<IntegrationsStatus>(text)
  return Array.isArray(value?.providers) ? value : null
}

const ANSI = /\u001b\[[0-9;]*m/g

/** Runs a CLI call whose answer is JSON: the parsed answer, or the reason it failed. */
async function runJson<T extends { message?: string | null }>($: EngineInterface, args: string[], timeoutMs?: number) {
  const result = await runCli($, args, timeoutMs)
  const data = parseJson<T>(result.stdout)
  return { data, failure: result.exitCode === 0 ? null : failureText(result) }
}

/** A CLI reason worth showing: a non-empty string, else null. */
const reasonOf = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value : null)

/**
 * Why a failed CLI call failed: a `sync` report's own lines, else the first non-empty `message` or `error`
 * string of the JSON the CLI prints to stdout, else the first line of stderr.
 */
function failureText(result: { stdout: string; stderr: string }, command?: string): string {
  const data = parseJson<{ message?: unknown; error?: unknown }>(result.stdout)
  return (command === 'sync' ? syncText(result.stdout) : null) ?? reasonOf(data?.message) ?? reasonOf(data?.error) ?? firstLine(result.stderr.replace(ANSI, '')) ?? 'failed'
}

// A status read that finishes after a newer one started is dropped, so an older answer never overwrites a newer one.
let latestRefresh = 0
// The last status read, which describes the machine rather than the conversation: a /clear empties the session's
// state, and the offers it held are put back from here.
let lastStatus: IntegrationsStatus | null = null
// The person's dismissals and choice of offering, as last loaded or set: they too describe the person, not the conversation.
let lastDismissed: Record<string, string> = {}
let lastOffer: boolean | null = null

/** The status last read: a /clear starts the conversation with none, and the machine's is still true. */
async function readStatus($: EngineInterface) {
  return (await read($, status)) ?? lastStatus
}

async function readDismissed($: EngineInterface) {
  const now = await read($, dismissed)
  return Object.keys(now).length > 0 ? now : lastDismissed
}

async function readOffer($: EngineInterface) {
  return (await read($, bandOffer)) ?? lastOffer
}

async function refresh($: EngineInterface, subcommand: 'status' | 'detect' = 'status') {
  const mine = ++latestRefresh
  try {
    const result = await runCli($, [subcommand, '--json'])
    if (mine !== latestRefresh) return
    const next = parseStatus(result.stdout)
    if (next) {
      lastStatus = next
      await update($, status, () => next)
      await showStatusLine($, next)
    } else {
      const failure = parseJson<{ message?: string }>(result.stdout)?.message ?? firstLine(result.stderr.replace(ANSI, ''))
      await update($, message, () => failure ?? 'altimate returned no integrations status.')
    }
  } catch (error) {
    if (mine !== latestRefresh) return
    await update($, message, () =>
      MISSING_BINARY.test(String(error)) ? 'altimate CLI not found: install it to use one-click integrations.' : `Could not run altimate: ${String(error)}`,
    )
  }
}

/** The integrations part of the plugin's status line (status-line.ts adds the features' parts). */
async function showStatusLine($: EngineInterface, current: IntegrationsStatus) {
  const connected = current.providers.filter(one => one.state === 'connected').length
  // Found: a credential on this machine not connected yet. What Claude reaches over MCP, and what is not found, never count.
  const found = current.providers.filter(one => one.state === 'detected' || one.found).length
  const attention = current.providers.filter(one => one.state === 'expired' || one.state === 'rejected').length
  const parts = []
  if (connected > 0) parts.push(`${connected} connected`)
  if (found > 0) parts.push(`${found} found`)
  if (attention > 0) parts.push(`${attention} needs attention`)
  await setStatusPart($, 'integrations', parts.length > 0 ? ['⚡ Altimate', ...parts].join(' · ') : null)
}

/** The timeout that fits what the command runs: one provider's sync or disconnect. */
function timeoutFor(args: string[]) {
  return args[0] === 'sync' || args[0] === 'disconnect' ? WORKSPACE_TIMEOUT_MS : undefined
}

const SYNC_PROVIDERS: ProviderId[] = ['github', 'jira', 'linear']

/**
 * Syncs every provider with its own call, one after the other, attaching what the workspace already
 * holds and never overwriting it. One provider failing or timing out does not stop the others.
 */
async function syncEveryProvider($: EngineInterface): Promise<string | null> {
  const lines: string[] = []
  for (const id of SYNC_PROVIDERS) {
    try {
      const result = await runCli($, ['sync', id, '--keep-synced', '--json'], WORKSPACE_TIMEOUT_MS)
      const line = syncText(result.stdout) ?? (result.exitCode === 0 ? null : `${nameOf(id)}: ${failureText(result)}`)
      if (line) lines.push(line)
    } catch (error) {
      lines.push(`${nameOf(id)}: Could not run altimate: ${String(error)}`)
    }
  }
  return lines.length > 0 ? lines.join(' · ') : null
}

/** Sync all: every provider in turn, with the pane's progress line and the status kept current. */
async function syncAll($: EngineInterface) {
  if (await read($, busy)) return
  await update($, busy, () => ({ provider: 'all', label: 'Syncing…' }))
  await update($, message, () => null)
  try {
    const text = (await syncEveryProvider($)) ?? summarize('sync', 'all')
    await update($, message, () => text)
    $.ui.toast(text)
  } finally {
    await update($, busy, () => null)
    await refresh($)
  }
}

/** Runs one CLI action, keeping the pane's progress line and the status current. */
async function act($: EngineInterface, target: ProviderId | 'all', label: string, ...commands: string[][]) {
  const verb = commands[0]?.[0]
  if (await read($, busy)) return
  await update($, busy, () => ({ provider: target, label }))
  await update($, message, () => null)
  try {
    let failure: string | null = null
    let detail: string | null = null
    for (const args of commands) {
      const result = await runCli($, args, timeoutFor(args))
      if (result.exitCode !== 0) {
        failure = failureText(result, args[0])
        break
      }
      if (args[0] === 'sync') detail = syncText(result.stdout)
      if (args[0] === 'disconnect') detail = disconnectText(result.stdout, target)
    }
    const text = failure ?? detail ?? summarize(verb, target)
    await update($, message, () => text)
    $.ui.toast(text)
  } catch (error) {
    await update($, message, () => `Could not run altimate: ${String(error)}`)
  } finally {
    await update($, busy, () => null)
    await refresh($)
  }
}

/** Opens the browser sign-in; sync stays off until it completes, so only this click opens the browser. */
async function signIn($: EngineInterface) {
  if (await read($, busy)) return
  await update($, busy, () => ({ provider: 'all', label: 'Waiting for the browser sign-in…' }))
  await update($, message, () => null)
  try {
    const result = await runAltimate(
      $,
      ['auth', 'login', '-p', 'altimate-backend', '--method', 'Altimate LLM Gateway'],
      SIGN_IN_TIMEOUT_MS,
    )
    const text = result.exitCode === 0 ? 'Signed in to Altimate' : (firstLine(result.stderr.replace(ANSI, '')) ?? 'Sign-in did not finish.')
    await update($, message, () => text)
    $.ui.toast(text)
  } catch (error) {
    await update($, message, () => `Could not run altimate: ${String(error)}`)
  } finally {
    await update($, busy, () => null)
    await refresh($)
  }
}

// ---------------------------------------------------------------- link workspace

async function listWorkspaces($: EngineInterface) {
  if (await read($, busy)) return
  await update($, busy, () => ({ provider: 'all', label: 'Loading workspaces…' }))
  await update($, message, () => null)
  try {
    const result = await runAltimate($, ['workspace', 'list', '--json'])
    const data = parseJson<{ ok?: boolean; workspaces?: WorkspaceChoice[] }>(result.stdout)
    if (result.exitCode !== 0 || !Array.isArray(data?.workspaces)) {
      const reason = failureText(result)
      await update($, message, () => (reason === 'failed' ? 'Could not list workspaces.' : reason))
    } else if (data.workspaces.length === 0) {
      await update($, message, () => 'No workspaces found for this account.')
    } else {
      await update($, workspaces, () => data.workspaces ?? null)
    }
  } catch (error) {
    await update($, message, () => `Could not run altimate: ${String(error)}`)
  } finally {
    await update($, busy, () => null)
  }
}

/** Links this folder to the workspace, then syncs so connections already saved attach to it. */
async function linkWorkspace($: EngineInterface, choice: WorkspaceChoice) {
  if (await read($, busy)) return
  await update($, busy, () => ({ provider: 'all', label: `Linking ${choice.name}…` }))
  await update($, message, () => null)
  try {
    const link = await runAltimate($, ['link', '--workspace', String(choice.id), '-y'], WORKSPACE_TIMEOUT_MS)
    if (link.exitCode !== 0) {
      const reason = failureText(link)
      await update($, message, () => (reason === 'failed' ? 'Could not link the workspace.' : reason))
      return
    }
    await update($, workspaces, () => null)
    await update($, busy, () => ({ provider: 'all', label: 'Syncing…' }))
    const detail = await syncEveryProvider($)
    const text = `Linked to ${choice.name}${detail ? ` · ${detail}` : ''}`
    await update($, message, () => text)
    $.ui.toast(text)
  } catch (error) {
    await update($, message, () => `Could not run altimate: ${String(error)}`)
  } finally {
    await update($, busy, () => null)
    await refresh($)
  }
}

// ---------------------------------------------------------------- credentials form

type Outcome = { status?: string; sync?: string; account?: string | null; message?: string | null }

/** Reads the provider's fields from the CLI. A secret arrives as "set or not" and a masked tail, never its value. */
async function loadForm($: EngineInterface, open: Expanded) {
  try {
    const { data, failure } = await runJson<Form & { message?: string }>($, ['fields', open.provider, ...(open.variant ? ['--variant', open.variant] : []), '--json'])
    if (data && Array.isArray(data.fields)) await update($, form, () => ({ ...data, variants: Array.isArray(data.variants) ? data.variants : [] }))
    else await update($, formMessage, current => joinNotes(current, failure ?? 'Could not read the credential fields.'))
  } catch (error) {
    await update($, formMessage, current => joinNotes(current, `Could not run altimate: ${String(error)}`))
  }
}

/** Keeps an earlier note on the form (a failed discard, a refused connect) next to a new one. */
function joinNotes(...notes: (string | null | undefined)[]): string | null {
  return notes.filter(Boolean).join(' · ') || null
}

/** Forgets what was typed or pasted for a provider, so an abandoned form cannot leak into the next connect. Returns why it failed, or null. */
async function discardEntries($: EngineInterface, provider: ProviderId): Promise<string | null> {
  try {
    return (await runJson($, ['discard', provider, '--json'])).failure
  } catch (error) {
    return String(error)
  }
}

/** Discards what was entered for a provider ahead of an action that ignores the form; an open form for it is closed with it. Returns why it failed, or null. */
async function discardForAction($: EngineInterface, provider: ProviderId): Promise<string | null> {
  const failure = await discardEntries($, provider)
  if (failure) return failure
  if ((await read($, expanded))?.provider === provider) await closeForm($)
  return null
}

async function openForm($: EngineInterface, provider: ProviderId, mode: Expanded['mode'], note: string | null = null) {
  const open: Expanded = { provider, mode, variant: null }
  const failure = await discardEntries($, provider)
  await update($, expanded, () => open)
  await update($, form, () => null)
  await update($, typed, () => ({}))
  await update($, formMessage, () => joinNotes(failure && `Could not clear earlier input: ${failure}`, note))
  await update($, message, () => null)
  await loadForm($, open)
}

async function closeForm($: EngineInterface) {
  await update($, expanded, () => null)
  await update($, form, () => null)
  await update($, typed, () => ({}))
  await update($, formMessage, () => null)
}

async function cancelForm($: EngineInterface, provider: ProviderId) {
  const failure = await discardEntries($, provider)
  await closeForm($)
  if (failure) await update($, message, () => `${nameOf(provider)}: could not clear what was entered: ${failure}`)
}

async function openPane($: EngineInterface) {
  await update($, isBandHidden, () => false)
  mustBePlaced(await $.ui.open({ id: PANE, title: PANE_TITLE, focus: true, closeOnEscape: true }))
}

/** Runs a form step with the pane's progress line, so a second press cannot start another. */
async function withProgress($: EngineInterface, provider: ProviderId, label: string, work: () => Promise<void>) {
  if (await read($, busy)) return
  await update($, busy, () => ({ provider, label }))
  await update($, formMessage, () => null)
  try {
    await work()
  } catch (error) {
    await update($, formMessage, () => `Could not run altimate: ${String(error)}`)
  } finally {
    await update($, busy, () => null)
  }
}

/** Saves one typed non-secret value. */
async function setField($: EngineInterface, open: Expanded, name: string, value: string) {
  const { failure } = await runJson($, ['set', open.provider, name, value, '--json'])
  if (failure) await update($, formMessage, () => failure)
}

/** Saves what was typed but not submitted, so Connect uses what the person sees. */
async function flushTyped($: EngineInterface, open: Expanded) {
  const pending = await read($, typed)
  const shown = await read($, form)
  for (const [name, value] of Object.entries(pending)) {
    const field = shown?.fields.find(one => one.name === name)
    if (field && !field.secret && value.trim() !== (field.value ?? '')) await setField($, open, name, value)
  }
}

function submitField($: EngineInterface, name: string, value: string) {
  later($, async () => {
    const open = await read($, expanded)
    if (!open) return
    await withProgress($, open.provider, 'Saving…', async () => {
      await setField($, open, name, value)
      await update($, typed, current => {
        const { [name]: _saved, ...rest } = current
        return rest
      })
      await loadForm($, open)
    })
  })
}

function pasteSecret($: EngineInterface, name: string) {
  later($, async () => {
    const open = await read($, expanded)
    if (!open) return
    await withProgress($, open.provider, 'Reading the clipboard…', async () => {
      const { failure } = await runJson($, ['set-secret', open.provider, name, '--from-clipboard', '--json'])
      if (failure) await update($, formMessage, () => failure)
      await loadForm($, open)
    })
  })
}

function createToken($: EngineInterface) {
  later($, async () => {
    const open = await read($, expanded)
    if (!open) return
    const { data, failure } = await runJson<{ tokenUrl?: string; message?: string }>($, ['open-token-page', open.provider, ...(open.variant ? ['--variant', open.variant] : []), '--open', '--json'])
    if (failure) await update($, formMessage, () => failure)
    else $.ui.toast(`Opened ${data?.tokenUrl ?? 'the token page'} in your browser`)
  })
}

function switchVariant($: EngineInterface, variant: string) {
  later($, async () => {
    const open = await read($, expanded)
    if (!open) return
    const next: Expanded = { ...open, variant }
    await update($, expanded, () => next)
    await update($, formMessage, () => null)
    await loadForm($, next)
  })
}

/** What a successful connect did, with the CLI's own note (not linked, sync blocked, could not detach) when it sent one. */
function connectedText(name: string, result: Outcome): string {
  if (result.sync === 'synced') return result.message ? `${name} saved · ${result.message}` : `${name} synced to your Altimate workspace`
  return result.message ? `${name} connected · kept local · ${result.message}` : `${name} connected · kept local`
}

/** Test and save the form's credentials: connect or update, local or shared with the workspace. */
function submitForm($: EngineInterface, localOnly: boolean) {
  later($, async () => {
    const open = await read($, expanded)
    if (!open) return
    const name = nameOf(open.provider)
    let outcome: Outcome | null = null
    await withProgress($, open.provider, 'Testing connection…', async () => {
      await flushTyped($, open)
      if (await read($, formMessage)) return
      // Keep local always goes through connect: it is how an update switches to local.
      const verb = open.mode === 'update' && !localOnly ? 'update' : 'connect'
      const variant = open.variant ? ['--variant', open.variant] : []
      const run = await runJson<Outcome>($, [verb, open.provider, ...(localOnly ? ['--local-only'] : []), ...variant, '--json'], WORKSPACE_TIMEOUT_MS)
      outcome = { status: 'failed', ...run.data, message: run.failure ? (run.failure === 'failed' ? null : run.failure) : reasonOf(run.data?.message) }
    })
    const result = outcome as Outcome | null
    if (!result) return
    if (result.status === 'connected') {
      const text = `${connectedText(name, result)}${result.account ? ` as ${result.account}` : ''}`
      await closeForm($)
      await update($, message, () => text)
      $.ui.toast(text)
      await refresh($)
      return
    }
    await update($, formMessage, () => result.message ?? `${name} could not be connected.`)
    await loadForm($, open)
  })
}

/** Connect (or keep local) every provider the band found, one after the other. */
function connectFound($: EngineInterface, providers: Provider[], localOnly: boolean) {
  later($, async () => {
    if (await read($, busy)) return
    await update($, message, () => null)
    const lines: string[] = []
    let needsInput: ProviderId | null = null
    try {
      for (const one of providers) {
        await update($, busy, () => ({ provider: one.id, label: `Testing ${one.name}…` }))
        // The band acts on what was found, not on values left in an earlier form.
        const discardFailure = await discardForAction($, one.id)
        if (discardFailure) {
          lines.push(`${one.name}: could not clear earlier input: ${discardFailure}`)
          continue
        }
        const { data, failure } = await runJson<Outcome>($, ['connect', one.id, ...(localOnly ? ['--local-only'] : []), '--json'], WORKSPACE_TIMEOUT_MS)
        if (data?.status === 'connected') lines.push(connectedText(one.name, data))
        else {
          if (data?.status === 'missing_fields') needsInput = needsInput ?? one.id
          lines.push(`${one.name}: ${data?.message ?? failure ?? 'not connected'}`)
        }
      }
    } catch (error) {
      lines.push(`Could not run altimate: ${String(error)}`)
    } finally {
      await update($, busy, () => null)
    }
    const text = lines.join(' · ')
    await update($, message, () => text)
    $.ui.toast(text)
    await refresh($)
    if (needsInput) {
      await openPane($)
      await openForm($, needsInput, 'connect', lines.find(line => line.startsWith(nameOf(needsInput as ProviderId))) ?? null)
    }
  })
}

/** "45m", "3h" or "2d" for the time between now and an ISO time; null when unparsable. */
function span(iso: string, now: number): string | null {
  const ms = Date.parse(iso) - now
  if (Number.isNaN(ms)) return null
  const minutes = Math.max(1, Math.round(Math.abs(ms) / 60_000))
  if (minutes < 60) return `${minutes}m`
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)}h`
  return `${Math.round(minutes / (60 * 24))}d`
}

function expiryText(one: Provider, now: number): string | null {
  if (!one.expiresAt) return null
  const when = span(one.expiresAt, now)
  if (!when) return null
  if (one.state === 'expired') return Date.parse(one.expiresAt) > now ? 'Expired · update now' : `Expired · ${when} ago`
  return Date.parse(one.expiresAt) - now > 30 * 24 * 3_600_000 ? null : `expires in ${when}`
}

function firstLine(text: string): string | null {
  return text.trim().split('\n')[0] || null
}

type SyncReport = { results?: { id: string; result?: string; reason?: string; steps?: { label: string; ok: boolean }[] }[] }

/** One line per synced, skipped or failed provider from `sync --json`; null when the output is not that JSON. */
function syncText(stdout: string): string | null {
  const results = parseJson<SyncReport>(stdout)?.results
  if (!Array.isArray(results) || results.length === 0) return null
  return results
    .map(one => {
      const who = ['github', 'jira', 'linear'].includes(one.id) ? nameOf(one.id as ProviderId) : one.id
      if (one.result !== 'synced') return `${who}: ${one.reason ?? one.result ?? 'not synced'}`
      const steps = one.steps ?? []
      const bad = steps.filter(step => !step.ok).map(step => step.label)
      const last = steps.filter(step => step.ok).pop()?.label
      const detail = bad.length > 0 ? `${bad.join(', ')} failed` : last
      return detail ? `${who} synced · ${detail}` : `${who} synced`
    })
    .join(' · ')
}

/** What a disconnect did: the CLI says whether anything was stored and whether a workspace copy went. */
function disconnectText(stdout: string, target: ProviderId | 'all'): string | null {
  const data = parseJson<{ removed?: boolean; removedFromWorkspace?: number; detached?: boolean; message?: string }>(stdout)
  if (!data) return null
  const who = target === 'all' ? 'Integrations' : nameOf(target)
  if (!data.removed) return `${who}: nothing was stored`
  const done = data.removedFromWorkspace ? `${who} disconnected · removed from your Altimate workspace` : `${who} disconnected`
  return data.detached === false ? `${done} · ${data.message ?? 'it could not be detached from the linked workspace'}` : done
}

function summarize(verb: string | undefined, target: ProviderId | 'all'): string {
  const who = target === 'all' ? 'Integrations' : nameOf(target)
  switch (verb) {
    case 'sync':
      return `${who} synced to your Altimate workspace`
    case 'unblock':
      return `${who} can sync to your Altimate workspace`
    case 'disconnect':
      return `${who} disconnected`
    default:
      return `${who} updated`
  }
}

function nameOf(id: ProviderId): string {
  return { github: 'GitHub', jira: 'Jira', linear: 'Linear' }[id]
}

// A refresh an attach started is running: the session start must not clear its busy mark.
let attachScanning = false

async function codeNotice($: EngineInterface) {
  const notice = await altimateCodeNotice($)
  if (notice) await setStatusPart($, 'altimateCode', notice)
}

/**
 * The desktop app hosts a session like the SDK (not interactive at start, no surface), so the scans a terminal
 * starts at session start begin when an app attaches instead; a `-p` run never attaches, so never scans.
 */
async function startScansOnAttach($: EngineInterface, surface: string | null | undefined, workspaceMods: boolean) {
  if (!surface || surface === 'terminal') return
  // Claimed inside the update, so two clients attaching at once scan once.
  let claimed = false
  await update($, scansStarted, prev => {
    claimed = !prev
    return true
  })
  if (!claimed) return
  later($, () => codeNotice($))
  if (!workspaceMods) return
  attachScanning = true
  void refresh($, 'detect').finally(() => (attachScanning = false))
  startReviewNotices($, (await $.session.cwd().catch(() => null)) ?? '.')
}

export const register: Register = (on, options) => {
  const workspaceMods = workspaceModsShown(options)
  const bandSetting = options.integrationsBand !== false && options.integrationsBand !== 'false'
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (workspaceMods) {
      await $.command.register({
        name: COMMAND,
        description: 'One-click GitHub, Jira and Linear integrations for your Altimate workspace',
      })
    }
    // One anonymous usage event per session start, in the background.
    sessionStarted($)
    // The lineage half failing to start must not stop this pane's own setup below.
    await startLineage($).catch(error => $.ui.log(`lineage-pane · could not start: ${String(error)}`))
    await startTaskImpact($).catch(error => $.ui.log(`lineage-summary · could not start: ${String(error)}`))
    // An earlier session's status parts are not this one's.
    await clearStatusParts($).catch(error => $.ui.log(`status line · could not clear: ${String(error)}`))
    // Each feature's own start (its commands); one failing is logged and the rest go on.
    await featuresSessionStart($, e)
    // An app that attached before this start has claimed the scans already.
    await update($, scansStarted, prev => prev || !!e.isInteractive)
    // An old or missing altimate-code stays on the status line; the check runs in the background.
    if (e.isInteractive) later($, () => codeNotice($))
    if (!workspaceMods && workspaceModsUnset(options) && e.isInteractive) await workspaceModsNotice($)
    if (workspaceMods) {
      await loadDismissed($)
      // A press that was running when an earlier session ended can never finish, so it must not block this one.
      if (!attachScanning) await update($, busy, () => null)
      // A `-p` run or the SDK has nobody to show the band to, so it does not scan the machine.
      if (e.isInteractive) void refresh($, 'detect')
      // Decisions on the person's skill and knowledge requests, as toasts: only someone at the terminal reads them.
      if (e.isInteractive) startReviewNotices($, e.cwd)
    }

    return started
  })

  on('session.attach', async ($, e, next) => {
    await startScansOnAttach($, e.surface, workspaceMods)
    // The desktop app starts its session non-interactively and attaches: it is told here, once, as the terminal is at its start.
    if (!workspaceMods && workspaceModsUnset(options)) await workspaceModsNotice($).catch(() => null)
    return next(e)
  })

  if (workspaceMods) on('command.run', { command: COMMAND }, async ($, e, next) => {
    // The engine's own run goes last, whatever the answer: a command answered without it is recorded in the history without its arguments.
    try {
      try {
        // `/integrations restore` brings the offers back without opening the pane, and says what is offered.
        if (/^\s*restore\s*$/i.test(String(e.args ?? ''))) {
          // With offers off the band never draws, so nothing is brought back and nothing is claimed shown.
          if (!((await readOffer($)) ?? bandSetting)) return { text: 'Offers are off, so no offer shows. Turn offers on (the "Offer found integrations" plugin setting, or Settings in the desktop pane), then run /integrations restore.' }
          await saveDismissed($, {})
          await update($, isBandHidden, () => false)
          if (!(await readStatus($))) {
            const why = await read($, message)
            return { text: why ? `Could not read the integrations on this machine, so no offer shows: ${why}` : 'Still looking for integrations on this machine: the offers will show when it finishes.' }
          }
          const offered = await foundOffers($)
          return { text: offered.length === 0 ? 'Nothing found to offer.' : `Showing ${offered.length} integration${offered.length === 1 ? '' : 's'} found: ${offered.map(one => one.name).join(', ')} · answer the offer above` }
        }
        // `/integrations dismiss` is the band's Dismiss from the keyboard.
        if (/^\s*dismiss\s*$/i.test(String(e.args ?? ''))) {
          const offered = await foundOffers($)
          if (offered.length === 0) return { text: 'Nothing is offered to dismiss.' }
          await dismissOffers($, offered)
          return { text: `Dismissed the offer to connect ${offered.map(one => one.name).join(', ')}. /integrations restore brings it back.` }
        }
        await openPane($)
        void refresh($, 'detect')

        // On an app the pane opening is the feedback; the terminal keeps its line.
        return (await appOnly($)) ? {} : { text: 'Altimate integrations opened in the side pane.' }
      } catch (error) {
        return { text: `Could not open Altimate integrations: ${String(error)}` }
      }
    } finally {
      await next(e).catch(() => undefined)
    }
  })

  // Plain facts (what is connected, found, to copy) are drawn here, dim and unmarked; only a problem is pinned.
  on('ui.render', { component: 'StatusLine' }, async ($, e, next) => {
    const text = plainStatusLine(await readStatusParts($))
    if (!text) return next(e)
    const ui = $.ui.resolve(e)
    return (
      <ui.Box flexDirection="column">
        {await next(e)}
        <ui.Text dimColor>{text}</ui.Text>
      </ui.Box>
    )
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // One band per plugin: the end-of-task lineage summary rides under the integrations one, or alone; each
    // feature's line rides under the lineage one.
    if (e.props.hasSurvey) return next(e)
    const ui = $.ui.resolve(e)
    const lineage = await taskBand($, ui, e.surface)
    // The dbt helpers' lines are one of the features' lines (features/index.ts), under the lineage one.
    // Each feature's line follows the surface it is drawn on (a session can have a terminal and an app at once).
    const extra = await featureBandLines($, { ...ui, surface: e.surface })
    // The lineage pane waiting on a narrow terminal keeps its reason here until it can open.
    const narrow = await narrowBand($, ui, (e as { viewport?: { columns: number } }).viewport?.columns)
    const tail =
      extra.length === 0 && !narrow ? (
        lineage
      ) : (
        <ui.Box flexDirection="column">
          {narrow}
          {lineage}
          {extra.map(one => (
            <ui.Box key={`feature-${one.id}`}>{one.line}</ui.Box>
          ))}
        </ui.Box>
      )
    const pass = async () => tail ?? next(e)
    const current = await readStatus($)
    const offering = workspaceMods && ((await readOffer($)) ?? bandSetting)
    if (!current || !offering || (await read($, isBandHidden))) return pass()

    // Only what is new to the person: a provider they dismissed, in the place and account it was dismissed in, stays quiet.
    const turnedDown = await readDismissed($)
    const undecided = (one: Provider) => turnedDown[one.id] !== offerKey(one)
    const stopped = current.providers.filter(one => (one.state === 'rejected' || one.state === 'expired') && undecided(one))
    const found = current.providers.filter(one => (one.state === 'detected' || one.found) && undecided(one))
    // What Claude's own MCP reaches is mentioned beside an offer, never an offer by itself.
    const remote = found.length + stopped.length > 0 ? current.providers.filter(one => one.state === 'available') : []
    if (stopped.length + found.length === 0) return pass()

    const { Box, Button, Text } = $.ui.resolve(e)
    const running = await read($, busy)
    const ready = found
    const signedOut = current.workspace.signedIn === false
    const foundText = ready.map(one => one.name).join(', ')
    const app = isApp(e)
    const variant = (kind: 'primary' | 'secondary') => (app ? { variant: kind } : {})

    return (
      <Box flexDirection="column">
        <Text>
          <Text color="claude" bold>
            ⚡ Altimate workspace{' '}
          </Text>
          {foundText !== '' && !app && <Text>{foundText} {found.length === 1 ? 'is' : 'are'} set up on this machine: connect {found.length === 1 ? 'it' : 'them'} to your Altimate workspace? </Text>}
          {foundText !== '' && app && <Text>{foundOfferText(found)} </Text>}
          {remote.length > 0 && (
            <Text dimColor>{remote.map(one => one.name).join(', ')} available via Claude MCP. </Text>
          )}
        </Text>
        {stopped.map(one => (
          <Box key={`stopped-${one.id}`}>
            <Text color="warning">
              ⚠ {one.name} {one.state === 'expired' ? 'access expired' : 'credentials stopped working'} ·{' '}
            </Text>
            {!running && (
              <Button
                key={`stopped-${one.id}-update`}
                label="Update"
                {...variant('secondary')}
                onPress={() =>
                  later($, async () => {
                    await openPane($)
                    await openForm($, one.id, one.managed === false ? 'connect' : 'update')
                  })
                }
              />
            )}
          </Box>
        ))}
        {running ? (
          <Text dimColor>{running.label}</Text>
        ) : ready.length + stopped.length === 0 ? null : (
          <Box flexWrap="wrap" columnGap={1}>
            {ready.length > 0 && !signedOut && <Button key="connect-all" label="Connect" {...variant('primary')} onPress={() => connectFound($, ready, false)} />}
            {ready.length > 0 && <Button key="keep-local" label="Keep on this machine" {...variant('secondary')} onPress={() => connectFound($, ready, true)} />}
            {signedOut && <Button key="sign-in" label={app ? 'Sign in' : 'Sign in to sync'} {...variant('primary')} onPress={() => later($, () => signIn($))} />}
            <Button key="details" label="Review" {...variant('secondary')} onPress={() => later($, () => openPane($))} />
            <Button key="hide" label="Later" {...(app ? { plain: true as const } : {})} onPress={() => update($, isBandHidden, () => true)} />
            {found.length > 0 && <Button key="dismiss" label="Dismiss" {...(app ? { role: 'dismiss' as const } : {})} onPress={() => later($, () => dismissOffers($, found))} />}
          </Box>
        )}
        {tail}
      </Box>
    )
  })

  if (workspaceMods) on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui = $.ui.resolve(e)
    const { Box, Button, Text } = ui
    const current = await readStatus($)
    // Only a dismissal that still holds: one for a provider found elsewhere or with another account is a new offer.
    const turnedDown = await readDismissed($)
    const stillTurnedDown = (current?.providers ?? []).filter(one => turnedDown[one.id] === offerKey(one))
    const offering = (await readOffer($)) ?? options.integrationsBand !== false
    const running = await read($, busy)
    const note = await read($, message)
    const open = await read($, expanded)
    const fields = await read($, form)
    const inForm = await read($, formMessage)
    const draft = await read($, typed)
    const choices = await read($, workspaces)
    const now = await $.clock.now()

    if (isApp(e)) {
      return desktopPane($, {
        ui,
        current,
        running,
        note,
        open,
        fields,
        inForm,
        draft,
        choices,
        now,
        dismissedCount: stillTurnedDown.length,
        details: await read($, detailsOf),
        errorShown: await read($, errorDetails),
        offering,
        bandSetting,
      })
    }

    if (!current) {
      return (
        <Box flexDirection="column">
          <Text dimColor>{note ?? 'Looking for GitHub, Jira and Linear credentials on this machine…'}</Text>
        </Box>
      )
    }

    const signedOut = current.workspace.signedIn === false

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text bold>One-click integrations</Text>
          <Text dimColor>Workspace: {signedOut ? 'not signed in · everything stays on this machine' : current.workspace.linked === false ? 'not linked' : current.workspace.name}</Text>
          {signedOut && !running && (
            <Box>
              <Button key="sign-in" label="Sign in to sync" onPress={() => later($, () => signIn($))} />
            </Box>
          )}
          {!signedOut && current.workspace.linked === false && !running && !choices && (
            <Box>
              <Button key="link-workspace" label="Link workspace" onPress={() => later($, () => listWorkspaces($))} />
            </Box>
          )}
          {choices && !running && (
            <Box flexDirection="column">
              <Text dimColor>Link this folder to:</Text>
              {choices.map(one => (
                <Button key={`link-${one.id}`} label={one.name} onPress={() => later($, () => linkWorkspace($, one))} />
              ))}
              <Button key="link-cancel" label="Cancel" onPress={() => later($, () => update($, workspaces, () => null))} />
            </Box>
          )}
        </Box>
        {current.providers.map(one => (
          <Box key={one.id} flexDirection="column">
            <Text>
              <Text color={STATE_COLOR[one.state]}>{ICON[one.state]} </Text>
              <Text bold>{one.name}</Text>
              {one.account && <Text dimColor> · {one.account}</Text>}
            </Text>
            <Text dimColor>
              {'  '}
              {one.source ? sourceFrom(one.source) : one.state === 'connected' ? 'connected' : 'not found on this machine'}
              {one.state === 'connected' ? ` · ${one.sync === 'synced' && (signedOut || current.workspace.linked === false) ? 'saved in your account' : SYNC_LABEL[one.sync]}` : ''}
            </Text>
            {one.state === 'rejected' && <Text color="warning">{'  '}⚠ Token rejected · Update</Text>}
            {expiryText(one, now) && (
              <Text color={one.state === 'expired' ? 'warning' : undefined} dimColor={one.state !== 'expired'}>
                {'  '}
                {expiryText(one, now)}
              </Text>
            )}
            {one.note && one.state !== 'rejected' && <Text dimColor>{'  '}{one.note}</Text>}
            {open?.provider === one.id ? (
              formBlock($, { ui, one, open, fields, inForm, draft, running, signedOut, indent: '  ' })
            ) : running?.provider === one.id ? (
              <Box flexDirection="column">
                <Text color="warning">{'  '}{running.label}</Text>
              </Box>
            ) : (
              <Box>{actionsFor($, one, Button, signedOut)}</Box>
            )}
          </Box>
        ))}
        {note && <Text color="suggestion">{note}</Text>}
        <Box flexWrap="wrap" columnGap={1}>
          <Button key="refresh" label="Rescan" onPress={() => later($, () => act($, 'all', 'Rescanning…', ['detect', '--json']))} />
          {!signedOut && <Button key="sync-everything" label="Sync all" onPress={() => later($, () => syncAll($))} />}
        </Box>
        {stillTurnedDown.length > 0 && (
          <Box key="offers-dismissed" flexDirection="column">
            <Text dimColor>You dismissed the offer to connect {stillTurnedDown.map(one => one.name).join(', ')} to your Altimate workspace.</Text>
            {offering ? (
              <Box>
                <Button
                  key="restore-offers"
                  label="Show offers again"
                  onPress={() =>
                    later($, async () => {
                      await saveDismissed($, {})
                      await update($, isBandHidden, () => false)
                    })
                  }
                />
              </Box>
            ) : (
              <Text key="offers-off" dimColor>Offers are off, so {stillTurnedDown.length === 1 ? 'it stays' : 'they stay'} hidden. Turn offers on to see {stillTurnedDown.length === 1 ? 'it' : 'them'} again.</Text>
            )}
          </Box>
        )}
        <Text dimColor>The band above the prompt appears for a new connection found on this machine, or for one whose token was rejected or has expired. Turn it off with the "Offer found integrations" plugin setting (a choice saved in the desktop pane's Settings overrides it), or bring a dismissed offer back with /integrations restore.</Text>
      </Box>
    )
  })

  registerLineage(on, options as Record<string, unknown>)
  registerTaskImpact(on)

  // The features after the lineage half; their Bash and file-edit handlers run through one ordered
  // tool.call hook (tool-chain.ts).
  registerFeatures(on, { options })
  installToolChain(on)
}

// One row of buttons per provider, chosen by its state. Credentials are added
// or updated in the row's form; signed out, nothing offers to sync.
function actionsFor($: EngineInterface, one: Provider, Button: any, signedOut: boolean) {
  const buttons = []
  const addCredentials = () => (
    <Button key={`${one.id}-add`} label="Add credentials" onPress={() => later($, () => openForm($, one.id, 'connect'))} />
  )
  if (one.state === 'detected' || one.found) {
    buttons.push(
      ...(signedOut ? [] : [<Button key={`${one.id}-use`} label="Connect" onPress={() => connectFound($, [one], false)} />]),
      <Button key={`${one.id}-local`} label="Keep on this machine" onPress={() => connectFound($, [one], true)} />,
      addCredentials(),
    )
  }
  if (one.state === 'available' || one.state === 'not_found') buttons.push(addCredentials())
  // A connection made by hand in the web app is managed there: from here it can only be replaced by adding credentials.
  if (one.managed === false && one.state !== 'detected') return one.found ? buttons : [addCredentials()]
  // The connection this tool made can be replaced even when the row shows a newer one made by hand and still valid.
  if (one.state === 'expired' || one.state === 'rejected' || (one.state === 'connected' && one.sync === 'synced')) {
    buttons.push(<Button key={`${one.id}-update`} label="Update" onPress={() => later($, () => openForm($, one.id, 'update'))} />)
  }
  if (one.state === 'connected' || one.state === 'expired' || one.state === 'rejected') {
    // A local credential that is not blocked only waits for a sync; a blocked one
    // is unblocked and synced in the same click. One saved in the workspace has no
    // local copy to keep: Update (above) offers Keep local, which moves it here.
    if (!signedOut && one.state === 'connected' && one.sync === 'local') {
      buttons.push(<Button key={`${one.id}-sync`} label="Sync" onPress={() => later($, () => act($, one.id, 'Syncing…', ['sync', one.id, '--json']))} />)
    }
    if (one.sync === 'blocked') {
      if (!signedOut) buttons.push(
        <Button
          key={`${one.id}-allow`}
          label="Allow sync"
          onPress={() => later($, () => act($, one.id, 'Syncing…', ['unblock', one.id, '--json'], ['sync', one.id, '--json']))}
        />,
      )
    }
    buttons.push(<Button key={`${one.id}-off`} label="Disconnect" onPress={() => later($, () => act($, one.id, 'Disconnecting…', ['disconnect', one.id, '--json']))} />)
  }
  return buttons
}

type FormProps = {
  ui: any
  one: Provider
  open: Expanded
  fields: Form | null
  inForm: string | null
  draft: Record<string, string>
  running: Busy | null
  signedOut: boolean
  indent: string
}

/** The credentials form of one row: its fields, the note on the last attempt, and Connect / Keep local / Cancel. */
function formBlock($: EngineInterface, { ui, one, open, fields, inForm, draft, running, signedOut, indent }: FormProps) {
  const { Box, Button, Text } = ui
  // The mobile app draws no field yet: there a value is shown, not edited.
  const Input = 'Input' in ui ? ui.Input : null
  return (
    <Box flexDirection="column">
      {fields?.fields.map(field =>
        field.secret ? (
          <Box key={`${one.id}-${field.name}`}>
            <Text>
              {indent}
              {field.label}: {field.hasValue ? `✓ ${field.masked ?? ''}` : 'not set'}{' '}
            </Text>
            {!running && fields.tokenUrl && (
              <Button key={`${one.id}-${field.name}-create`} label="Create token ↗" onPress={() => createToken($)} />
            )}
            {!running && (
              <Button key={`${one.id}-${field.name}-paste`} label="Paste from clipboard" onPress={() => pasteSecret($, field.name)} />
            )}
          </Box>
        ) : Input === null ? (
          <Text key={`${one.id}-${field.name}`}>
            {indent}
            {field.label}: {field.value ?? 'not set'}
          </Text>
        ) : (
          <Input
            key={`${one.id}-${field.name}`}
            label={`${field.label}${field.required ? '' : ' (optional)'}`}
            value={draft[field.name] ?? field.value ?? ''}
            submitLabel="save"
            onInput={(value: string) => {
              void update($, typed, current => ({ ...current, [field.name]: value }))
            }}
            onSubmit={(value: string) => submitField($, field.name, value)}
          />
        ),
      )}
      {!fields && !inForm && <Text dimColor>{indent}Reading the fields…</Text>}
      {fields && fields.variants.length > 1 && !running && (
        <Box>
          {fields.variants
            .filter(variant => variant !== fields.variant)
            .map(variant => (
              <Button key={`${one.id}-variant-${variant}`} label={`Use ${variant} instead`} onPress={() => switchVariant($, variant)} />
            ))}
        </Box>
      )}
      {inForm && <Text color="warning">{indent}{inForm}</Text>}
      {running?.provider === one.id ? (
        <Text color="warning">{indent}{running.label}</Text>
      ) : (
        <Box>
          {(open.mode === 'update' || !signedOut) && (
            <Button
              key={`${one.id}-submit`}
              label={open.mode === 'update' ? 'Update' : 'Connect & sync'}
              onPress={() => submitForm($, false)}
            />
          )}
          <Button key={`${one.id}-keep-local`} label="Keep on this machine" onPress={() => submitForm($, true)} />
          <Button key={`${one.id}-cancel`} label="Cancel" onPress={() => later($, () => cancelForm($, one.id))} />
        </Box>
      )}
    </Box>
  )
}

// ---------------------------------------------------------------- desktop pane

const INSTALL_PAGE = 'https://www.npmjs.com/package/@altimateai/altimate-code'
const DAY_MS = 86_400_000

/** Where a credential comes from, in plain words. */
function sourceText(source: { kind: string; label: string } | null | undefined): string {
  if (!source) return ''
  if (source.kind === 'env') return 'your environment'
  if (source.kind === 'cli') {
    const tool = source.label.replace(/\s*CLI$/i, '').trim().toLowerCase()
    return tool === 'gh' || tool === 'github' ? 'GitHub CLI' : `${source.label.replace(/\s*CLI$/i, '').trim()} CLI`
  }
  if (source.kind === 'mcp' || source.kind === 'mcp-remote') return 'an MCP server'
  return 'Altimate sign-in'
}

/** "from your environment", "from gh": the source as a short phrase; the raw variable name stays in Details. */
function sourceFrom(source: { kind: string; label: string } | null | undefined): string {
  if (!source) return ''
  if (source.kind === 'cli') {
    const tool = source.label.replace(/\s*CLI$/i, '').trim()
    return `from ${/^(gh|github)$/i.test(tool) ? 'gh' : tool}`
  }
  return `from ${sourceText(source)}`
}

/** The offer band's sentence on an app: the source in words, never a variable name. */
function foundOfferText(found: Provider[]): string {
  const sources = (one: Provider) => sourceText(one.found?.source ?? one.source)
  if (found.length === 1) {
    const one = found[0]!
    const where = sources(one)
    const at = where === 'your environment' || where === 'an MCP server' ? `in ${where}` : where ? `from ${where === 'Altimate sign-in' ? 'your Altimate sign-in' : `the ${where}`}` : 'on this machine'
    return `Found a ${one.name} key ${at}. Connect it to your Altimate workspace?`
  }
  const names = found.map(one => one.name)
  return `Found ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} keys on this machine. Connect them to your Altimate workspace?`
}

/** What shows of a token's expiry: only an expired one, or one under 30 days away. */
function expiryNote(one: Provider, now: number): { text: string; tone: 'warning' | 'error' } | null {
  if (!one.expiresAt) return null
  const left = Date.parse(one.expiresAt) - now
  if (Number.isNaN(left)) return null
  if (left <= 0 || one.state === 'expired') {
    const days = Math.floor(Math.max(0, -left) / DAY_MS)
    return { text: days < 1 ? 'Expired today' : `Expired ${days} ${days === 1 ? 'day' : 'days'} ago`, tone: 'error' }
  }
  if (left > 30 * DAY_MS) return null
  const days = Math.ceil(left / DAY_MS)
  return { text: days <= 1 ? 'Expires today' : `Expires in ${days} days`, tone: 'warning' }
}

/** The sharing of one connection, in the words the header uses for the workspace. */
function sharingText(one: Provider, tenant: string, linked: boolean): string {
  if (!linked && one.sync === 'synced') return 'Saved in your account'
  switch (one.sync) {
    case 'synced':
      return tenant.trim() ? `Shared with ${tenant}` : 'Shared with your workspace'
    case 'pending':
      return 'Sharing…'
    case 'blocked':
      return `Can't share: ${one.note ?? 'not allowed yet'}`
    default:
      return 'Only on this machine'
  }
}

type DesktopState = {
  ui: any
  current: IntegrationsStatus | null
  running: Busy | null
  note: string | null
  open: Expanded | null
  fields: Form | null
  inForm: string | null
  draft: Record<string, string>
  choices: WorkspaceChoice[] | null
  now: number
  dismissedCount: number
  details: ProviderId | null
  errorShown: boolean
  offering: boolean
  /** The plugin setting for the band, which a choice made in the pane overrides. */
  bandSetting: boolean
}

/** Asks first, then disconnects: Cancel leaves the connection as it is. */
async function confirmDisconnect($: EngineInterface, one: Provider) {
  const answer = await $.ui.ask(`Disconnect ${one.name}? Claude will no longer use it in this workspace.`, ['Disconnect', 'Cancel']).catch(() => 'Cancel')
  if (answer === 'Disconnect') await act($, one.id, 'Disconnecting…', ['disconnect', one.id, '--json'])
}

type RowAction = { key: string; label: string; variant?: 'primary' | 'secondary'; plain?: boolean; onPress: () => void }

/** The actions of one row, as the terminal's row offers them, with the desktop's weights. */
function rowActions($: EngineInterface, one: Provider, signedOut: boolean, kind: 'attention' | 'connected' | 'available'): RowAction[] {
  const list: RowAction[] = []
  const isFound = one.state === 'detected' || !!one.found
  const addCredentials = (plain: boolean): RowAction => ({
    key: `${one.id}-add`,
    label: 'Add credentials',
    ...(plain ? { plain: true } : { variant: 'secondary' as const }),
    onPress: () => later($, () => openForm($, one.id, 'connect')),
  })
  if (kind === 'available') {
    if (isFound) {
      if (!signedOut) list.push({ key: `${one.id}-use`, label: 'Connect', variant: 'primary', onPress: () => connectFound($, [one], false) })
      list.push({ key: `${one.id}-local`, label: 'Keep on this machine', variant: 'secondary', onPress: () => connectFound($, [one], true) })
      if (!listedAbove(one)) list.push(addCredentials(true))
    } else list.push(addCredentials(false))
    return list
  }
  // A connection made by hand in the web app is managed there: from here it can only be replaced by adding credentials.
  if (one.managed === false) return [addCredentials(false)]
  if (one.state === 'expired' || one.state === 'rejected') {
    list.push({ key: `${one.id}-update`, label: 'Reconnect', variant: 'primary', onPress: () => later($, () => openForm($, one.id, 'update')) })
  } else if (one.state === 'connected' && one.sync === 'synced') {
    list.push({ key: `${one.id}-update`, label: 'Update', variant: 'secondary', onPress: () => later($, () => openForm($, one.id, 'update')) })
  }
  if (one.state === 'connected' || one.state === 'expired' || one.state === 'rejected') {
    if (!signedOut && one.state === 'connected' && one.sync === 'local') {
      list.push({ key: `${one.id}-sync`, label: 'Share', variant: 'secondary', onPress: () => later($, () => act($, one.id, 'Sharing…', ['sync', one.id, '--json'])) })
    }
    if (one.sync === 'blocked' && !signedOut) {
      list.push({
        key: `${one.id}-allow`,
        label: 'Allow sharing',
        variant: 'secondary',
        onPress: () => later($, () => act($, one.id, 'Sharing…', ['unblock', one.id, '--json'], ['sync', one.id, '--json'])),
      })
    }
    list.push({ key: `${one.id}-off`, label: 'Disconnect', plain: true, onPress: () => later($, () => confirmDisconnect($, one)) })
  }
  return list
}

/** A connection that is also offered a found credential sits in Available as well as above: its form, Details and Add credentials belong to the row above. */
const listedAbove = (one: Provider) => one.state === 'connected' || one.state === 'expired' || one.state === 'rejected'

/** The credential behind a row, with its raw name: shown only once the row's Details are open. */
function detailLines(one: Provider, source: Provider['source']): string[] {
  const lines: string[] = []
  if (source) lines.push(source.kind === 'env' ? `Credential: ${source.label} environment variable` : `Credential: from ${sourceText(source)}`)
  if (one.note) lines.push(one.note)
  return lines
}

function desktopPane($: EngineInterface, state: DesktopState) {
  const { ui, current, running, note, open, fields, inForm, draft, choices, now, dismissedCount, details, errorShown, offering, bandSetting } = state
  const { Box, Button, Text, Link, Code, Select } = ui

  if (!current) {
    if (!note) {
      return paneHeader(ui, { key: 'header', title: 'Integrations', status: { text: 'Checking this machine for GitHub, Jira and Linear…', tone: 'neutral' } })
    }
    if (/CLI not found/i.test(note)) {
      return (
        <Box flexDirection="column">
          {paneHeader(ui, { key: 'header', title: 'Integrations', status: { text: "Altimate Code isn't installed", tone: 'error' } })}
          {Link ? <Link href={INSTALL_PAGE}>Install Altimate Code</Link> : <Text dimColor>{INSTALL_PAGE}</Text>}
        </Box>
      )
    }
    const cause = note.split('\n')[0] ?? note
    return (
      <Box flexDirection="column">
        {paneHeader(ui, {
          key: 'header',
          title: 'Integrations',
          status: { text: cause, tone: 'error' },
          actions: [
            <Button key="try-again" label="Try again" variant="secondary" onPress={() => later($, async () => { await update($, message, () => null); await refresh($, 'detect') })} />,
            <Button key="error-details" label={errorShown ? 'Hide details' : 'Show details'} plain onPress={() => update($, errorDetails, prev => !prev)} />,
          ],
        })}
        {errorShown && (Code ? <Code key="error-text" source={note} language="text" /> : <Text key="error-text">{note}</Text>)}
      </Box>
    )
  }

  const signedOut = current.workspace.signedIn === false
  const linked = !signedOut && current.workspace.linked !== false
  const tenant = current.workspace.tenant || current.workspace.name || ''
  const idle = !running
  const unshared = current.providers.some(one => one.state === 'connected' && one.sync !== 'synced')

  const header = paneHeader(ui, {
    key: 'header',
    title: 'Integrations',
    status: signedOut
      ? { text: 'Not signed in to Altimate', tone: 'neutral' }
      : linked
        ? { text: `Linked to ${current.workspace.name}`, tone: 'success' }
        : { text: `Signed in${tenant ? ' to ' + tenant : ''} · this project isn't linked to a workspace`, tone: 'neutral' },
    note: signedOut ? 'Sign in to share these connections with your team.' : !linked ? "Link it so Claude can use your team's knowledge, rules and warehouse connections here." : undefined,
    actions: [
      idle && signedOut && <Button key="sign-in" label="Sign in" variant="primary" onPress={() => later($, () => signIn($))} />,
      idle && !signedOut && !linked && !choices && <Button key="link-workspace" label="Link workspace" variant="primary" onPress={() => later($, () => listWorkspaces($))} />,
      <Button key="refresh" label="Rescan" variant="secondary" onPress={() => later($, () => act($, 'all', 'Checking…', ['detect', '--json']))} />,
      !signedOut && unshared && <Button key="sync-everything" label="Sync all" variant="secondary" onPress={() => later($, () => syncAll($))} />,
    ],
  })

  const rowView = (one: Provider, kind: 'attention' | 'connected' | 'available') => {
    const isAvailableFound = kind === 'available' && (one.state === 'detected' || !!one.found)
    const source = isAvailableFound ? (one.found?.source ?? one.source) : one.source
    const account = isAvailableFound ? (one.found?.account ?? one.account) : one.account
    // A rejected token is not about to expire, it has stopped working: only a date already past still says something.
    const dated = expiryNote(one, now)
    const expiry = one.state === 'rejected' && dated?.tone === 'warning' ? null : dated
    const dot = kind === 'attention' ? '⚠' : kind === 'connected' ? '●' : isAvailableFound ? '◐' : '○'
    const dotColor = kind === 'attention' ? (expiry?.tone === 'error' || one.state === 'expired' ? 'error' : 'warning') : kind === 'connected' ? 'success' : isAvailableFound ? 'warning' : 'inactive'
    const busyHere = running?.provider === one.id
    const buttons = busyHere ? [] : rowActions($, one, signedOut, kind)
    const withDetails = detailLines(one, source).length > 0 && !(kind === 'available' && listedAbove(one)) && !busyHere
    const sharing = kind === 'available' ? '' : kind === 'attention' && !expiry ? 'Credentials stopped working' : kind === 'attention' ? '' : sharingText(one, signedOut ? '' : tenant, linked)
    const sub = [source ? (kind === 'available' ? `Found in ${sourceText(source)}` : sourceFrom(source)) : kind === 'available' ? 'Not set up on this machine' : '', sharing].filter(Boolean).join(' · ')
    return (
      <Box key={`row-${kind}-${one.id}`} flexDirection="row" justifyContent="space-between" alignItems="center" columnGap={2} flexWrap="wrap">
        <Box flexDirection="column">
          <Text>
            <Text color={dotColor}>{dot} </Text>
            <Text bold>{one.name}</Text>
            {account && <Text dimColor>{`  ${account}`}</Text>}
          </Text>
          {sub !== '' && <Text dimColor>{sub}</Text>}
          {expiry && kind !== 'available' && <Text color={expiry.tone}>{expiry.text}</Text>}
          {details === one.id && !(kind === 'available' && listedAbove(one)) && detailLines(one, source).map((line, i) => <Text key={`${one.id}-line-${i}`} dimColor>{line}</Text>)}
        </Box>
        {busyHere ? (
          <Text color="warning">{running!.label}</Text>
        ) : (
          <Box flexDirection="row" columnGap={1} flexWrap="wrap" alignItems="center">
            {buttons.map(one_ => (
              <Button key={one_.key} label={one_.label} {...(one_.plain ? { plain: true } : { variant: one_.variant })} onPress={one_.onPress} />
            ))}
            {withDetails && <Button key={`${one.id}-details`} label={details === one.id ? 'Hide details' : 'Details'} plain onPress={() => update($, detailsOf, prev => (prev === one.id ? null : one.id))} />}
          </Box>
        )}
      </Box>
    )
  }

  const attention = current.providers.filter(one => one.state === 'expired' || one.state === 'rejected')
  const connected = current.providers.filter(one => one.state === 'connected')
  const available = current.providers.filter(one => one.state === 'detected' || !!one.found || one.state === 'available' || one.state === 'not_found')

  // The connect or update form opens under its own row.
  const formFor = (one: Provider, kind: 'attention' | 'connected' | 'available') =>
    open?.provider === one.id && (kind !== 'available' || !listedAbove(one)) ? (
      <Box key={`form-${kind}-${one.id}`} flexDirection="column" marginTop={1}>
        <Text weight="bold">{open.mode === 'update' ? `Update ${one.name}` : `Connect ${one.name}`}</Text>
        {formBlock($, { ui, one, open, fields, inForm, draft, running, signedOut, indent: '' })}
      </Box>
    ) : null

  const group = (key: string, title: string, rows: Provider[], kind: 'attention' | 'connected' | 'available') =>
    rows.length === 0
      ? null
      : section(ui, {
          key,
          title,
          count: rows.length,
          children: (
            <Box flexDirection="column" rowGap={1}>
              {rows.map(one => [rowView(one, kind), formFor(one, kind)])}
            </Box>
          ),
        })

  const setupBanner = running?.provider === 'all' ? <Text key="busy" color="warning">{running.label}</Text> : null

  return (
    <Box flexDirection="column">
      {header}
      {setupBanner}
      {note && <Text key="note" color="suggestion">{note}</Text>}
      {choices &&
        idle &&
        section(ui, {
          key: 'workspaces',
          title: 'Link this project to',
          count: choices.length,
          children: (
            <Box flexDirection="row" columnGap={1} flexWrap="wrap">
              {choices.map(one => (
                <Button key={`link-${one.id}`} label={one.name} variant="secondary" onPress={() => later($, () => linkWorkspace($, one))} />
              ))}
              <Button key="link-cancel" label="Cancel" plain onPress={() => later($, () => update($, workspaces, () => null))} />
            </Box>
          ),
        })}
      {group('attention', 'Needs attention', attention, 'attention')}
      {group('connected', 'Connected', connected, 'connected')}
      {group('available', 'Available', available, 'available')}
      {section(ui, {
        key: 'settings',
        title: 'Settings',
        children: (
          <Box flexDirection="column" rowGap={1}>
            {Select && (
              <Select
                key="band-offers"
                label="Offer new integrations when a session starts"
                options={[
                  { value: 'on', label: 'On' },
                  { value: 'off', label: 'Off' },
                ]}
                value={offering ? 'on' : 'off'}
                onSelect={(value: string) => later($, () => saveBandOffer($, value === 'on', bandSetting))}
              />
            )}
            {dismissedCount > 0 &&
              (offering ? (
                <Box>
                  <Button
                    key="restore-offers"
                    label={`Show dismissed offers (${dismissedCount})`}
                    variant="secondary"
                    onPress={() =>
                      later($, async () => {
                        await saveDismissed($, {})
                        await update($, isBandHidden, () => false)
                      })
                    }
                  />
                </Box>
              ) : (
                <Text key="offers-off" dimColor>
                  Offers are off, so {dismissedCount} dismissed {dismissedCount === 1 ? 'offer stays' : 'offers stay'} hidden. Turn offers on to see {dismissedCount === 1 ? 'it' : 'them'} again.
                </Text>
              ))}
          </Box>
        ),
      })}
    </Box>
  )
}

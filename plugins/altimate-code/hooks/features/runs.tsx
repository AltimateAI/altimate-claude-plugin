// Runs: every dbt command Claude runs, with its results, in /runs.
//
// After a Bash call that ran dbt, each project's last run is read with `dbt_run_results` and recorded once
// (up to 50 runs per project, in `$.store`); `/runs` lists them in a pane, where a run can be
// opened, re-run, or its failures re-run through the prompt.
import { atom, read, update } from 'claude-code'
import type { Args, EngineInterface, EventResult, On, RenderElement, ToolCallResult } from 'claude-code'

import type { RunRecord, RunRow, RunsState } from '../../types'
import { later, runTool } from '../altimate-cli'
import { mustBePlaced, openTracked } from '../usage'
import { parseDbtCommand, type DbtInvocation } from '../dbt-command'
import type { BashCall, ContextLines, EditedFile, FileCall } from '../tool-chain'
import { desktopTable, type Cell } from '../desktop-table'
import { appOnly, causeLine, launcherMoves, projectDirOf, redactValues, scrubDbt, testLabelFromId, testParts, whenText, withoutValueFragment } from '../dbt-mods-core'
import { dbtModsScrubReady } from '../dbt-mods'
import { emptyState, isApp, paneHeader, section } from '../desktop-kit'
import type { BandUi, FeatureContext } from './index'

const PANE = 'altimate-runs'
const PANE_TITLE = 'dbt runs'
// The tab's name: short, so a pane's tab bar does not cut it.
const PANE_TAB = 'Runs'
const COMMAND = 'runs'
const PANE_SIZE = { columns: 90, rows: 30 }
const STORE_KEY = 'runs'

/** Runs kept for each project. */
export const MAX_RUNS = 50
/** Rows kept per run: failures first, then the rest. */
export const MAX_ROWS = 50
/** A stored message is cut to this many characters. */
export const MAX_MESSAGE = 300
/** The store's 4 MiB is shared by every feature of the plugin: the runs stay under a quarter of it, in bytes. */
export const MAX_STORE_BYTES = 1_000_000
/** Rows the pane draws for one run. */
const SHOWN_ROWS = 40
/** Models named in the line Claude gets, each at most this long. */
const NAMED = 5
const NAME_LENGTH = 80
/** The most the tool call may be held for. */
const READ_MS = 5000
/** A file's modification time is only so exact. */
const CLOCK_SLACK_MS = 1000

/** The dbt commands that write run_results.json. */
const WRITES_RESULTS = new Set(['build', 'run', 'test', 'seed', 'snapshot', 'compile', 'retry', 'clone'])
const PASSED = new Set(['success', 'pass', 'warn'])
const SKIPPED = new Set(['skipped', 'no-op'])

const runsAtom = atom({ plugin: 'altimate-code', key: 'runs' } as const, null, { shape: 'runs-1' })

/** What `dbt_run_results` returns, as the plugin reads it. */
export type RunView = {
  found?: boolean
  projectDir?: string | null
  invocationId: string | null
  command: string | null
  elapsedSec: number | null
  completedAt: string | null
  total: number
  passed: number
  failed: number
  skipped: number
  results: RunRow[]
}

/** A command as an app shows it: without the `cd <folder> &&` the plugin adds to replay it, or the environment assignments before dbt. */
export function shownCommand(line: string): string {
  let text = line.trim()
  for (;;) {
    const next = text.replace(/^cd\s+(?:'[^']*'|"[^"]*"|\S+)\s*&&\s*/, '').replace(/^[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+/, '')
    if (next === text) return text
    text = next
  }
}

/** The store's runs: session folder → newest first. */
type Held = Record<string, RunRecord[]>

const isFailure = (status: string) => !PASSED.has(status) && !SKIPPED.has(status)

/** Names come from the artifact; Claude gets them as plain identifiers, never as free text. */
const safeName = (name: string) => name.replace(/[^\w.-]/g, '_').slice(0, NAME_LENGTH)

// ---------------------------------------------------------------------------------------------------
// Which dbt command wrote the results, and where it ran
// ---------------------------------------------------------------------------------------------------

function normalize(path: string): string {
  const out: string[] = []
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (part === '.' || (part === '' && out.length > 0)) continue
    if (part === '..' && out.length > 0 && out[out.length - 1] !== '..') out.pop()
    else out.push(part)
  }
  return out.join('/') || '/'
}

/** What can move the shell: `cd`, `pushd`, `popd`, and what runs other text or scripts in the same shell. */
const MOVERS = new Set(['cd', 'pushd', 'popd', 'builtin', 'command', 'eval', 'source', '.'])
/** A mover anywhere in the text, also with its quotes and escapes taken out (`c\\d`, `"c"d`): without one the folder cannot have moved. */
const MOVES = /(?:^|[^\w./-])(?:cd|pushd|popd|builtin|command|eval|source)(?![\w./-])|(?:^|[;&|(\n])[ \t]*\.[ \t]/
const mayMove = (text: string) => MOVES.test(text) || MOVES.test(text.replace(/[\\'"]/g, ''))
/** Anything that makes shell text more than plain words: quotes, expansions, grouping, redirections, pipes, comments, escapes. */
const SHELL_SYNTAX = /['"`\\$(){}<>|#&~*?[\]!]/
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'for', 'case', 'esac', 'time'])

/**
 * Where the command runs after the `cd`s in `text` (what came before the dbt invocation), from `from`.
 * Only the plain form is read: statements split by `&&`, `;` or a new line, each either `cd <plain word>`
 * or plain words that cannot move the folder. Anything else around a `cd` (quotes, `$VAR`, `~`, a subshell,
 * a pipe or redirection, a comment, `if`, `cd -`, `pushd`) gives null: the folder is not guessed, the run is
 * not recorded. A `cd` that follows another command with `&&` is trusted only when the dbt invocation is
 * in the same `&&` chain, since the `cd` is skipped when that command fails.
 */
function moved(text: string, from: string): string | null {
  if (!mayMove(text)) return from
  const parts = text.split(/(&&|;|\n)/)
  let walk: Walk | null = { dir: from, pending: false, previous: 'start', carried: '' }
  for (let at = 0; walk && at < parts.length; at += 2) walk = advance(walk, parts[at]!, at === 0 ? '' : parts[at - 1]!)
  return walk && settled(walk, parts.length > 1 ? parts[parts.length - 2]! : '')
}

/** What `moved` has worked out after some statements: the folder, whether a `cd` that may be skipped is waiting on its `&&` chain, and the last statement's kind. */
type Walk = { dir: string; pending: boolean; previous: 'start' | 'cd' | 'other'; carried: string }

/** The walk after one more statement, which follows `before` (the separator in front of it); null when the folder can no longer be told. */
function advance(walk: Walk, statement: string, before: string): Walk | null {
  const text = statement.trim()
  // A line may continue after `&&`: the separator before the next statement is then still `&&`.
  const separator = walk.carried || before
  if (text === '') return separator === '&&' ? { ...walk, carried: '&&' } : walk
  if (separator !== '&&' && walk.pending) return null
  const first = /^\S*/.exec(text)![0]
  if (first === 'cd' || first === 'pushd' || first === 'popd') {
    const words = text.split(/\s+/)
    const target = words[1]
    if (first !== 'cd' || words.length !== 2 || SHELL_SYNTAX.test(text) || target!.startsWith('-')) return null
    return { dir: normalize(target!.startsWith('/') ? target! : `${walk.dir}/${target}`), pending: walk.pending || (separator === '&&' && walk.previous === 'other'), previous: 'cd', carried: '' }
  }
  if (SHELL_SYNTAX.test(text) || KEYWORDS.has(first) || text.split(/\s+/).some(word => MOVERS.has(word))) return null
  return { ...walk, previous: 'other', carried: '' }
}

/** The folder of a finished walk. The invocation follows the last separator: after a `;` it is outside the `&&` chain a conditional `cd` is in. */
const settled = (walk: Walk, lastSeparator: string): string | null => (walk.pending && lastSeparator !== '' && lastSeparator !== '&&' ? null : walk.dir)

/**
 * `moved(command.slice(0, end), from)` for many `end`s of one command, without reading the text before each from its start.
 * The statements before the one an `end` falls in are walked once, kept for the next `end`, and a prefix has a mover when an
 * earlier statement or its own statement has one; only the statement the `end` stops in is read again.
 */
export function movedBefore(command: string): (end: number, from: string) => string | null {
  const parts = command.split(/(&&|;|\n)/)
  // Where each statement (the even parts) begins.
  const starts: number[] = []
  for (let at = 0, offset = 0; at < parts.length; at++) {
    if (at % 2 === 0) starts.push(offset)
    offset += parts[at]!.length
  }
  const statementOf = (end: number) => {
    let low = 0
    let high = starts.length - 1
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if (starts[mid]! <= end) low = mid
      else high = mid - 1
    }
    return low
  }
  // The text of a statement with the separator character before it: the context a mover is read in.
  const windowOf = (statement: number, end: number) => command.slice(Math.max(0, starts[statement]! - 1), end)
  // Whether the statements before each one hold a mover.
  const earlier: boolean[] = [false]
  const movesBefore = (statement: number) => {
    while (earlier.length <= statement) earlier.push(earlier[earlier.length - 1]! || mayMove(windowOf(earlier.length - 1, starts[earlier.length]!)))
    return earlier[statement]!
  }
  // The walk before each statement, by the folder it starts from; null from the statement that made it unknown on.
  const walks = new Map<string, (Walk | null)[]>()
  const walkBefore = (from: string, statement: number) => {
    const known = walks.get(from) ?? [{ dir: from, pending: false, previous: 'start' as const, carried: '' }]
    walks.set(from, known)
    while (known.length <= statement) {
      const last = known[known.length - 1]
      known.push(last ? advance(last, parts[(known.length - 1) * 2]!, known.length === 1 ? '' : parts[(known.length - 1) * 2 - 1]!) : null)
    }
    return known[statement]!
  }
  // A command with no mover at all cannot have moved the folder at any `end`, except one that stops right after a word that is a mover when whole.
  const free = !mayMove(command)
  return (end, from) => {
    if (free && !/(?:cd|pushd|popd|builtin|command|eval|source)$/.test(command.slice(Math.max(0, end - 32), end).replace(/[\\'"]/g, ''))) return from
    const statement = statementOf(end)
    if (!movesBefore(statement) && !mayMove(windowOf(statement, end))) return from
    const walk = walkBefore(from, statement)
    const next = walk && advance(walk, command.slice(starts[statement], end), statement === 0 ? '' : parts[statement * 2 - 1]!)
    return next && settled(next, statement > 0 ? parts[statement * 2 - 1]! : '')
  }
}

const quote = (path: string) => (/^[\w./-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`)

/** A leading `NAME=value` that holds a secret is replayed as `NAME="$NAME"`: the value is never stored. */
const SECRET_ASSIGNMENT = /(^|\s)((?=[A-Za-z_])[A-Za-z0-9_]*(?:SECRET|TOKEN|PASS|PASSWORD|PWD|KEY|CREDENTIAL|AUTH)[A-Za-z0-9_]*)=((?:"(?:[^"\\]|\\.)*"|'[^']*'|\\.|[^\s"'\\])*)/gi
/** A `--vars` value that names a secret: the command is not recorded, since a replay would store and show it. */
const VARS_VALUE = /(?:^|\s)--vars(?:=|\s+)("(?:[^"\\]|\\.)*"|'[^']*'|\S+)/g
const SECRET_NAME = /(?:SECRET|TOKEN|PASS|PASSWORD|PWD|KEY|CREDENTIAL|AUTH)/i
/** The words a `--vars` key is made of (`apiKey`, `db_password`, `auth-token`), lower case. */
const keyWords = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
/** Words that name a secret wherever they sit in a key, also run into a longer word (`clientsecret`, `accesstoken`). */
const SECRET_PART = /secret|token|passw|pwd|credential|passphrase|authorization|authorisation/
/** A key run together from `api`, `private`... and `key` (`apikey`, `privatekey`). */
const KEY_COMPOUND = /(?:api|private|access|secret|encryption|signing|ssh|master|auth)keys?$/
/** `key: value` pairs of a flow-style `--vars` value (JSON or YAML); a nested mapping's own pairs are found in turn. */
const VARS_PAIR = /["']?([\w.-]+)["']?\s*:\s*("(?:[^"\\]|\\.)*"|'[^']*'|[^,}\s{[][^,}\r\n]*)/g
/** A key whose value is a mapping or a list: the key alone says whether the whole subtree is secret. */
const VARS_PARENT = /["']?([\w.-]+)["']?\s*:\s*[{[]/g
/**
 * Whether a `--vars` key names a secret. The words of the key (split on `_ - .` and camelCase) decide: `secret`, `token`,
 * `password`/`passwd`/`pwd`, `credential`, `passphrase` and `auth` are secret wherever they sit (`clientsecret` too, run together).
 * `key` and `pass` also name other things (`key_metric`, `pass_rate`), so they count only as the last word or the whole key
 * (`db_key`, `ssh_pass`, `apiKey`) or in a compound (`privatekey`): `key_metric` and `pass_rate` are not secret. A `key` that
 * follows a word naming a kind of dbt key (`unique_key`, `primary_key`, `partition_key`) is a column, not a secret.
 */
const KEY_KINDS = new Set(['unique', 'primary', 'foreign', 'surrogate', 'natural', 'business', 'partition', 'sort', 'dist', 'cluster', 'row', 'hash', 'composite', 'join', 'lookup'])
const keyIsSecret = (key: string) => {
  const words = keyWords(key)
  const joined = words.join('')
  const last = words[words.length - 1]
  return SECRET_PART.test(joined) || words.includes('auth') || words.includes('oauth') || last === 'pass' || ((last === 'key' || last === 'keys') && !KEY_KINDS.has(words[words.length - 2] ?? '')) || KEY_COMPOUND.test(joined)
}
/** A key that names a secret, unless its value is a number, a boolean or null: `token_limit: 3` holds none. */
const pairHoldsSecret = (key: string, value: string) => keyIsSecret(key) && !/^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|~)$/i.test(value.trim())
/** Whether a `--vars` value names a secret. A value that is no `key: value` mapping is tested as a whole text. */
const holdsSecret = (value: string) => {
  const pairs = [...value.matchAll(VARS_PAIR)]
  if ([...value.matchAll(VARS_PARENT)].some(parent => keyIsSecret(parent[1]!))) return true
  return pairs.length === 0 ? SECRET_NAME.test(value) : pairs.some(pair => pairHoldsSecret(pair[1]!, pair[2]!))
}
// A double-quoted value is read as the shell reads it, so `"{\"password\": \"x\"}"` is tested as `{"password": "x"}`.
const varsHoldSecret = (body: string) =>
  [...body.replace(/\\\r?\n\s*/g, ' ').matchAll(VARS_VALUE)].some(match => holdsSecret(match[1]!.startsWith('"') ? match[1]!.replace(/\\(.)/g, '$1') : match[1]!))
/** A password in the URL's user part: the URL holds a credential whatever it is named. */
const CREDENTIAL_URL = /:\/\/[^\s/:@"']*:[^\s@"']+@/
/** A URL's query parameters are judged like `--vars` keys (`authorization` is secret, `unique_key` and `author` are not), plus the signature spellings of signed URLs. */
const queryHoldsSecret = (text: string) =>
  [...text.matchAll(/:\/\/[^\s"']*/g)].some(url => [...url[0].matchAll(/[?&;]([\w.-]+)=/g)].some(name => keyIsSecret(name[1]!) || /(?:^|[._-])sig(?:nature)?$/i.test(name[1]!)))
const holdsCredentialUrl = (text: string) => CREDENTIAL_URL.test(text) || queryHoldsSecret(text)
const redactAssignments = (head: string) => head.replace(SECRET_ASSIGNMENT, (_all, space: string, name: string) => `${space}${name}="$${name}"`)
/** A value continued onto the next line (backslash, newline) is one word to the shell: joined before the secret is cut out. */
const redact = (head: string) => {
  const joined = head.replace(/\\\r?\n/g, '')
  const cut = redactAssignments(joined)
  return cut === joined ? head : cut
}

/** The flags `dbt retry` does not take from the run it retries. */
const VALUE = `"(?:[^"\\\\]|\\\\.)*"|'[^']*'|\\S+`
const KEPT_FLAGS = new RegExp(`(?:^|\\s)((?:--(?:project-dir|profiles-dir|target-path|defer-state|target|profile|vars)(?:=(?:${VALUE})|\\s+(?:${VALUE})))|(?:-t(?:\\s+(?:${VALUE})|[^\\s-]\\S*)))`, 'g')
/** `dbt retry` reads the results of the state folder when one is set (`--state`, `DBT_STATE`): the replay leaves it out so it reads the target folder. `--defer-state` only names the deferral's manifest and stays. */
const withoutState = (head: string) =>
  head
    .replace(/(^|\s)DBT_STATE=(?:"(?:[^"\\]|\\.)*"|'[^']*'|\\.|[^\s"'\\])*\s*/g, '$1')
    .replace(new RegExp(`(^|\\s)--state(?:=(?:${VALUE})|\\s+(?:${VALUE}))\\s*`, 'g'), '$1')
/** One dbt invocation that may have written the results. */
export type Invocation = {
  subcommand: string
  /** What Re-run fills in: `cd` to the folder it ran in, the command as written, a secret's value left out. */
  commandLine: string
  /** `dbt retry` with the launcher, the environment and the folder flags the command had. */
  retryLine: string
  /** A folder of the project the command ran in: where it ran, or the one `--project-dir` names. */
  projectDir: string
  /** Where the command sent its artifacts when it was not the project's own target folder (`--target-path`, `DBT_TARGET_PATH`). */
  targetPath: string | null
}

/** The dbt invocations of `command` that write run_results.json, in order. */
export function resultsInvocations(command: string, root: string, cwd: string = root): Invocation[] {
  const found: Invocation[] = []
  const movedTo = movedBefore(command)
  // Where each statement of the command begins (after a `&&`, `||`, `;`, newline or `|`): the text before an invocation is cut at the last one.
  const statementStarts = [0, ...[...command.matchAll(/&&|\|\||[;\n|]/g)].map(match => match.index! + match[0].length)]
  const statementAt = (end: number) => {
    let low = 0
    let high = statementStarts.length - 1
    while (low < high) {
      const mid = (low + high + 1) >> 1
      if (statementStarts[mid]! <= end) low = mid
      else high = mid - 1
    }
    return statementStarts[low]!
  }
  for (const one of parseDbtCommand(command)) {
    const subcommand = one.subcommand
    if (subcommand === null || !WRITES_RESULTS.has(subcommand)) continue
    const dir = movedTo(one.start, cwd)
    // A quoted subcommand is not told apart in the source text: the replay line could not be built from it.
    if (command.slice(one.subcommandEnd - subcommand.length, one.subcommandEnd) !== subcommand) continue
    const body = command.slice(one.subcommandEnd - subcommand.length, one.end)
    if (varsHoldSecret(command.slice(one.start, one.end))) continue
    // A launcher that changes its own working directory (`uv run --directory x dbt build`) runs dbt elsewhere: the folder is not guessed.
    // Only the text before `dbt` is looked at, so a flag-looking word inside a dbt option's value is not taken for one.
    if (launcherMoves(command.slice(one.start, one.subcommandEnd - subcommand.length))) continue
    // A prefix command (`env`, `time`) after an assignment: the replay would start without it, so it is not replayed.
    if (/(?:^|\s)[A-Za-z_]\w*=/.test(command.slice(statementAt(one.start), one.start))) continue
    // A URL with a password in it holds a credential whatever it is named.
    if (holdsCredentialUrl(command.slice(one.start, one.end))) continue
    const { dir: flagged, unknown } = projectDirOf(one.argv, one.env)
    // A folder that cannot be told, or a target folder the shell expands, is not guessed: the run is not recorded
    // rather than recorded for another project or replayed from another folder.
    if (dir === null || one.dynamic || unknown) continue
    const projectDir = flagged ? normalize(flagged.startsWith('/') ? flagged : `${dir}/${flagged}`) : dir
    // Always the folder: the session's shell may have moved by the time Re-run is pressed.
    const where = `cd ${quote(dir)} && `
    const head = redact(command.slice(one.start, one.subcommandEnd - subcommand.length))
    const kept = [...body.matchAll(KEPT_FLAGS)].map(match => match[1]!.trim())
    found.push({
      subcommand,
      commandLine: `${where}${head}${body}`.trim(),
      // `dbt retry` reads the results of the state folder when one is set: the environment's is left out so it reads the target folder.
      retryLine: `${where}${withoutState(head)}retry${kept.length ? ` ${kept.join(' ')}` : ''}`.trim(),
      projectDir,
      targetPath: one.targetPath,
    })
  }
  return found
}

/**
 * The invocation that wrote a file whose `args.which` is `written`: the last one of that subcommand
 * (`dbt run && dbt test` that stopped after the run wrote the run's file), else a retry.
 */
export function writer(invocations: readonly Invocation[], written: string | null): Invocation | null {
  if (written === null) return invocations[invocations.length - 1] ?? null
  return [...invocations].reverse().find(one => one.subcommand === written) ?? invocations.find(one => one.subcommand === 'retry') ?? null
}

// ---------------------------------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------------------------------

/** One run as it is kept: the counts of every node, the rows failures first, each message cut. */
export function toRecord(view: RunView, invocation: Pick<Invocation, 'commandLine' | 'retryLine'>, scrubbed: boolean): RunRecord | null {
  const completedAt = view.completedAt ?? ''
  // Without an invocation id the finish time stands in; it is only unique per project, so the project is part of it.
  const id = view.invocationId ?? (completedAt ? `${view.projectDir ?? ''}\u0000${completedAt}` : null)
  if (!id) return null
  const rows = [...view.results.filter(row => isFailure(row.status)), ...view.results.filter(row => !isFailure(row.status))]
  return {
    id,
    project: view.projectDir ?? '',
    commandLine: invocation.commandLine,
    retryLine: invocation.retryLine,
    command: view.command ?? 'dbt',
    elapsedSec: view.elapsedSec,
    completedAt,
    total: view.total,
    passed: view.passed,
    failed: view.failed,
    skipped: view.skipped,
    warned: view.results.filter(row => row.status === 'warn').length,
    // The CLI sends a bounded list of nodes: a warning past it is in the counts but not in the rows.
    ...(view.results.length < view.total ? { cut: true } : {}),
    rows: rows.slice(0, MAX_ROWS).map(row => {
      // A message may quote the profile: cleaned before it is cut, so no cut can leave part of a value. With the profile's
      // values not loaded there is nothing to clean it with, so it is not kept.
      // The CLI cuts a message at 2000 characters before it arrives: a value it cut no longer matches whole, so the start of one left at the end goes too.
      const message = row.message === null || !scrubbed ? null : row.message.length >= 2000 ? scrubDbt(withoutValueFragment(row.message)) : scrubDbt(row.message)
      return { ...row, message: message === null ? null : message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE)}…` : message }
    }),
  }
}

/** Newest first by completion (a tie keeps `run` ahead), at most MAX_RUNS of each project; the same invocation is never kept twice. */
export function withRun(runs: readonly RunRecord[], run: RunRecord): RunRecord[] {
  const kept = new Map<string, number>()
  const newestFirst = [run, ...runs.filter(one => one.id !== run.id)].sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt) || 0)
  return newestFirst.filter(one => {
    const count = (kept.get(one.project) ?? 0) + 1
    kept.set(one.project, count)
    return count <= MAX_RUNS
  })
}

/** The bytes `text` takes as UTF-8, which is what the store's limit counts. */
export function utf8Length(text: string): number {
  let bytes = 0
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4
      at++
    } else bytes += 3
  }
  return bytes
}

/** `held` cut to MAX_STORE_BYTES: the oldest run of the folder with the most runs goes first. */
export function fitStore(held: Held): Held {
  const next: Held = { ...held }
  while (utf8Length(JSON.stringify(next)) > MAX_STORE_BYTES) {
    const biggest = Object.keys(next).sort((a, b) => next[b]!.length - next[a]!.length)[0]
    if (!biggest) break
    next[biggest] = next[biggest]!.slice(0, -1)
    if (next[biggest]!.length === 0) delete next[biggest]
  }
  return next
}

/** The line Claude gets: "build: 41 ok, 2 errors: stg_orders, fct_sales". */
export function summaryLine(run: RunRecord): string {
  const names = run.rows.filter(row => isFailure(row.status)).slice(0, NAMED).map(row => safeName(row.name))
  const more = run.failed > names.length ? ` and ${run.failed - names.length} more` : ''
  return [
    `${safeName(run.command)}: ${run.passed} ok${run.cut ? `, ${MAY_WARN}` : ''}`,
    run.failed > 0 ? `${run.failed} error${run.failed === 1 ? '' : 's'}: ${names.join(', ')}${more}` : null,
    run.skipped > 0 ? `${run.skipped} skipped` : null,
  ]
    .filter(part => part !== null)
    .join(', ')
}

/** A command as the pane shows it: without the `cd <folder> &&` and the environment before dbt, and `dbt` for a launcher path such as `.venv/bin/dbt`. */
export function shortCommand(line: string): string {
  return shownCommand(line).replace(/(^|\s)(?:[^\s/]*\/)+dbt(?=\s|$)/g, '$1dbt')
}

/** A command wrapped at spaces to `width`, a quoted argument kept whole, the lines after the first indented; a token longer than the width keeps its own line. */
export function wrapCommand(text: string, width: number, indent = 2): string[] {
  const lines: string[] = []
  let line = ''
  for (const token of text.match(/(?:"[^"]*"|'[^']*'|\S)+/g) ?? []) {
    const lead = lines.length > 0 ? ' '.repeat(indent) : ''
    if (line === '') line = lead + token
    else if (line.length + 1 + token.length <= width) line += ` ${token}`
    else {
      lines.push(line)
      line = ' '.repeat(indent) + token
    }
  }
  if (line !== '') lines.push(line)
  return lines
}

/** A time as `5:43 PM`, with the date (`Dec 3, 5:43 PM`) when it is not on the same local day as `now`. */
export function shortWhen(iso: string, now: number): string {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  const time = at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(/[\u202f\u00a0]/g, ' ')
  return at.toDateString() === new Date(now).toDateString() ? time : `${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${time}`
}

type Tone = 'success' | 'error' | 'warning' | undefined

/** The icon and colour of a result: ✓ green passed, ✗ red failed, ! yellow warn, – grey skipped. */
export function statusMark(status: string): { icon: string; tone: Tone } {
  if (status === 'warn') return { icon: '!', tone: 'warning' }
  if (PASSED.has(status)) return { icon: '✓', tone: 'success' }
  if (SKIPPED.has(status)) return { icon: '–', tone: undefined }
  return { icon: '✗', tone: 'error' }
}

const warnedOf = (run: RunRecord) => run.warned ?? run.rows.filter(row => row.status === 'warn').length

/** Said wherever a run's passes are counted when the CLI sent only some of its nodes: the rest may have warned. */
const MAY_WARN = 'some may warn'

/** What a run came to, failures first: `✗ 1 failed`, `✓ 2 passed`, `! 1 warn`, `– 1 skipped`. */
export function outcomeParts(run: RunRecord): { text: string; tone: Tone }[] {
  const warned = warnedOf(run)
  const passed = Math.max(0, run.passed - warned)
  const parts: { text: string; tone: Tone }[] = []
  if (run.failed > 0) parts.push({ text: `✗ ${run.failed} failed`, tone: 'error' })
  if (passed > 0) parts.push({ text: `✓ ${passed} passed${run.cut ? `, ${MAY_WARN}` : ''}`, tone: run.cut ? undefined : 'success' })
  if (warned > 0) parts.push({ text: `! ${warned} warn`, tone: 'warning' })
  if (run.skipped > 0) parts.push({ text: `– ${run.skipped} skipped`, tone: undefined })
  return parts.length > 0 ? parts : [{ text: 'no results', tone: undefined }]
}

/** A run's result rows, failures first, then the rest in run order. */
export const orderedRows = (run: RunRecord): RunRow[] => [...run.rows.filter(row => isFailure(row.status)), ...run.rows.filter(row => !isFailure(row.status))]

/** A text cut in the middle with … to at most `max` characters. */
export function middleCut(text: string, max: number): string {
  if (text.length <= max) return text
  const keep = Math.max(1, max - 1)
  return `${text.slice(0, Math.ceil(keep / 2))}…${text.slice(text.length - Math.floor(keep / 2))}`
}

/** A result row's name: `accepted_values · stg_orders.status` for a generic test whose model the run lists, else the name cut in the middle. */
export function nodeLabel(row: RunRow, models: readonly string[], max: number): string {
  const name = row.name || testLabelFromId(row.uniqueId) || row.uniqueId
  const parts = row.name && row.uniqueId.startsWith('test.') ? testParts(row.name, row.uniqueId, models) : null
  return middleCut(parts?.test && parts.model ? `${parts.test} · ${parts.model}` : name, max)
}

// The words that run another command and may take assignments or options before it, with the options of each that take a value.
const LAUNCHER_VALUED: Record<string, RegExp> = {
  env: /^(?:-[uCS]|--(?:unset|chdir|split-string))$/,
  sudo: /^(?:-[ughpCDrtTU]|--(?:user|group|host|prompt|chdir|role|type|other-user|close-from))$/,
  nice: /^(?:-n|--adjustment)$/,
  exec: /^-a$/,
  time: /^(?:-[fo]|--(?:format|output))$/,
  command: /^$/,
  nohup: /^$/,
}

// One shell word: quoted parts (single, double, `\x`) and bare characters, so an option value with spaces stays whole.
const SHELL_WORD = String.raw`(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^\s'"\\;&])+`
const WORD_THEN_SPACE = new RegExp(`^(${SHELL_WORD})\\s+`)
const OPTION_THEN_SPACE = new RegExp(`^(-(?:${SHELL_WORD})?)\\s+`)

/** The launcher words at the start of `rest` (`sudo -u root env -i`) with their options and the values of those; null when it starts with none. */
function launcherRun(rest: string): string | null {
  let at = 0
  for (;;) {
    const word = WORD_THEN_SPACE.exec(rest.slice(at))
    if (!word || !LAUNCHER_VALUED[word[1]!]) break
    const valued = LAUNCHER_VALUED[word[1]!]!
    at += word[0].length
    for (let option = OPTION_THEN_SPACE.exec(rest.slice(at)); option; option = OPTION_THEN_SPACE.exec(rest.slice(at))) {
      at += option[0].length
      if (option[1] === '--') break
      if (valued.test(option[1]!)) at += WORD_THEN_SPACE.exec(rest.slice(at))?.[0].length ?? 0
    }
  }
  return at > 0 ? rest.slice(0, at) : null
}

const DBT_WORD = /(?:^|[\\/])dbt$/
const SPLIT_STRING = new RegExp(`(\\s-S\\s+|\\s--split-string(?:=|\\s+))(${SHELL_WORD})`, 'g')
const QUOTED_WORD = /^(?:'([^']*)'|"((?:[^"\\]|\\.)*)")$/

/** A word that is one quoted command line, as a nested shell takes it (`bash -c '…'`, `env -S '…'`), with its assignments masked; any other word as it is. */
function maskedWord(word: string): string {
  const split = /^(--split-string=)(.+)$/s.exec(word)
  if (split) return split[1] + maskedWord(split[2]!)
  const quoted = QUOTED_WORD.exec(word)
  // An unquoted word is an assignment (`-S A=v`, taken apart by the caller's own scan) or is left as it is.
  if (!quoted) return word.replace(/^([A-Za-z_][A-Za-z0-9_]*)=.+$/s, '$1=***')
  const quote = word[0]!
  return `${quote}${maskedEnvironment(quoted[1] ?? quoted[2]!)}${quote}`
}

// A word of a command line, and what separates one statement from the next (a pipe, a list, a group, a background `&`, a newline).
const LINE_WORD = new RegExp(String.raw`^(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^\s'"\\;&|()])+`)
const STATEMENT_END = /^\s*(?:&&|\|\||[;|&(\n])\s*/

/**
 * A command with the value of each shell assignment (`NAME=value`) masked, in every statement of the line: a stored line may hold a secret under a name no one can tell.
 * Each statement is read up to its dbt word, and the words after dbt (its options and quoted arguments) are left as written until the statement ends.
 */
export function maskedEnvironment(line: string): string {
  let rest = line.trim()
  let out = ''
  let afterDbt = false
  while (rest) {
    const end = STATEMENT_END.exec(rest)
    const space = end ? null : /^\s+/.exec(rest)
    const lead = end || space || afterDbt ? null : launcherRun(rest)
    const word = end || space || lead ? null : LINE_WORD.exec(rest)?.[0]
    const taken = end?.[0] ?? space?.[0] ?? lead ?? word ?? rest[0]!
    if (end) afterDbt = false
    out += lead ? lead.replace(SPLIT_STRING, (_all, option: string, value: string) => `${option}${maskedWord(value)}`) : word && !afterDbt ? (DBT_WORD.test(word) ? word : maskedWord(word)) : taken
    if (word && DBT_WORD.test(word)) afterDbt = true
    rest = rest.slice(taken.length)
  }
  return out
}

/** What Explain sends: the failed nodes of a run with their messages, cleaned of profile values first. */
export function explainPrompt(commandLine: string, failedRows: readonly RunRow[]): string {
  return `The dbt command \`${redactValues(maskedEnvironment(commandLine))}\` had ${failedRows.length} failure${failedRows.length === 1 ? '' : 's'}:\n${failedRows.slice(0, 5).map(row => `- ${safeName(row.name)}: ${causeLine(scrubDbt(withoutValueFragment(row.message ?? '')), 200)}`).join('\n')}\n\nExplain why each failed and what would fix it. Do not change any file.`
}

/** The prompt a Re-run fills: the command in a fence. */
const asked = (command: string) => `Run this command:\n\`\`\`\n${command}\n\`\`\``

const seconds = (value: number | null) => (value === null ? '-' : `${value < 10 ? value.toFixed(1) : Math.round(value)}s`)

async function held($: EngineInterface): Promise<Held> {
  const value = await $.store.get(STORE_KEY)
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Held) : {}
}

/** The pane's runs for `root`, from the store. */
async function load($: EngineInterface, root: string, open: string | null = null) {
  const runs = (await held($))[root] ?? []
  await update($, runsAtom, () => ({ root, runs, open }))
}

/** The Bash calls in flight that run dbt, whatever folder they work in: when each started, by tool-use id. */
const started = new Map<string, { at: number; cwd: string; writes: boolean; operation: boolean}>()
/** The dbt calls that just ended: a run is recorded only when no other dbt call overlapped it. */
const finished: Array<{ at: number; ended: number }> = []
/** A call in flight longer than this is taken as one that never ended (refused or cancelled), so it stops holding back later calls. */
const IN_FLIGHT_MS = 60 * 60 * 1000
/** What Claude is told when a run was left out because dbt commands overlapped. */
export const OVERLAP_LINE = 'run not recorded: overlapping dbt commands'
/** Whether the command runs dbt at all, with any subcommand. */
export const runsDbt = (command: string) => parseDbtCommand(command).length > 0
/**
 * `dbt run-operation`, `dbt show` and `dbt docs generate` replace run_results.json too, and `dbt clean` deletes it: they are no run
 * to record, but the stored runs can no longer be retried from the file.
 */
const isOperation = (command: string, one: DbtInvocation) =>
  one.subcommand === 'run-operation' || one.subcommand === 'clean' || one.subcommand === 'show' || (one.subcommand === 'docs' && /^\s+generate(?=\s|$)/.test(command.slice(one.subcommandEnd, one.end)))
export const runsOperation = (command: string) => parseDbtCommand(command).some(one => isOperation(command, one))
/** Whether the command runs a dbt subcommand that writes run_results.json, whatever folder or project it names. */
export const writesResults = (command: string) => parseDbtCommand(command).some(one => one.subcommand !== null && WRITES_RESULTS.has(one.subcommand))
/** Whether the call hands dbt to the background: the tool returns at once, the command is still running. */
const isBackground = (e: BashCall) => (e as { run_in_background?: unknown }).run_in_background === true || /(?<![&>|])&(?![&>])/.test(e.command.replace(/"(?:[^"\\]|\\.)*"|'[^']*'|\\./g, ' '))
/** The host moved the call to the background: its result names the task (`result.result.backgroundTaskId`). */
const hostBackgrounded = (result: ToolCallResult | undefined) => {
  const inner = (result as { result?: { backgroundTaskId?: unknown } } | undefined)?.result
  return inner?.backgroundTaskId !== undefined || (result as { backgroundTaskId?: unknown } | undefined)?.backgroundTaskId !== undefined
}
/**
 * The artifact folder a call writes to, as one string: where dbt puts run_results.json. Documented limits: a `target-path`
 * set only in dbt_project.yml or the profile is not seen (two projects sharing one folder through it are not told apart),
 * and a dbt command run by a process outside the session cannot be seen at all.
 */
const folderOf = (one: Invocation) =>
  normalize(one.targetPath === null ? `${one.projectDir}/target` : one.targetPath.startsWith('/') ? one.targetPath : `${one.projectDir}/${one.targetPath}`)
const startKey = (e: BashCall) => e.tool_use_id

/** Store updates one after another, so two recordings never overwrite each other's runs. */
let storing: Promise<unknown> = Promise.resolve()
const serially = <T,>(work: () => Promise<T>): Promise<T> => {
  const run = storing.then(work, work)
  storing = run.catch(() => {})
  return run
}

const readable = (metadata: unknown): RunView | null => {
  const view = metadata as RunView | null
  return view && Array.isArray(view.results) && typeof view.total === 'number' && typeof view.failed === 'number' ? view : null
}

/**
 * Reads the last run of one project (and target folder) and keeps it when this call wrote it, else null.
 * `invocations` are the call's own for that folder: the file on disk is the last one's.
 */
async function readRun(
  $: EngineInterface,
  invocations: Invocation[],
  all: Invocation[],
  began: number,
  ended: number,
  scrubbed: boolean,
  until: number,
): Promise<{ run: RunRecord; order: number } | null> {
  const last = invocations[invocations.length - 1]!
  const args = { project_dir: last.projectDir, ...(last.targetPath ? { target_path: last.targetPath } : {}) }
  // The CLI's answer carries the rows: the plugin's MCP server offers only a fixed set of tools.
  const result = await runTool($, 'dbt_run_results', args, { until, cliOnly: true })
  const view = result.ok ? readable(result.metadata) : null
  // An answer that cannot be read does not say whether this call replaced the file: that is unknown, not "nothing written".
  if (!view) throw new Error('the artifact could not be read')
  if (view.found === false || !view.completedAt) return null
  // A file older than the call is one this call did not write (dbt stopped before it ran anything);
  // one newer than the call is another command's, which would be recorded with this call's command line.
  const wrote = Date.parse(view.completedAt)
  if (wrote > ended + CLOCK_SLACK_MS) throw new Error('the artifact is newer than this call')
  if (wrote < began - CLOCK_SLACK_MS) return null
  const written = writer(invocations, view.command)
  const run = written ? toRecord(view, written, scrubbed) : null
  return run && written ? { run: { ...run, folder: folderOf({ ...written, projectDir: view.projectDir ?? written.projectDir }) }, order: all.lastIndexOf(written) } : null
}

/** Counts the clearings: a recording that began before one stores its run without a retry command. */
let cleared = 0
/** The artifact on disk may now be a run that was not recorded: the stored runs of the project can no longer be retried from it. */
async function clearRetries($: EngineInterface): Promise<void> {
  cleared++
  await serially(async () => {
    const all = await held($)
    const root = await $.session.root()
    const kept = all[root]
    if (!kept?.some(one => one.retryLine)) return
    const next = fitStore({ ...all, [root]: kept.map(one => ({ ...one, retryLine: '' })) })
    await $.store.set(STORE_KEY, next)
    await update($, runsAtom, prev => (prev?.root === root ? { ...prev, runs: next[root] ?? [] } : prev))
  }).catch(() => {})
}

/** Reads each project's last run that this call wrote and records them; Claude gets one line each, or null. */
async function record($: EngineInterface, e: BashCall, result?: ToolCallResult): Promise<string | null> {
  // The count of clearings this call has seen: its own that leave its artifact retryable are added, only another call's differ.
  let clearedAtStart = cleared
  const ended = await $.clock.now()
  // The bookkeeping below is one block with no await in it: two calls ending together each see the other.
  const began = started.get(startKey(e))
  // A backgrounded call returns at once while dbt keeps running: it stays in flight (until the limit) and records nothing.
  // The host may also move a long call to the background after the fact; its result then names the task.
  if (isBackground(e) || hostBackgrounded(result)) {
    // It keeps running and may replace the artifact any time: stored runs can no longer be retried from it.
    if (began?.writes || began?.operation) await clearRetries($)
    return null
  }
  started.delete(startKey(e))
  if (began === undefined) return null
  // Any other dbt call that ran at the same time, in any folder, may have written the file this call would read: whose
  // artifact it is cannot be told, so nothing is recorded and Claude is told so. Never a guess.
  // One counts for as long as it could still have been running at some point of this call: from its start up to the limit after it.
  const live = [...started.values()].filter(other => other.at > began.at - IN_FLIGHT_MS && other.at <= ended)
  const overlapped =
    // One that ran longer than the limit is itself taken as never ended, so what ran meanwhile is no longer known.
    ended - began.at > IN_FLIGHT_MS ||
    live.length > 0 ||
    finished.some(other => other.ended > began.at && other.at < ended)
  const entry = { at: began.at, ended }
  finished.push(entry)
  // Kept back to the oldest call still running, never past the limit.
  const cutoff = Math.max(ended - IN_FLIGHT_MS, Math.min(ended, ...live.map(other => other.at)))
  while (finished.length > 500 || (finished[0] && finished[0].ended < cutoff)) finished.shift()
  if (began.operation) {
    await clearRetries($)
    // An operation before the last command that writes results leaves that command's own artifact retryable.
    const calls = parseDbtCommand(e.command)
    const lastWrite = Math.max(-1, ...calls.filter(one => one.subcommand !== null && WRITES_RESULTS.has(one.subcommand)).map(one => one.start))
    if (!calls.some(one => isOperation(e.command, one) && one.start > lastWrite)) clearedAtStart++
  }
  if (!began.writes) return null
  if (overlapped) {
    await clearRetries($)
    return OVERLAP_LINE
  }
  const root = await $.session.root()
  const invocations = resultsInvocations(e.command, root, began.cwd)
  // A call whose folder cannot be told may still have written: what was recorded before can no longer be retried from the file.
  if (parseDbtCommand(e.command).filter(one => one.subcommand !== null && WRITES_RESULTS.has(one.subcommand)).length > invocations.length) {
    await clearRetries($)
    return null
  }
  // The profile's values are loaded before any message is kept: a load still running (the call's own start gave up waiting for it) is waited for here.
  const scrubbed = await dbtModsScrubReady($, e, began.cwd ?? root)
  // The wait for the values is not part of the read's time.
  const until = (await $.clock.now()) + READ_MS
  const mine = [...new Set(invocations.map(folderOf))]
  // Several invocations writing one artifact folder (`dbt build -s a && dbt build -s b`, a retry beside another command):
  // the file cannot say which one ran when a chain stops early, so nothing is recorded, whether the file can be read or not.
  const groups = mine.map(folder => invocations.filter(one => folderOf(one) === folder))
  if (groups.some(group => group.length > 1 && (new Set(group.map(one => one.subcommand)).size < group.length || group.some(one => one.subcommand === 'retry')))) {
    await clearRetries($)
    return null
  }
  // One read for each folder, at the same time: a slow one does not take the others' time, a failed one does not stop them.
  let unreadable = false
  const read = await Promise.all(
    mine.map(folder =>
      readRun($, invocations.filter(one => folderOf(one) === folder), invocations, began.at, ended, scrubbed, until).catch(() => {
        unreadable = true
        return null
      }),
    ),
  )
  // The read took time: another dbt call that started after this one ended and has finished since may have replaced the artifact
  // meanwhile (one still running writes when it ends, and is told so then), and the file would then be recorded under this call's command line. Nothing is recorded, and Claude is told so.
  const readEnded = await $.clock.now()
  entry.ended = readEnded
  // A call still running that started after this one ended and writes results may have replaced the artifact as well.
  if (finished.some(other => other !== entry && other.at >= ended) || [...started.values()].some(other => (other.writes || other.operation) && other.at >= ended)) {
    await clearRetries($)
    return OVERLAP_LINE
  }
  // This call may have replaced the artifact and it could not be read: what was recorded can no longer be retried from it.
  if (unreadable) {
    await clearRetries($)
    // Only the folder that could not be read is unknown: the runs read from the others keep their retry command.
    clearedAtStart++
  }
  // Two spellings of one folder read one file: when the later invocation stopped before it wrote, the file is the earlier one's,
  // and the file cannot say which it is, so (as for two commands writing one folder) nothing is recorded.
  const latest = new Map<string, { run: RunRecord; order: number }>()
  let aliased = false
  for (const one of read) {
    if (!one) continue
    if (latest.has(one.run.id)) aliased = true
    if ((latest.get(one.run.id)?.order ?? -1) < one.order) latest.set(one.run.id, one)
  }
  if (aliased) {
    await clearRetries($)
    return null
  }
  // Oldest first, so the history stays newest first.
  const runs = [...latest.values()].map(one => one.run).sort((a, b) => Date.parse(a.completedAt) - Date.parse(b.completedAt))
  if (runs.length === 0) return null
  const lines = await serially(async () => {
    const all = await held($)
    let kept = all[root] ?? []
    const noted: string[] = []
    for (let run of runs) {
      // The same file as the last recording: nothing new was written.
      if (kept.find(one => one.project === run.project)?.id === run.id) continue
      // The file this run was read from replaces what another run left there, so that run's retry would read this one; a run
      // older than one already kept there is not the file's content any more, and has no retry itself.
      const at = Date.parse(run.completedAt)
      const sameFile = (one: RunRecord) => !!run.folder && one.folder === run.folder && one.id !== run.id
      const stale = kept.some(one => sameFile(one) && Date.parse(one.completedAt) > at)
      kept = kept.map(one => (sameFile(one) && one.retryLine && Date.parse(one.completedAt) <= at ? { ...one, retryLine: '' } : one))
      if (stale) run = { ...run, retryLine: '' }
      kept = withRun(kept, cleared === clearedAtStart ? run : { ...run, retryLine: '' })
      noted.push(summaryLine(run))
    }
    if (noted.length === 0) return noted
    const next = fitStore({ ...all, [root]: kept })
    await $.store.set(STORE_KEY, next)
    await update($, runsAtom, prev => (prev?.root === root ? { ...prev, runs: next[root] ?? [] } : prev))
    return noted
  })
  return lines.length > 0 ? lines.join('\n') : null
}

/** Adds this feature's own hooks. */
export function register(on: On, context: FeatureContext) {
  on('command.run', { command: COMMAND }, async ($, e, next) => {
    // The engine's own run goes last, whatever the answer: a command answered without it is recorded in the history without its arguments.
    try {
      try {
        // A list that cannot be read is a pane that could not open: counted as failed too.
        mustBePlaced(
          await openTracked($, 'runs', async () => {
            await load($, await $.session.root())
            return $.ui.open({ id: PANE, title: PANE_TAB, ...PANE_SIZE, focus: true, closeOnEscape: true })
          }),
        )
      } catch (error) {
        return { text: `Could not open the dbt runs: ${String(error)}` }
      }
      // On an app the pane opening is the feedback.
      return (await appOnly($)) ? {} : { text: 'The dbt runs are open.' }
    } finally {
      await next(e).catch(() => undefined)
    }
  }).catch(() => undefined)

  // The arrow keys move the focus ring over the result rows: the row it lands on is the selected one.
  on('ui.focus', { requestId: PANE }, async ($, e, next) => {
    const element = (e as { element?: string; key?: string }).element ?? (e as { key?: string }).key
    const index = typeof element === 'string' && /^row-\d+$/.test(element) ? Number(element.slice('row-'.length)) : null
    const state = index === null ? null : await read($, runsAtom)
    if (index !== null && state?.open && (state.selected ?? 0) !== index) await update($, runsAtom, prev => (prev ? { ...prev, selected: index, note: null } : prev))
    return next(e)
  }).catch(() => undefined)

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    // Per render: the desktop's text is proportional, so its tables are drawn on the monospaced cell.
    const onDesktop = isApp(e)
    const state = await read($, runsAtom)
    const runs = state?.runs ?? []
    const open = state?.open ? runs.find(run => run.id === state.open) : undefined
    const show = (open: string | null) => update($, runsAtom, prev => (prev ? { ...prev, open, selected: 0, note: null } : prev))
    const select = (index: number) => update($, runsAtom, prev => (prev ? { ...prev, selected: index, note: null } : prev))
    const fill = (text: string) => $.prompt.fill({ text, mode: 'replace' })

    if (onDesktop) {
      const now = await $.clock.now()
      const target = open ?? runs[0]
      const failedRows = target ? target.rows.filter(row => isFailure(row.status)) : []
      const latest = !!target && runs.find(one => one.project === target.project)?.id === target.id
      const outcome = (run: RunRecord) => outcomeParts(run).map(part => part.text).join(', ')
      const tone = (run: RunRecord) => (run.failed > 0 ? ('error' as const) : warnedOf(run) > 0 ? ('warning' as const) : run.cut ? undefined : ('success' as const))
      const actions = target
        ? [
            latest && target.failed > 0 && target.retryLine ? <Button key="runs-retry" variant="primary" label="Re-run failed" onPress={() => fill(asked(target.retryLine))} /> : null,
            <Button key="runs-rerun" variant="secondary" label="Re-run" onPress={() => fill(asked(target.commandLine))} />,
          ]
        : []
      if (!target) {
        return (
          <Box key="runs" flexDirection="column">
            {paneHeader({ Box, Text }, { key: 'runs-header', title: PANE_TITLE })}
            {emptyState({ Box, Text }, { key: 'runs-empty', title: 'No dbt runs in this session yet.', body: 'Runs Claude starts show up here.' })}
          </Box>
        )
      }
      const header = paneHeader(
        { Box, Text },
        open ? { key: 'runs-header', title: PANE_TITLE } : { key: 'runs-header', title: PANE_TITLE, status: { text: `Last: dbt ${target.command} · ${outcome(target)}`, tone: tone(target) }, actions },
      )
      if (!open) {
        return (
          <Box key="runs" flexDirection="column">
            {header}
            {section({ Box, Text }, {
              key: 'runs-list',
              title: 'Runs',
              count: runs.length,
              children: desktopTable(
                { Box, Text },
                {
                  key: 'runs-table',
                  headers: ['Command', 'When', 'Time', 'Result'],
                  max: [20, 12, 8, 30],
                  rows: runs.map(run => [{ node: <Button key={`run-${run.id}`} label={`${statusMark(run.failed > 0 ? 'fail' : warnedOf(run) > 0 ? 'warn' : 'pass').icon} dbt ${run.command}`} onPress={() => show(run.id)} />, text: `${statusMark(run.failed > 0 ? 'fail' : warnedOf(run) > 0 ? 'warn' : 'pass').icon} dbt ${run.command}` }, whenText(Date.parse(run.completedAt), now), seconds(run.elapsedSec), { node: <Text color={run.failed > 0 ? 'error' : warnedOf(run) > 0 ? 'warning' : undefined}>{outcome(run)}</Text>, text: outcome(run) }] as Cell[]),
                },
              ),
            })}
          </Box>
        )
      }
      const models = open.rows.filter(row => row.uniqueId.startsWith('model.')).map(row => row.name)
      const rows = orderedRows(open)
      const at = Math.min(Math.max(0, state?.selected ?? 0), Math.max(0, rows.length - 1))
      const chosen = rows[at]
      const labels = rows.map(row => nodeLabel(row, models, 60))
      const retry = latest && failedRows.length > 0 && !!open.retryLine
      return (
        <Box key="runs" flexDirection="column">
          {header}
          <Text key="runs-summary">
            <Text bold>{`dbt ${open.command}`}</Text>
            {outcomeParts(open).map((part, i) => (
              <Text key={`part-${i}`}>
                <Text dimColor> · </Text>
                <Text color={part.tone}>{part.text}</Text>
              </Text>
            ))}
            <Text dimColor>{` · ${[seconds(open.elapsedSec), shortWhen(open.completedAt, now)].filter(Boolean).join(' · ')}`}</Text>
          </Text>
          <Box key="runs-command" flexDirection="column">
            {wrapCommand(shortCommand(open.commandLine), 72).map((line, i) => (
              <Text key={`command-${i}`} dimColor>{line}</Text>
            ))}
          </Box>
          <Box key="runs-results" flexDirection="column" marginTop={1}>
            {desktopTable(
              { Box, Text },
              {
                key: 'runs-table',
                headers: ['', 'Node', 'Time'],
                max: [2, 60, 8],
                right: [false, false, true],
                rows: rows.map((row, i) => {
                  const mark = statusMark(row.status)
                  return [{ node: <Text color={mark.tone} dimColor={mark.tone === undefined}>{mark.icon}</Text>, text: mark.icon }, { node: i === at ? <Button key={`row-${i}`} variant="secondary" label={labels[i]!} onPress={() => select(i)} /> : <Button key={`row-${i}`} plain label={labels[i]!} onPress={() => select(i)} />, text: labels[i]! }, seconds(row.executionTimeSec)] as Cell[]
                }),
              },
            )}
          </Box>
          {open.total > rows.length ? <Text dimColor>and {open.total - rows.length} more nodes</Text> : null}
          {chosen ? (
            <Box key="runs-detail" flexDirection="column" marginTop={1}>
              {chosen.name !== labels[at] || !chosen.message ? <Text dimColor>{chosen.name}</Text> : null}
              {chosen.message ? <Text color={isFailure(chosen.status) ? 'error' : undefined} dimColor={!isFailure(chosen.status)}>{chosen.message}</Text> : null}
            </Box>
          ) : null}
          <Box key="runs-buttons" marginTop={1} flexDirection="row" flexWrap="wrap" columnGap={2}>
            <Button key="runs-rerun" variant="secondary" label="Re-run" onPress={() => fill(asked(open.commandLine))} />
            {retry ? <Button key="runs-retry" variant="primary" label="Re-run failed" onPress={() => fill(asked(open.retryLine))} /> : null}
            {failedRows.length > 0 ? <Button key="runs-ask" variant="secondary" label="Explain" onPress={() => later($, async () => void (await $.prompt.submit({ text: explainPrompt(open.commandLine, failedRows) })))} /> : null}
            <Box marginLeft={2}>
              <Button key="runs-back" plain label="Back" onPress={() => show(null)} />
            </Box>
          </Box>
        </Box>
      )
    }

    if (!open) {
      const now = await $.clock.now()
      const top = runs[0]
      return (
        <Box key="runs" flexDirection="column">
          <Text bold>dbt runs</Text>
          {runs.length === 0 ? (
            <Text dimColor>No dbt command has run in this project yet.</Text>
          ) : (
            <Box flexDirection="column">
              {top ? (
                <Box>
                  <Button key="runs-rerun" label="Re-run" onPress={() => fill(asked(top.commandLine))} />
                  {top.failed > 0 && top.retryLine ? <Text> </Text> : null}
                  {top.failed > 0 && top.retryLine ? <Button key="runs-retry" label="Re-run failed" onPress={() => fill(asked(top.retryLine))} /> : null}
                </Box>
              ) : null}
              <Text dimColor>Press a row to open it</Text>
              {(() => {
                // Plain rows with their columns lined up, the failed ones marked; a press opens the row.
                const cells = runs.map(run => [`${statusMark(run.failed > 0 ? 'fail' : warnedOf(run) > 0 ? 'warn' : 'pass').icon} ${middleCut(shortCommand(run.commandLine), 44)}`, whenText(Date.parse(run.completedAt), now), `${run.failed > 0 ? `${run.failed} of ${run.total} failed` : warnedOf(run) > 0 ? `${warnedOf(run)} of ${run.total} warn` : `${run.passed} of ${run.total} passed${run.cut ? `, ${MAY_WARN}` : ''}`}`])
                const widths = [0, 1].map(i => Math.max(...cells.map(row => row[i]!.length)))
                return [
                  ...runs.map((run, i) => <Button key={`run-${run.id}`} plain label={`${cells[i]![0]!.padEnd(widths[0]!)}  ${cells[i]![1]!.padEnd(widths[1]!)}  ${cells[i]![2]}`} onPress={() => show(run.id)} />),
                ]
              })()}
            </Box>
          )}
        </Box>
      )
    }

    const failed = open.rows.filter(row => isFailure(row.status))
    const rows = orderedRows(open).slice(0, SHOWN_ROWS)
    const latest = runs.find(one => one.project === open.project)?.id === open.id
    const now = await $.clock.now()
    const columns = Number((e as any).props?.bodyColumns) || 80
    const models = open.rows.filter(row => row.uniqueId.startsWith('model.')).map(row => row.name)
    const times = rows.map(row => seconds(row.executionTimeSec))
    const timeWidth = Math.max(0, ...times.map(time => time.length))
    const labelRoom = Math.max(12, columns - 1 - 2 - 2 - timeWidth - 2)
    const labels = rows.map(row => nodeLabel(row, models, labelRoom))
    const labelWidth = Math.max(0, ...labels.map(label => label.length))
    const at = Math.min(Math.max(0, state?.selected ?? 0), Math.max(0, rows.length - 1))
    const chosen = rows[at]
    const retry = latest && failed.length > 0 && !!open.retryLine
    const copy = (press: any) =>
      later($, async () => {
        const result = await $.ui.copy({ text: open.commandLine, surface: press?.surface })
        await update($, runsAtom, prev => (prev ? { ...prev, note: result.isCopied ? 'Copied the command to the clipboard.' : `Could not copy: ${result.reason}.` } : prev))
      })
    const parts = outcomeParts(open)
    return (
      <Box key="runs" flexDirection="column">
        <Text key="runs-summary">
          <Text bold>{`dbt ${open.command}`}</Text>
          {parts.map((part, i) => (
            <Text key={`part-${i}`}>
              <Text dimColor> · </Text>
              <Text color={part.tone}>{part.text}</Text>
            </Text>
          ))}
          <Text dimColor>{` · ${[seconds(open.elapsedSec), shortWhen(open.completedAt, now)].filter(Boolean).join(' · ')}`}</Text>
        </Text>
        <Box key="runs-command" flexDirection="column">
          {wrapCommand(shortCommand(open.commandLine), Math.max(20, columns - 1)).map((line, i) => (
            <Text key={`command-${i}`} dimColor>{line}</Text>
          ))}
        </Box>
        <Box key="runs-table" flexDirection="column" marginTop={1}>
          {rows.map((row, i) => {
            const mark = statusMark(row.status)
            return (
              <Button key={`row-${i}`} plain autoFocus={i === at ? true : undefined} onPress={() => select(i)}>
                <Text inverse={i === at}>
                  <Text color={mark.tone} dimColor={mark.tone === undefined}>{mark.icon}</Text>
                  {`  ${labels[i]!.padEnd(labelWidth)}  ${times[i]!.padStart(timeWidth)}`}
                </Text>
              </Button>
            )
          })}
        </Box>
        {open.total > rows.length ? <Text dimColor>and {open.total - rows.length} more nodes</Text> : null}
        {chosen ? (
          <Box key="runs-detail" flexDirection="column" marginTop={1}>
            {chosen.name !== labels[at] || !chosen.message ? <Text dimColor>{chosen.name}</Text> : null}
            {chosen.message ? <Text color={isFailure(chosen.status) ? 'error' : undefined} dimColor={!isFailure(chosen.status)}>{chosen.message}</Text> : null}
          </Box>
        ) : null}
        {state?.note ? <Text key="runs-note" color="success">{state.note}</Text> : null}
        <Box key="footer" marginTop={1} flexDirection="row" flexWrap="wrap" columnGap={1}>
          <Text dimColor>esc · ↑↓ select ·</Text>
          <Button key="runs-back" plain hotkey="b" label="back" onPress={() => show(null)} />
          <Text dimColor>·</Text>
          <Button key="runs-rerun" plain hotkey="r" label="re-run" onPress={() => fill(asked(open.commandLine))} />
          {retry ? <Text dimColor>·</Text> : null}
          {retry ? <Button key="runs-retry" plain hotkey="f" label="re-run failed" onPress={() => fill(asked(open.retryLine))} /> : null}
          <Text dimColor>·</Text>
          <Button key="runs-copy" plain hotkey="c" label="copy" onPress={copy} />
        </Box>
      </Box>
    )
  })
}

/** After the session started: registers /runs and loads the project's runs. */
export async function sessionStart($: EngineInterface, e: Args<'session.start'>) {
  await $.command.register({ name: COMMAND, description: 'Show the dbt commands Claude ran, with their results' })
  await load($, await $.session.root())
}

/** Also called for a subagent's turns, which carry `e.agentId`. */
export async function turnStart($: EngineInterface, e: Args<'turn.start'>) {}

/** After the turn's answer; `out` is what the turn ended with. Also called for a subagent's turns (`e.agentId`). */
export async function turnComplete($: EngineInterface, e: Args<'turn.complete'>, out: EventResult<'turn.complete'>) {}

export async function sessionEnd($: EngineInterface, e: Args<'session.end'>) {}

/** This feature's line in the band, under the lineage line; null when there is nothing to say. */
export async function bandLine($: EngineInterface, ui: BandUi): Promise<RenderElement | null> {
  return null
}

/** The command to run in place of `e.command`; null keeps it. */
export async function bashRewrite($: EngineInterface, e: BashCall): Promise<string | null> {
  // Every dbt call counts for the overlap rule, one that writes no results too: it is told apart only by `writes`.
  if (!runsDbt(e.command)) return null
  const cwd = await $.session.cwd()
  started.set(startKey(e), { at: await $.clock.now(), cwd, writes: writesResults(e.command), operation: runsOperation(e.command) })
  // A call refused by a gate is dropped by bashDropped; one cancelled otherwise leaves its entry: only the newest are kept.
  while (started.size > 50) started.delete(started.keys().next().value as string)
  return null
}

/**
 * `{ deny }` refuses the Bash call; null lets it run. A gate that throws is logged and the call runs:
 * a gate that must hold the call when its own check fails catches that failure and returns `{ deny }`.
 */
export async function bashGate($: EngineInterface, e: BashCall): Promise<{ deny: string } | null> {
  return null
}

/** A call that never ran (a gate refused it, or its result is a refusal) is no longer in flight. */
export async function bashDropped($: EngineInterface, e: BashCall): Promise<void> {
  started.delete(startKey(e))
}

/** A dbt command that wrote run_results.json is recorded; Claude gets one line with its outcome. */
export async function bashAfter($: EngineInterface, e: BashCall, result: ToolCallResult): Promise<ContextLines> {
  const line = await record($, e, result)
  return line ? [line] : []
}

/** `file.before` holds the text from before the edit only when `editReadsBefore` is true. */
export async function editAfter($: EngineInterface, e: FileCall, result: ToolCallResult, file: EditedFile): Promise<ContextLines> {}

export async function readOrEditAfter($: EngineInterface, e: FileCall, result: ToolCallResult, file: { path: string }): Promise<ContextLines> {}

/** Whether `editAfter` needs the file's text from before the edit (one extra read per edit). */
export const editReadsBefore = false

// The helpers of the runs feature that take no engine and register nothing; the rest is in integrations.tsx.
import type { ToolCallResult } from 'claude-code'
import type { RunRecord, RunRow } from '../../types'
import { type DbtInvocation, parseDbtCommand } from '../dbt-command'
import { causeLine, launcherMoves, projectDirOf, redactValues, scrubDbt, testLabelFromId, testParts, withoutValueFragment } from '../dbt-mods-core'


export const RUNS_PANE_TITLE = 'dbt runs'

// The tab's name: short, so a pane's tab bar does not cut it.
export const PANE_TAB = 'Runs'


export const RUNS_PANE_SIZE = { columns: 90, rows: 30 }

export const STORE_KEY = 'runs'

/** Runs kept for each project. */
export const MAX_RUNS = 50

/** Rows kept per run: failures first, then the rest. */
export const MAX_ROWS = 50

/** A stored message is cut to this many characters. */
export const MAX_MESSAGE = 300

/** The store's 4 MiB is shared by every feature of the plugin: the runs stay under a quarter of it, in bytes. */
export const MAX_STORE_BYTES = 1_000_000

/** Rows the pane draws for one run. */
export const SHOWN_ROWS = 40

/** Models named in the line Claude gets, each at most this long. */
export const NAMED = 5

export const NAME_LENGTH = 80

/** The most the tool call may be held for. */
export const READ_MS = 5000

/** A file's modification time is only so exact. */
export const CLOCK_SLACK_MS = 1000

/** The dbt commands that write run_results.json. */
export const WRITES_RESULTS = new Set(['build', 'run', 'test', 'seed', 'snapshot', 'compile', 'retry', 'clone'])

export const PASSED = new Set(['success', 'pass', 'warn'])

export const RUNS_SKIPPED = new Set(['skipped', 'no-op'])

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
export type Held = Record<string, RunRecord[]>

export const isFailure = (status: string) => !PASSED.has(status) && !RUNS_SKIPPED.has(status)

/** Names come from the artifact; Claude gets them as plain identifiers, never as free text. */
export const safeName = (name: string) => name.replace(/[^\w.-]/g, '_').slice(0, NAME_LENGTH)

// ---------------------------------------------------------------------------------------------------
// Which dbt command wrote the results, and where it ran
// ---------------------------------------------------------------------------------------------------

export function runsNormalize(path: string): string {
  const out: string[] = []
  for (const part of path.replace(/\\/g, '/').split('/')) {
    if (part === '.' || (part === '' && out.length > 0)) continue
    if (part === '..' && out.length > 0 && out[out.length - 1] !== '..') out.pop()
    else out.push(part)
  }
  return out.join('/') || '/'
}

/** What can move the shell: `cd`, `pushd`, `popd`, and what runs other text or scripts in the same shell. */
export const MOVERS = new Set(['cd', 'pushd', 'popd', 'builtin', 'command', 'eval', 'source', '.'])

/** A mover anywhere in the text, also with its quotes and escapes taken out (`c\\d`, `"c"d`): without one the folder cannot have moved. */
export const MOVES = /(?:^|[^\w./-])(?:cd|pushd|popd|builtin|command|eval|source)(?![\w./-])|(?:^|[;&|(\n])[ \t]*\.[ \t]/

export const mayMove = (text: string) => MOVES.test(text) || MOVES.test(text.replace(/[\\'"]/g, ''))

/** Anything that makes shell text more than plain words: quotes, expansions, grouping, redirections, pipes, comments, escapes. */
export const SHELL_SYNTAX = /['"`\\$(){}<>|#&~*?[\]!]/

export const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'for', 'case', 'esac', 'time'])

/** What `moved` has worked out after some statements: the folder, whether a `cd` that may be skipped is waiting on its `&&` chain, and the last statement's kind. */
export type Walk = { dir: string; pending: boolean; previous: 'start' | 'cd' | 'other'; carried: string }

/** The walk after one more statement, which follows `before` (the separator in front of it); null when the folder can no longer be told. */
export function advance(walk: Walk, statement: string, before: string): Walk | null {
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
    return { dir: runsNormalize(target!.startsWith('/') ? target! : `${walk.dir}/${target}`), pending: walk.pending || (separator === '&&' && walk.previous === 'other'), previous: 'cd', carried: '' }
  }
  if (SHELL_SYNTAX.test(text) || KEYWORDS.has(first) || text.split(/\s+/).some(word => MOVERS.has(word))) return null
  return { ...walk, previous: 'other', carried: '' }
}

/** The folder of a finished walk. The invocation follows the last separator: after a `;` it is outside the `&&` chain a conditional `cd` is in. */
export const settled = (walk: Walk, lastSeparator: string): string | null => (walk.pending && lastSeparator !== '' && lastSeparator !== '&&' ? null : walk.dir)

/**
 * Where the command runs after the `cd`s in `text` (what came before the dbt invocation), from `from`.
 * Only the plain form is read: statements split by `&&`, `;` or a new line, each either `cd <plain word>`
 * or plain words that cannot move the folder. Anything else around a `cd` (quotes, `$VAR`, `~`, a subshell,
 * a pipe or redirection, a comment, `if`, `cd -`, `pushd`) gives null: the folder is not guessed, the run is
 * not recorded. A `cd` that follows another command with `&&` is trusted only when the dbt invocation is
 * in the same `&&` chain, since the `cd` is skipped when that command fails.
 */
export function moved(text: string, from: string): string | null {
  if (!mayMove(text)) return from
  const parts = text.split(/(&&|;|\n)/)
  let walk: Walk | null = { dir: from, pending: false, previous: 'start', carried: '' }
  for (let at = 0; walk && at < parts.length; at += 2) walk = advance(walk, parts[at]!, at === 0 ? '' : parts[at - 1]!)
  return walk && settled(walk, parts.length > 1 ? parts[parts.length - 2]! : '')
}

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

export const runsQuote = (path: string) => (/^[\w./-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`)

/** A leading `NAME=value` that holds a secret is replayed as `NAME="$NAME"`: the value is never stored. */
export const SECRET_ASSIGNMENT = /(^|\s)((?=[A-Za-z_])[A-Za-z0-9_]*(?:SECRET|TOKEN|PASS|PASSWORD|PWD|KEY|CREDENTIAL|AUTH)[A-Za-z0-9_]*)=((?:"(?:[^"\\]|\\.)*"|'[^']*'|\\.|[^\s"'\\])*)/gi

/** A `--vars` value that names a secret: the command is not recorded, since a replay would store and show it. */
export const VARS_VALUE = /(?:^|\s)--vars(?:=|\s+)("(?:[^"\\]|\\.)*"|'[^']*'|\S+)/g

export const SECRET_NAME = /(?:SECRET|TOKEN|PASS|PASSWORD|PWD|KEY|CREDENTIAL|AUTH)/i

/** The words a `--vars` key is made of (`apiKey`, `db_password`, `auth-token`), lower case. */
export const keyWords = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)

/** Words that name a secret wherever they sit in a key, also run into a longer word (`clientsecret`, `accesstoken`). */
export const SECRET_PART = /secret|token|passw|pwd|credential|passphrase|authorization|authorisation/

/** A key run together from `api`, `private`... and `key` (`apikey`, `privatekey`). */
export const KEY_COMPOUND = /(?:api|private|access|secret|encryption|signing|ssh|master|auth)keys?$/

/** `key: value` pairs of a flow-style `--vars` value (JSON or YAML); a nested mapping's own pairs are found in turn. */
export const VARS_PAIR = /["']?([\w.-]+)["']?\s*:\s*("(?:[^"\\]|\\.)*"|'[^']*'|[^,}\s{[][^,}\r\n]*)/g

/** A key whose value is a mapping or a list: the key alone says whether the whole subtree is secret. */
export const VARS_PARENT = /["']?([\w.-]+)["']?\s*:\s*[{[]/g

/**
 * Whether a `--vars` key names a secret. The words of the key (split on `_ - .` and camelCase) decide: `secret`, `token`,
 * `password`/`passwd`/`pwd`, `credential`, `passphrase` and `auth` are secret wherever they sit (`clientsecret` too, run together).
 * `key` and `pass` also name other things (`key_metric`, `pass_rate`), so they count only as the last word or the whole key
 * (`db_key`, `ssh_pass`, `apiKey`) or in a compound (`privatekey`): `key_metric` and `pass_rate` are not secret. A `key` that
 * follows a word naming a kind of dbt key (`unique_key`, `primary_key`, `partition_key`) is a column, not a secret.
 */
export const KEY_KINDS = new Set(['unique', 'primary', 'foreign', 'surrogate', 'natural', 'business', 'partition', 'sort', 'dist', 'cluster', 'row', 'hash', 'composite', 'join', 'lookup'])

export const keyIsSecret = (key: string) => {
  const words = keyWords(key)
  const joined = words.join('')
  const last = words[words.length - 1]
  return SECRET_PART.test(joined) || words.includes('auth') || words.includes('oauth') || last === 'pass' || ((last === 'key' || last === 'keys') && !KEY_KINDS.has(words[words.length - 2] ?? '')) || KEY_COMPOUND.test(joined)
}

/** A key that names a secret, unless its value is a number, a boolean or null: `token_limit: 3` holds none. */
export const pairHoldsSecret = (key: string, value: string) => keyIsSecret(key) && !/^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|~)$/i.test(value.trim())

/** Whether a `--vars` value names a secret. A value that is no `key: value` mapping is tested as a whole text. */
export const holdsSecret = (value: string) => {
  const pairs = [...value.matchAll(VARS_PAIR)]
  if ([...value.matchAll(VARS_PARENT)].some(parent => keyIsSecret(parent[1]!))) return true
  return pairs.length === 0 ? SECRET_NAME.test(value) : pairs.some(pair => pairHoldsSecret(pair[1]!, pair[2]!))
}

// A double-quoted value is read as the shell reads it, so `"{\"password\": \"x\"}"` is tested as `{"password": "x"}`.
export const varsHoldSecret = (body: string) =>
  [...body.replace(/\\\r?\n\s*/g, ' ').matchAll(VARS_VALUE)].some(match => holdsSecret(match[1]!.startsWith('"') ? match[1]!.replace(/\\(.)/g, '$1') : match[1]!))

/** A password in the URL's user part: the URL holds a credential whatever it is named. */
export const CREDENTIAL_URL = /:\/\/[^\s/:@"']*:[^\s@"']+@/

/** A URL's query parameters are judged like `--vars` keys (`authorization` is secret, `unique_key` and `author` are not), plus the signature spellings of signed URLs. */
export const queryHoldsSecret = (text: string) =>
  [...text.matchAll(/:\/\/[^\s"']*/g)].some(url => [...url[0].matchAll(/[?&;]([\w.-]+)=/g)].some(name => keyIsSecret(name[1]!) || /(?:^|[._-])sig(?:nature)?$/i.test(name[1]!)))

export const holdsCredentialUrl = (text: string) => CREDENTIAL_URL.test(text) || queryHoldsSecret(text)

export const redactAssignments = (head: string) => head.replace(SECRET_ASSIGNMENT, (_all, space: string, name: string) => `${space}${name}="$${name}"`)

/** A value continued onto the next line (backslash, newline) is one word to the shell: joined before the secret is cut out. */
export const redact = (head: string) => {
  const joined = head.replace(/\\\r?\n/g, '')
  const cut = redactAssignments(joined)
  return cut === joined ? head : cut
}

/** The flags `dbt retry` does not take from the run it retries. */
export const VALUE = `"(?:[^"\\\\]|\\\\.)*"|'[^']*'|\\S+`

export const KEPT_FLAGS = new RegExp(`(?:^|\\s)((?:--(?:project-dir|profiles-dir|target-path|defer-state|target|profile|vars)(?:=(?:${VALUE})|\\s+(?:${VALUE})))|(?:-t(?:\\s+(?:${VALUE})|[^\\s-]\\S*)))`, 'g')

/** `dbt retry` reads the results of the state folder when one is set (`--state`, `DBT_STATE`): the replay leaves it out so it reads the target folder. `--defer-state` only names the deferral's manifest and stays. */
export const withoutState = (head: string) =>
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
    const projectDir = flagged ? runsNormalize(flagged.startsWith('/') ? flagged : `${dir}/${flagged}`) : dir
    // Always the folder: the session's shell may have moved by the time Re-run is pressed.
    const where = `cd ${runsQuote(dir)} && `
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

export type RunsTone = 'success' | 'error' | 'warning' | undefined

/** The icon and colour of a result: ✓ green passed, ✗ red failed, ! yellow warn, – grey skipped. */
export function statusMark(status: string): { icon: string; tone: RunsTone } {
  if (status === 'warn') return { icon: '!', tone: 'warning' }
  if (PASSED.has(status)) return { icon: '✓', tone: 'success' }
  if (RUNS_SKIPPED.has(status)) return { icon: '–', tone: undefined }
  return { icon: '✗', tone: 'error' }
}

export const warnedOf = (run: RunRecord) => run.warned ?? run.rows.filter(row => row.status === 'warn').length

/** Said wherever a run's passes are counted when the CLI sent only some of its nodes: the rest may have warned. */
export const MAY_WARN = 'some may warn'

/** What a run came to, failures first: `✗ 1 failed`, `✓ 2 passed`, `! 1 warn`, `– 1 skipped`. */
export function outcomeParts(run: RunRecord): { text: string; tone: RunsTone }[] {
  const warned = warnedOf(run)
  const passed = Math.max(0, run.passed - warned)
  const parts: { text: string; tone: RunsTone }[] = []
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
export function runsNodeLabel(row: RunRow, models: readonly string[], max: number): string {
  const name = row.name || testLabelFromId(row.uniqueId) || row.uniqueId
  const parts = row.name && row.uniqueId.startsWith('test.') ? testParts(row.name, row.uniqueId, models) : null
  return middleCut(parts?.test && parts.model ? `${parts.test} · ${parts.model}` : name, max)
}

/**
 * The dbt invocations of a command line, each from its dbt executable's word (quotes included) to its end (`dbt run -s a --target prod`), joined with ` && `: what
 * precedes the dbt word (a `cd`, assignments, a launcher or a wrapping shell) is left out, so no value written there is sent. Empty when the line holds none.
 */
export function dbtInvocations(line: string): string {
  return parseDbtCommand(line)
    .map(one => line.slice(one.binaryStart, one.end))
    .join(' && ')
}

/** What Explain sends: the dbt invocations alone of the run's command (none when the line holds no dbt command the plugin can read), and the failed nodes of the run with their messages, cleaned of profile values first. */
export function runsExplainPrompt(commandLine: string, failedRows: readonly RunRow[]): string {
  const command = dbtInvocations(commandLine)
  return `The dbt command${command ? ` \`${redactValues(command)}\`` : ''} had ${failedRows.length} failure${failedRows.length === 1 ? '' : 's'}:\n${failedRows.slice(0, 5).map(row => `- ${safeName(row.name)}: ${causeLine(scrubDbt(withoutValueFragment(row.message ?? '')), 200)}`).join('\n')}\n\nExplain why each failed and what would fix it. Do not change any file.`
}

/** The prompt a Re-run fills: the command in a fence. */
export const asked = (command: string) => `Run this command:\n\`\`\`\n${command}\n\`\`\``

export const seconds = (value: number | null) => (value === null ? '-' : `${value < 10 ? value.toFixed(1) : Math.round(value)}s`)

/** The Bash calls in flight that run dbt, whatever folder they work in: when each started, by tool-use id. */
export const started = new Map<string, { at: number; cwd: string; writes: boolean; operation: boolean}>()

/** The dbt calls that just ended: a run is recorded only when no other dbt call overlapped it. */
export const runsFinished: Array<{ at: number; ended: number }> = []

/** A call in flight longer than this is taken as one that never ended (refused or cancelled), so it stops holding back later calls. */
export const IN_FLIGHT_MS = 60 * 60 * 1000

/** What Claude is told when a run was left out because dbt commands overlapped. */
export const OVERLAP_LINE = 'run not recorded: overlapping dbt commands'

/** Whether the command runs dbt at all, with any subcommand. */
export const runsDbt = (command: string) => parseDbtCommand(command).length > 0

/**
 * `dbt run-operation`, `dbt show` and `dbt docs generate` replace run_results.json too, and `dbt clean` deletes it: they are no run
 * to record, but the stored runs can no longer be retried from the file.
 */
export const isOperation = (command: string, one: DbtInvocation) =>
  one.subcommand === 'run-operation' || one.subcommand === 'clean' || one.subcommand === 'show' || (one.subcommand === 'docs' && /^\s+generate(?=\s|$)/.test(command.slice(one.subcommandEnd, one.end)))

export const runsOperation = (command: string) => parseDbtCommand(command).some(one => isOperation(command, one))

/** Whether the command runs a dbt subcommand that writes run_results.json, whatever folder or project it names. */
export const writesResults = (command: string) => parseDbtCommand(command).some(one => one.subcommand !== null && WRITES_RESULTS.has(one.subcommand))

/** The host moved the call to the background: its result names the task (`result.result.backgroundTaskId`). */
export const hostBackgrounded = (result: ToolCallResult | undefined) => {
  const inner = (result as { result?: { backgroundTaskId?: unknown } } | undefined)?.result
  return inner?.backgroundTaskId !== undefined || (result as { backgroundTaskId?: unknown } | undefined)?.backgroundTaskId !== undefined
}

/**
 * The artifact folder a call writes to, as one string: where dbt puts run_results.json. Documented limits: a `target-path`
 * set only in dbt_project.yml or the profile is not seen (two projects sharing one folder through it are not told apart),
 * and a dbt command run by a process outside the session cannot be seen at all.
 */
export const folderOf = (one: Invocation) =>
  runsNormalize(one.targetPath === null ? `${one.projectDir}/target` : one.targetPath.startsWith('/') ? one.targetPath : `${one.projectDir}/${one.targetPath}`)

export const readable = (metadata: unknown): RunView | null => {
  const view = metadata as RunView | null
  return view && Array.isArray(view.results) && typeof view.total === 'number' && typeof view.failed === 'number' ? view : null
}

/** Whether `editAfter` needs the file's text from before the edit (one extra read per edit). */
export const runsEditReadsBefore = false
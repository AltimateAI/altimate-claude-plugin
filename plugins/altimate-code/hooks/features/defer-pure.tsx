// The helpers of the defer feature that take no engine and register nothing; the rest is in integrations.tsx.
import type { DeferState } from '../../types'
import { parseDbtCommand } from '../dbt-command'
import { projectDirOf } from '../dbt-mods-core'

// The flags added to each rewritten call, by the call's tool_use_id (the command as it ran when there is none), for its result.
export const addedTo = new Map<string, { command: string; added: string[]; env: string }>()

// The commands that take `--defer` in every dbt version this reads state for (older dbt refuses the option on
// `ls`, `parse`, `seed`, `run-operation` and others, and `retry` reads the previous run's results from `--state`).
export const DEFERS = new Set(['build', 'run', 'test', 'compile', 'show', 'snapshot'])

// Commands that take no target, or take it after a second word (`source freshness`, `docs generate`) this does not read.
export const NO_TARGET = new Set(['deps', 'clean', 'init', 'retry', 'docs', 'source'])

// dbt options that take no value: one of these before `--project-dir` leaves it a real option of the command.
export const FLAG_ONLY = new Set(['full-refresh', 'fail-fast', 'x', 'debug', 'quiet', 'q', 'warn-error', 'version-check', 'no-version-check', 'partial-parse', 'no-partial-parse', 'static-parser', 'no-static-parser', 'use-colors', 'no-use-colors', 'defer', 'no-defer', 'favor-state', 'no-favor-state', 'store-failures', 'empty', 'no-print', 'print', 'log-cache-events', 'introspect', 'no-introspect', 'write-json', 'no-write-json'])

// The command's own text from the start of its simple command (after `;`, `&`, `|`, a newline or a bracket), so an assignment or a wrapper before `dbt` counts.
export const segmentStart = (command: string, index: number) => Math.max(command.slice(0, index).search(/[^;&|(){}\n]*$/), 0)

export const deferQuote = (text: string) => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`)

export type RewriteOptions = {
  /** The directory to defer to; null or undefined means defer is off. */
  stateDir?: string | null
  favorState?: boolean
  /** The session's target, chosen with /target; added to a command without one, even when it is the profile's default, since the environment may say another. */
  target?: string | null
  defaultTarget?: string | null
}

/**
 * The shell command with `--defer --state <dir>` (and `--favor-state`) and `--target <name>` inserted
 * right after the subcommand of each dbt invocation that does not already set them; the command itself
 * when nothing needs to change. An invocation with a word the parser cannot read (`$FLAGS`, `~/x`, a glob) is left as written.
 */
export function rewriteDeferCommand(command: string, options: RewriteOptions): string {
  return rewriteDefer(command, options).command
}

/** What a dbt invocation already says for itself: a flag or variable that makes the matching added flag the person's own choice. */
export type OwnFlags = { hasDefer: boolean; hasState: boolean; hasTarget: boolean; hasFavor: boolean }

/** The words `--defer --state <dir>` (and `--favor-state`) and `--target <name>` that belong after `subcommand`, unquoted; none when the options say defer and target are off. */
export function deferFlags(subcommand: string, options: RewriteOptions, own: OwnFlags, quoteWord: (text: string) => string = text => text): string[] {
  const { stateDir, favorState = false, target } = options
  const flags: string[] = []
  if (stateDir && DEFERS.has(subcommand) && !own.hasDefer && !own.hasState) flags.push('--defer', '--state', quoteWord(stateDir), ...(favorState && !own.hasFavor ? ['--favor-state'] : []))
  if (target && !NO_TARGET.has(subcommand) && !own.hasTarget) flags.push('--target', quoteWord(target))
  return flags
}

/**
 * rewriteDeferCommand's command, with the flags it added to each dbt invocation, first invocation first, as the
 * person reads them: the state folder named relative to `base` when it is inside it.
 */
export function rewriteDefer(command: string, options: RewriteOptions, base?: string): { command: string; added: string[] } {
  const { stateDir, target } = options
  const added: string[] = []
  if (!stateDir && !target) return { command, added }
  let out = command
  // DBT_STATE or DBT_TARGET exported in the line is the user's own choice: none of its dbt commands gets the flag
  // (a line with an `export` and the variable anywhere in it counts, whatever the quoting).
  const exportedState = /\bexport\b/.test(command) && /\bDBT_(?:STATE|DEFER|DEFER_STATE)=/.test(command)
  const exportedTarget = /\bexport\b/.test(command) && /\bDBT_TARGET=/.test(command)
  // From the last invocation to the first, so the offsets of those before stay right.
  for (const one of [...parseDbtCommand(command)].sort((a, b) => b.subcommandEnd - a.subcommandEnd)) {
    if (!one.subcommand) continue
    // The parser cannot say what the shell passes to dbt for a word that holds an expansion, a glob or a `~`, and a flag
    // may be among them: such an invocation is left as the user wrote it, as the parser's contract asks.
    if (one.dynamic) continue
    const ownText = command.slice(segmentStart(command, one.start), one.end)
    const flags = deferFlags(one.subcommand, options, {
      hasDefer: one.hasDefer || exportedState || /\bDBT_(?:DEFER|DEFER_STATE)=/.test(ownText),
      hasState: one.hasState,
      hasTarget: one.target !== null || exportedTarget || /\bDBT_TARGET=/.test(ownText),
      // The command's own favor-state choice, in a flag or the environment, stands.
      hasFavor: /--(?:no-)?favor-state\b|\bDBT_FAVOR_STATE=/.test(ownText) || (/\bexport\b/.test(command) && /\bDBT_FAVOR_STATE=/.test(command)),
    }, deferQuote)
    if (flags.length === 0) continue
    out = `${out.slice(0, one.subcommandEnd)} ${flags.join(' ')}${out.slice(one.subcommandEnd)}`
    const shown = flags.map(flag => (stateDir && flag === deferQuote(stateDir) ? deferQuote(relativeTo(base, stateDir)) : flag))
    added.unshift(`dbt ${one.subcommand} ${shown.join(' ')}`)
  }
  return { command: out, added }
}

/** `path` relative to `base` when it is inside it, else as it is. */
export function relativeTo(base: string | undefined, path: string): string {
  if (!base) return path
  const root = base.replace(/[\\/]+$/, '')
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path
}

export type DeferAnswer = {
  success?: boolean
  enabled?: boolean
  favorState?: boolean
  mode?: 'local' | 'remote' | 'none'
  stateDir?: string
  reason?: string
  defaultTarget?: string
  targets?: string[]
}

export const deferDirname = (path: string) => path.replace(/[\\/]+[^\\/]*$/, '') || '/'

/** Whether the word before is an option that takes a value, which this word would then be: not one of dbt's flags that take none. */
export const valueOfPrevious = (before: string) => {
  const prev = /(?:^|\s)-{1,2}([\w-]+)\s+$/.exec(before)
  return !!prev && !FLAG_ONLY.has(prev[1]!)
}

/** Whether the character at `index` is inside single or double quotes. */
export function deferQuoted(text: string, index: number): boolean {
  let open: string | null = null
  for (let i = 0; i < index; i++) {
    const c = text[i]!
    if (open === null && c === '\\') i++
    else if (open === null && (c === "'" || c === '"')) open = c
    else if (open === '"' && c === '\\') i++
    else if (c === open) open = null
  }
  return open !== null
}

// Where a command runs from: the session folder, moved by each `cd` or `pushd` in the command.
export const DEFER_CD = /(?:^|[;&|(\n{!]\s*|\b(?:if|elif|while|until|then|do|else|time)\s+)(?:cd|pushd)[ \t]+("[^"]+"|'[^']+'|[^\s;&|)]+)/gm

export const PROJECT_DIR = /(?:--project-dir[\s=]|\bDBT_PROJECT_DIR=)("[^"]+"|'[^']+'|[^\s;&|)]+)/g

export const UNQUOTE = /^['"]|['"]$/g

/** `target` seen from `base`, as an absolute path with forward slashes (a drive letter kept); null when it cannot be known. */
export function resolvePath(base: string, target: string): string | null {
  if (/^~|[$`]/.test(target)) return null
  const from = base.replace(/\\/g, '/')
  const to = target.replace(/\\/g, '/')
  const drive = /^[A-Za-z]:/.exec(to)?.[0] ?? /^[A-Za-z]:/.exec(from)?.[0] ?? ''
  const path = /^[A-Za-z]:\//.test(to) ? to.slice(2) : to.startsWith('/') ? to : `${from.slice(drive.length)}/${to}`
  const out: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return `${drive}/${out.join('/')}`
}

/**
 * Whether the command's dbt runs in the project the settings were read for: not when it moves to another
 * folder (`cd`, `pushd`, `--project-dir`, `DBT_PROJECT_DIR`, uv's `--directory`) or one it cannot work out.
 * The check reads the command's text, not the filesystem: a link that leads into another project's folders, and a
 * `DBT_PROJECT_DIR` inherited from the session's own environment, are not seen. That is the known limit of this check.
 */
export function runsInProject(command: string, root: string, projectDir: string, isProject: (dir: string) => boolean = () => false): boolean {
  // A folder change this does not follow (`popd`, `env -C`, `command cd`, a `cd` with no folder) leaves the folder unknown.
  // Quotes and backslashes are dropped for this check: `command 'cd' ../b` and `env "-C" ../b` change folder like their plain forms.
  const plain = command.replace(/["'\\]/g, '')
  if (/\s--(?:directory|project)[\s=]|\s-C/.test(plain)) return false
  if (/(?:^|[\s;&|(){}!])(?:popd|chdir)(?=[\s;&|)]|$)|\benv\s+(?:\S+\s+)*(?:-C|--chdir)\b/.test(plain)) return false
  // Control flow (`if`, a loop, `case`) can skip a `cd`: the folder is unknown once a `cd` is among it.
  // Quoting forms that hide a word from the checks below (`$'cd'`, a line continuation inside an option).
  if (/\$['"]|\\\n/.test(command)) return false
  const control = /(?:^|[\s;&|(){}!])(?:if|then|else|elif|fi|while|until|do|done|for|case|esac|select)(?=[\s;&|)]|$)/.test(plain)
  const cdWords = plain.match(/(?:^|[\s;&|(){}!`])(?:cd|pushd)(?=[\s;&|)]|$)/g)?.length ?? 0
  if (cdWords !== [...command.matchAll(DEFER_CD)].length) return false
  if (cdWords > 0 && control) return false
  // A `&` (not `&&` or a redirection) sends the commands before it to a background shell: the folder the rest runs in is unknown.
  if (cdWords > 0 && /&/.test(command.replace(/&&|>&|&>|\d*[<>]&\d*/g, ''))) return false
  // A folder change is trusted only as the leading `cd a && cd b && dbt ...` chain: after it, only a command that runs because every `cd` worked.
  // A `cd` after a `;`, a newline, a comment, `||`, a pipe or anywhere later may be skipped, fail or run elsewhere.
  if (cdWords > 0) {
    const rest = command.replace(/^\s*(?:(?:cd|pushd)[ \t]+(?:"[^"]*"|'[^']*'|[^\s;&|()<>`$\\*?[\]{}'"]+)[ \t]*&&[ \t]*)*/, '')
    if (/(?:^|[\s;&|(){}!`])(?:cd|pushd|popd|chdir)(?=[\s;&|)]|$)/.test(rest.replace(/["'\\]/g, ''))) return false
    // After a chain that may have stopped half way, only commands that run because it all worked: no `;`, `||` or new line.
    if (rest !== command && /;|\|\||\n/.test(rest)) return false
  }
  // A folder change inside a subshell or command substitution leaves the parent's folder unchanged or unknown.
  if (cdWords > 0 && /[(`]/.test(plain)) return false
  const invocations = parseDbtCommand(command)
  // The outermost command that starts first, not an invocation inside a `<(...)` that ends up first in the list.
  const first = [...invocations].sort((a, b) => a.start - b.start)[0]
  const project = resolvePath(projectDir, '.')
  if (!first || !project) return false
  const base = project.replace(/\/+$/, '')
  // A folder below the project that holds a dbt project of its own has its own settings.
  const ownsProject = (dir: string) => {
    for (let d = dir; d.startsWith(`${base}/`); ) {
      if (isProject(d)) return true
      const up = deferDirname(d)
      if (up === d) break
      d = up
    }
    return false
  }
  const inside = (dir: string | null) => !!dir && (dir === project || (dir.startsWith(`${base}/`) && !ownsProject(dir)))
  const windows = /^[A-Za-z]:/.test(projectDir)
  let dir = resolvePath(root, '.')
  let before = dir
  for (const match of command.matchAll(DEFER_CD)) {
    if (!dir) return false
    // A folder word with an escape (`nested\ project`) is cut short by the pattern: not a folder this can work out.
    if (/\\/.test(match[1]!) && !(windows && /^['"]/.test(match[1]!))) return false
    // A glob in the folder word may name a folder this does not see.
    if (/[*?[\]{}]/.test(match[1]!)) return false
    // A `cd` that may not run (after `||`, after another command in an `&&` list, inside `if`, `then` or a loop) leaves the folder unknown.
    const at = match.index + match[0].search(/(?:cd|pushd)[ \t]+/)
    const lead = command.slice(0, at)
    if (!/^\s*(?:(?:cd|pushd)[ \t]+\S+\s*&&\s*)*$/.test(lead.slice(Math.max(lead.lastIndexOf(';'), lead.lastIndexOf('\n')) + 1))) return false
    // A `cd` in a pipeline or a background job (a redirection may come first) runs in a subshell and leaves this folder as it was.
    const rest = command.slice(match.index + match[0].length).split(/&&|\|\||;|\n/)[0]!.replace(/\d*>&\d*-?|&>>?|\d*[<>]+/g, ' ')
    if (/[|&]/.test(rest)) return false
    // A `cd` inside quotes is text another command prints, not a folder change.
    if (deferQuoted(command, at)) return false
    // A folder word that goes on after its quotes (`"."/..`) is not one this can work out.
    if (!/^(?:[\s;&|)]|$)/.test(command.slice(match.index + match[0].length))) return false
    const word = match[1]!.replace(UNQUOTE, '')
    // `cd -P dir`, `cd -`: not a folder this can work out.
    dir = /^[-+]/.test(word) ? null : resolvePath(dir, word)
    if (match.index < first.start) before = dir
    else if (!inside(dir)) return false
  }
  // A project named outright is the one to judge; otherwise the folder the command runs from.
  // An option word starts after whitespace: `--exclude=--project-dir=x` is another option's value.
  const named = [...command.matchAll(PROJECT_DIR)].filter(match => !deferQuoted(command, match.index) && (match.index === 0 || /\s/.test(command[match.index - 1]!)) && !valueOfPrevious(command.slice(0, match.index)))
  // A project option written with quotes (`"--project-dir" ../b`) is only seen in the plain copy: unknown.
  if (named.length !== (plain.match(/--project-dir[\s=]|\bDBT_PROJECT_DIR=/g)?.length ?? 0)) return false
  // A path word that goes on after its quotes (`--project-dir "."/../b`) is not one this can work out.
  // An escaped word (`./a\ b`) is cut short by this pattern at the escaped space: not a path this can work out.
  // On a Windows project path a backslash separates folders; elsewhere any backslash may be an escape.
  // In an unquoted word the shell eats a backslash as an escape, so only a quoted word keeps it as a separator.
  if (named.some(match => (windows && /^['"]/.test(match[1]!) ? /\\$/.test(match[1]!) : match[1]!.includes('\\')))) return false
  if (named.some(match => !/^(?:[\s;&|)]|$)/.test(command.slice(match.index + match[0].length)))) return false
  if (named.length === 0) return inside(before)
  // Only a single dbt invocation, with the project named inside it, is judged: elsewhere in the line it is another command's.
  if (invocations.length !== 1 || !before) return false
  if (named.some(match => match.index < first.start || match.index >= first.end)) return false
  // The folder dbt itself works in is the one the shared rule gives (the flag over the variable). Exactly the project: a folder below it may be a separate dbt project with its own settings.
  const { dir: chosen } = projectDirOf(first.argv, first.env)
  return chosen !== null && resolvePath(before, chosen) === project
}

/** The environment the state was built from, as a person names it: the state folder's name without "-state", else "state". Never a path. */
export function deferEnvName(stateDir: string | null | undefined): string {
  const clean = (text: unknown) => (typeof text === 'string' && /^[\w.-]+$/.test(text.trim()) ? text.trim() : null)
  const folder = (stateDir ?? '').split(/[\\/]/).filter(Boolean).pop() ?? ''
  const base = folder.replace(/-state$/i, '')
  return clean(base) ?? 'state'
}

export const envOf = (state: DeferState) => deferEnvName(state.stateDir)

/** The target the session's dbt commands use, and whether /target chose one other than the profile's default. */
export function deferTargetOf(state: DeferState): { name: string | null; set: boolean } {
  return { name: state.target ?? state.defaultTarget, set: !!state.target && state.target !== state.defaultTarget }
}

/** The line shown once, the first time defer is on in a session. */
export const DEFER_ON_NOTICE = (env: string, target = 'your target') => `Defer is on: models outside your selection are read from ${env} when ${target} lacks them (always, with --favor-state). /defer off to stop.`

/** What a dbt command's added flags do: "--defer --state prod-state (reads unbuilt models from prod)". */
export function explainAdded(text: string, env: string): string {
  return text.replace(/--defer --state (?:'[^']*'|"[^"]*"|\\.|[^\s;'"\\])+(?: --favor-state)?/g, flags => (flags.endsWith('--favor-state') ? `${flags} (reads unselected models from ${env}, even if built locally)` : `${flags} (reads unbuilt models from ${env})`))
}

// A read that failed (the CLI timed out or was not ready) is tried again after this long.
export const RETRY_MS = 60_000

/** Whether `editAfter` needs the file's text from before the edit (one extra read per edit). */
export const deferEditReadsBefore = false
// The helpers of the health feature that take no engine and register nothing; the rest is in integrations.tsx.
import type { HealthInsight, HealthState } from '../../types'

export type HealthRun = { insights: HealthInsight[] } | { problem: string }

// Also registered under this name in integrations.tsx; a test keeps the two the same.
export const HEALTH_COMMAND = 'health'

/** What the person does when the check's Python lacks the package. */
export const NEEDS_DATAPILOT = "The project health check needs the altimate-datapilot-cli package in this project's Python. Install it with pip, then run /health again."

/** A check can take minutes: the dbt adapter starts, then DataPilot reads the manifest. */
export const CHECK_MS = 9 * 60_000

/** How long the push gate waits for a check: inside the tool chain's phase deadline, past which a gate is given up on and the push runs. */
// The tool chain gives a phase 5 s; the push gate waits inside that. Kept here, not imported, to avoid an import cycle with the chain.
export const HEALTH_GATE_WAIT_MS = 4_000

/** How long /health waits for a running check before it answers with what it has. */
export const HEALTH_COMMAND_WAIT_MS = 3_000

/** The most issues the push refusal and the report list. */
export const LISTED = 10

export const NEEDS_CLI = 'Project health needs an altimate-code release with the dbt_health tool: npm i -g @altimateai/altimate-code@0.12.14'

export const HEALTH_NO_CLI = 'Project health needs the altimate-code CLI on your PATH: npm i -g @altimateai/altimate-code@0.12.14'

export const ROOT_FILES = new Set(['dbt_project.yml', 'profiles.yml', 'packages.yml', 'dependencies.yml', 'selectors.yml'])

export const SKIPPED_DIRS = /(?:^|\/)(?:target|dbt_packages|dbt_modules|node_modules|\.git|\.github|logs)\//

export const fresh = (): HealthState => ({ baseline: null, pending: [], touched: [], issues: [], problem: null, running: false })

/** dbt project roots by folder, null for a folder in no project. */
export const projects = new Map<string, string | null>()

export const pairKey = (i: Pick<HealthInsight, 'uniqueId' | 'name'>) => `${i.uniqueId}\u0000${i.name}`

/** A path with `/` separators and no `.`, `..` or empty parts, so two spellings of one file compare equal. */
export const norm = (p: string) => {
  const absolute = p.startsWith('/') || p.startsWith('\\')
  const parts: string[] = []
  for (const part of p.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..' && parts.length && parts[parts.length - 1] !== '..' && !/^[A-Za-z]:$/.test(parts[parts.length - 1]!)) parts.pop()
    else if (part !== '..' || !absolute) parts.push(part)
  }
  return (absolute ? '/' : '') + parts.join('/')
}

/** A path as the system names it: how `canonical` spells it, or `norm`'s spelling for a path it was not asked about. */
export type RealPath = (path: string) => string

/** The models whose SQL file or properties file is one of `files`; `real` names the paths as `canonical` resolved them. */
export function modelsOfFiles(files: readonly string[], insights: readonly HealthInsight[], real: RealPath = norm): Set<string> {
  const changed = new Set(files.map(real))
  const ids = new Set<string>()
  for (const i of insights) if ((i.file && changed.has(real(i.file))) || (i.properties && changed.has(real(i.properties)))) ids.add(i.uniqueId)
  return ids
}

/** The insights the baseline lacks, on the given models. */
export function newIssues(insights: readonly HealthInsight[], baseline: readonly string[], models: ReadonlySet<string>): HealthInsight[] {
  const had = new Set(baseline)
  return insights.filter(i => models.has(i.uniqueId) && !had.has(pairKey(i)))
}

export const shortName = (id: string) => id.split('.').pop() ?? id

/** "2 new health issues · stg_orders: hard coded references (+1 more model) · /health" */
export function bandText(issues: readonly HealthInsight[]): string {
  const first = issues[0]
  if (!first) return ''
  const more = new Set(issues.map(i => i.uniqueId)).size - 1
  return `${issues.length} new health issue${issues.length === 1 ? '' : 's'} · ${shortName(first.uniqueId)}: ${first.name.toLowerCase()}${more > 0 ? ` (+${more} more model${more === 1 ? '' : 's'})` : ''} · /${HEALTH_COMMAND}`
}

export function reportText(issues: readonly HealthInsight[]): string {
  const lines = issues.slice(0, LISTED).map(i => `- ${shortName(i.uniqueId)}: ${i.name.toLowerCase()} (${i.severity.toLowerCase()}) ${i.message}${i.recommendation ? ` → ${i.recommendation}` : ''}`)
  if (issues.length > LISTED) lines.push(`- and ${issues.length - LISTED} more`)
  return lines.join('\n')
}

export const OPERATORS = new Set([';', '&', '|', '(', ')', '\n', '{', '}'])

/** Words that come before the command they apply to: `sudo git push`, `FOO=1 git push`, `! git push`. */
export const LEADERS = new Set(['sudo', 'command', 'env', 'time', 'nohup', 'exec', 'builtin', 'nice', 'doas', '!', 'if', 'then', 'else', 'elif', 'do', 'while', 'until'])

/** The options of those words that take their value as the next word. */
export const LEADER_VALUE_OPTIONS: Record<string, readonly string[]> = {
  sudo: ['-u', '-g', '-h', '-p', '-C', '-D', '-R', '-T', '-U'],
  doas: ['-u', '-C'],
  env: ['-u', '-C', '-S'],
  nice: ['-n'],
}

/** git's options that take their value as the next word. */
export const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env'])

export const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh'])

/** Where the heredoc started by `<<` at `i` ends: its delimiter, whether it was quoted, and `<<` at `i` is one at all (not `<<<`, not a shift in `$((x<<2))`). */
export function heredocAt(text: string, i: number): { delimiter: string; quoted: boolean; strip: boolean; end: number } | null {
  if (text[i] !== '<' || text[i + 1] !== '<' || text[i + 2] === '<' || text[i - 1] === '<') return null
  let j = i + 2
  const strip = text[j] === '-'
  if (strip) j++
  while (text[j] === ' ' || text[j] === '\t') j++
  let delimiter = ''
  let quoted = false
  for (; j < text.length && !/[\s;&|()<>]/.test(text[j]!); j++) {
    if (text[j] === "'" || text[j] === '"') {
      quoted = true
      const close = text.indexOf(text[j]!, j + 1)
      delimiter += text.slice(j + 1, close < 0 ? text.length : close)
      j = close < 0 ? text.length : close
    } else if (text[j] === '\\') {
      quoted = true
      delimiter += text[++j] ?? ''
    } else delimiter += text[j]
  }
  // A `<<` with no closing line after it is a shift (`$((a<<b))`), not a heredoc.
  if (!delimiter) return null
  const closes = (line: string) => (strip ? line.replace(/^\t+/, '') : line).replace(/\r$/, '') === delimiter
  const eol = text.indexOf('\n', j)
  if (eol < 0 || !text.slice(eol + 1).split('\n').some(closes)) return null
  return { delimiter, quoted, strip, end: j - 1 }
}

/** The body of a heredoc whose line ends at `eol`: its text, and where the line after its delimiter line starts. */
export function heredocBody(text: string, eol: number, doc: { delimiter: string; strip: boolean }): { body: string; next: number } {
  let at = eol + 1
  let body = ''
  while (at < text.length) {
    const end = text.indexOf('\n', at)
    const line = text.slice(at, end < 0 ? text.length : end)
    at = end < 0 ? text.length : end + 1
    if ((doc.strip ? line.replace(/^\t+/, '') : line).replace(/\r$/, '') === doc.delimiter) break
    body += line + '\n'
  }
  return { body, next: at }
}

/** The index of the `)` that closes the `$(` at `open`, skipping quotes and heredoc bodies; text.length when it never closes. */
export function substitutionEnd(text: string, open: number): number {
  let depth = 1
  const pending: { delimiter: string; strip: boolean }[] = []
  for (let j = open + 1; j < text.length; j++) {
    const c = text[j]!
    if (c === '\\') j++
    else if (c === "'") {
      const close = text.indexOf("'", j + 1)
      j = close < 0 ? text.length : close
    } else if (c === '"') {
      for (j++; j < text.length && text[j] !== '"'; j++) if (text[j] === '\\') j++
    } else if (c === '<') {
      const doc = heredocAt(text, j)
      if (doc) {
        pending.push(doc)
        j = doc.end
      }
    } else if (c === '\n' && pending.length) {
      for (const doc of pending.splice(0)) j = heredocBody(text, j, doc).next - 1
    } else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return j
  }
  return text.length
}

/** The inner text of each `$(...)` and backtick substitution in `text`. */
export function substitutionsIn(text: string): string[] {
  const out: string[] = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '$' && text[i + 1] === '(') {
      const j = substitutionEnd(text, i + 1)
      out.push(text.slice(i + 2, j))
      i = j
    } else if (text[i] === '`') {
      const close = text.indexOf('`', i + 1)
      out.push(text.slice(i + 1, close < 0 ? text.length : close))
      i = close < 0 ? text.length : close
    }
  }
  return out
}

/** The simple commands of a shell line, each as its words with quotes removed; a quoted word stays one word. A redirect is its own word (`>`, `>>`, `2>`) before its target; a heredoc body is text, not commands, unless a shell reads it as its script or an unquoted body substitutes commands. */
export function simpleCommands(line: string): string[][] {
  const commands: string[][] = []
  const nested: string[][] = []
  const heredocs: { delimiter: string; quoted: boolean; strip: boolean; owner: string[] }[] = []
  let words: string[] = []
  let word = ''
  let inWord = false
  // Whether the word being read has quoted or escaped text: digits then are an argument, not a file descriptor.
  let quoted = false
  const endWord = () => {
    if (inWord) words.push(word)
    word = ''
    inWord = false
    quoted = false
  }
  const bareDescriptor = () => inWord && !quoted && /^\d+$/.test(word)
  const endCommand = () => {
    endWord()
    if (words.length) commands.push(words)
    words = []
  }
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (c === '#' && !inWord && !(line[i - 1] === '{' && line[i - 2] === '$')) {
      // An unquoted `#` at the start of a word is a comment to the end of the line: its quotes and commands are text.
      // The `#` of `${#name}` (a length) is not one: `{` ends the word before it.
      const end = line.indexOf('\n', i)
      i = end < 0 ? line.length : end - 1
    } else if (c === "'") {
      quoted = true
      const close = line.indexOf("'", i + 1)
      word += line.slice(i + 1, close < 0 ? line.length : close)
      inWord = true
      i = close < 0 ? line.length : close
    } else if (c === '"') {
      inWord = true
      quoted = true
      i++
      for (; i < line.length && line[i] !== '"'; i++) {
        if ((line[i] === '$' && line[i + 1] === '(') || line[i] === '`') {
          // A substitution inside quotes still runs: its commands are commands of the line.
          let j = i
          if (line[i] === '`') {
            j = line.indexOf('`', i + 1)
            if (j < 0) j = line.length
          } else j = substitutionEnd(line, i + 1)
          nested.push(...substitutionsIn(line.slice(i, j + 1)).flatMap(simpleCommands))
          word += line.slice(i, j + 1)
          i = j
          continue
        }
        if (line[i] === '\\' && i + 1 < line.length) i++
        word += line[i]
      }
    } else if (c === '\\' && line[i + 1] === '\n') {
      i++
    } else if (c === '\\' && i + 1 < line.length) {
      word += line[++i]
      inWord = true
      quoted = true
    } else if (c === '$' && line[i + 1] === '(') {
      endCommand()
      i++
    } else if (c === '<' && heredocAt(line, i)) {
      const doc = heredocAt(line, i)!
      // The command the heredoc feeds: the one being read now, which `words` goes on to hold.
      heredocs.push({ ...doc, owner: words })
      i = doc.end
    } else if (c === '\n' && heredocs.length) {
      endCommand()
      let at = i
      // A heredoc fed to a shell is that shell's script; an unquoted body's substitutions run either way.
      for (const doc of heredocs.splice(0)) {
        const { body, next } = heredocBody(line, at, doc)
        at = next - 1
        const bin = (doc.owner[leaderEnd(doc.owner)] ?? '').split('/').pop() ?? ''
        if (SHELLS.has(bin) && !doc.owner.some(w => /^-[a-z]*c$/.test(w))) nested.push(...simpleCommands(body))
        else if (!doc.quoted) nested.push(...substitutionsIn(body).flatMap(simpleCommands))
      }
      i = at
    } else if (c === '<' && line[i + 1] !== '(') {
      // An input redirect (`<`, `<<<`) is its own word before its target, as an output one is.
      if (!bareDescriptor()) endWord()
      word += '<'
      if (line.startsWith('<<', i + 1)) {
        word += '<<'
        i += 2
      } else if (line[i + 1] === '>') word += line[++i]
      inWord = true
      endWord()
    } else if (c === '>') {
      if (!bareDescriptor()) endWord()
      word += '>'
      if (line[i + 1] === '>' || line[i + 1] === '&' || line[i + 1] === '|') word += line[++i]
      inWord = true
      endWord()
    } else if (c === '`' || OPERATORS.has(c)) {
      endCommand()
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord()
    } else {
      word += c
      inWord = true
    }
  }
  endCommand()
  return [...commands, ...nested]
}

/** Where the command itself starts in a simple command's words: past env assignments, `sudo -u x`, `nice -n 10`, and the like. */
export function leaderEnd(words: readonly string[]): number {
  let i = 0
  let leader = ''
  while (i < words.length) {
    const w = words[i]!
    if (/^[A-Za-z_]\w*=/.test(w)) i++
    else if (/^\d*(>[>|&]?|<(<<|>)?)$/.test(w)) i += 2
    else if (LEADERS.has(w)) leader = words[i++]!
    else if (leader && w.startsWith('-')) i += LEADER_VALUE_OPTIONS[leader]?.includes(w) ? 2 : 1
    else break
  }
  return i
}

export function pushes(words: readonly string[]): boolean {
  const start = leaderEnd(words)
  let i = start
  const bin = (words[i] ?? '').split('/').pop() ?? ''
  if (SHELLS.has(bin)) {
    const c = words.findIndex((w, j) => j > i && /^-[a-z]*c$/.test(w))
    return c >= 0 && c + 1 < words.length && isGitPush(words[c + 1]!)
  }
  if (bin !== 'git') return false
  for (i++; i < words.length && words[i]!.startsWith('-'); i++) if (GIT_VALUE_OPTIONS.has(words[i]!)) i++
  return words[i] === 'push'
}

/** Whether a Bash command line runs `git push`, in a pipeline, a list, a subshell or `bash -c`; not one that only names it in quotes. */
export function isGitPush(command: string): boolean {
  return simpleCommands(command).some(pushes)
}

export const HEALTH_MODEL_FILE = /\.(sql|ya?ml)$/i

/** Commands that change the files they are given. */
export const WRITERS = new Set(['mv', 'cp', 'rm', 'tee', 'patch', 'touch', 'truncate', 'install', 'ln'])

/** git subcommands that change files in the working tree. */
export const GIT_WRITERS = new Set(['checkout', 'restore', 'apply', 'stash', 'reset', 'revert', 'merge', 'pull', 'rebase', 'cherry-pick', 'switch', 'mv', 'rm', 'am'])

/** The model-like file paths a Bash command line writes: redirects, `tee`, `sed -i`, `mv`, `git checkout -- file`; a relative path is given from the folder a `cd` before it moved to. */
export function filesWrittenBy(command: string): string[] {
  const out: string[] = []
  let cwd = ''
  const from = (w: string) => (w.startsWith('/') || /^[A-Za-z]:/.test(w) || !cwd ? w : `${cwd}/${w}`)
  for (const all of simpleCommands(command)) {
    // An input redirect's operand is read, not written.
    const words = all.filter((_, j) => !/^\d*<(<<|>)?$/.test(all[j - 1] ?? '') && !/^\d*<(<<|>)?$/.test(all[j]!))
    const models = (list: readonly string[]) => list.filter(w => HEALTH_MODEL_FILE.test(w) && !w.startsWith('-')).map(from)
    for (let i = 0; i < words.length; i++) {
      const redirect = /^\d*>[>|]?$/.exec(words[i]!)
      if (redirect) out.push(...models([words[i + 1] ?? '']))
    }
    const at = leaderEnd(words)
    const bin = (words[at] ?? '').split('/').pop() ?? ''
    const args = words.slice(at + 1)
    if (bin === 'cd') cwd = args[0] && !args[0].startsWith('-') && !args[0].startsWith('~') ? from(args[0]) : ''
    else if (SHELLS.has(bin)) {
      const c = args.findIndex(w => /^-[a-z]*c$/.test(w))
      if (c >= 0 && c + 1 < args.length) out.push(...filesWrittenBy(args[c + 1]!).map(from))
    } else if (WRITERS.has(bin)) out.push(...models(args))
    else if ((bin === 'sed' || bin === 'perl') && args.some(w => /^-[a-zA-Z]*i/.test(w) || w === '--in-place' || w.startsWith('--in-place='))) out.push(...models(args))
    else if (bin === 'git' && args.some(w => GIT_WRITERS.has(w))) out.push(...models(args))
  }
  return out
}

/** The `dbt_health` arguments for the plugin's `healthConfigPath` setting. */
export function toolArgs(configPath: unknown): Record<string, unknown> {
  const config = typeof configPath === 'string' ? configPath.trim() : ''
  return config ? { config_path: config } : {}
}

/** Why a `healthConfigPath` setting can't be used: it must stay inside the dbt project. Null when it can. */
export function configPathProblem(configPath: unknown): string | null {
  const config = typeof configPath === 'string' ? configPath.trim() : ''
  if (!config) return null
  if (/^([\\/]|[A-Za-z]:)/.test(config) || config.split(/[\\/]/).includes('..'))
    return 'Project health: the "Project health check config" setting must be a path inside the dbt project (relative, without ..).'
  return null
}

/** The insight that two columns of one name in different models describe themselves differently: it is about the project, so an edit does not make it new. */
export const SAME_NAMED_COLUMNS = 'column_name_inconsistent_desc'

/** The state a /clear carries, with the changes a conversation recorded on top of it. */
export function mergeKept(kept: HealthState, recorded: HealthState): HealthState {
  return {
    ...kept,
    baseline: kept.baseline ?? recorded.baseline,
    running: false,
    pending: [...new Set([...kept.pending, ...recorded.pending])],
    touched: [...new Set([...kept.touched, ...recorded.touched])],
    // A new change asks for a check again after a failed one, as markChanged does.
    ...(recorded.pending.length ? { problem: null } : {}),
  }
}

/** The refusal for `command` when the push gate is on and `issues` are open; null lets the command run. */
export function pushRefusal(blocks: unknown, command: string, issues: readonly HealthInsight[]): { deny: string } | null {
  if (!(blocks === true || blocks === 'true') || !isGitPush(command) || issues.length === 0) return null
  return {
    deny: `git push is held: the models changed this session have ${issues.length} new project health issue${issues.length === 1 ? '' : 's'}.\n${reportText(issues)}\nTell the user about them and stop; only the user can turn off "Project health blocks git push" in the plugin's settings.`,
  }
}

export const hold = (why: string) => ({
  deny: `git push is held: ${why}\nRun /${HEALTH_COMMAND} to check again; only the user can turn off "Project health blocks git push" in the plugin's settings.`,
})

// The folder noted before each command with its own `cd` ran, by call (by command when the call has no id); `folder` is null when the lookup ran out of time.
// Calls can overlap (a subagent's), so one slot would lose a start folder.
export const shellBefore = new Map<string, string | null>()

export const CHANGES_FOLDER = /\b(cd|pushd)\b/

/** Whether `editAfter` needs the file's text from before the edit (one extra read per edit). */
export const healthEditReadsBefore = false
// The helpers of the health feature that take no engine and register nothing; the rest is in integrations.tsx.
import type { HealthInsight, HealthState } from '../../types'
import { SHELLS, leaderEnd, simpleCommands } from '../shell'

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

/** git's options that take their value as the next word. */
export const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env'])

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
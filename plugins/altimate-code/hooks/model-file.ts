// Where a dbt model's SQL file is, for the panes that show a model's lines (Profile CTEs, SQL graph).
//
// Claude's own reads are only a last resort: it may have read the model through the shell, or read
// other files since. The project says where the model lives, so that is asked first.
import type { EngineInterface } from 'claude-code'

import { normalize, projectRoot, projectsBelow } from './bash-edits'
import { projectLayout } from './lineage-graph'
import { manifestNodes } from './sql-graph-source'

const MAX_DIRS = 3000
const MAX_DEPTH = 12
/** Folders listed at once while searching. */
const LISTING_BATCH = 16
/** A build or package folder: a `.sql` file there is not the model's own. */
export const NOT_A_MODEL_FILE = /(^|[\\/])(target|dbt_packages|dbt_modules)[\\/]/i

// Per conversation: every .sql file the main agent read or edited, by lowercased model name. The newest
// read of a name wins, and the map keeps the order of the reads, so the last entry is the most recent.
const remembered = new Map<string, string>()

/** The model a path is, by its file name: `models/Customers.sql` is `customers`. */
export const nameOfPath = (path: string) => path.replace(/\\/g, '/').split('/').pop()!.replace(/\.sql$/i, '').toLowerCase()

/** Remembers a model file the main agent opened. */
export function rememberModelFile(path: string) {
  if (!/\.sql$/i.test(path) || NOT_A_MODEL_FILE.test(path)) return
  const name = nameOfPath(path)
  remembered.delete(name)
  remembered.set(name, path)
}

/** The path of the model read or edited last, or null. */
export function lastRememberedModelFile(): string | null {
  let last: string | null = null
  for (const path of remembered.values()) last = path
  return last
}

/** The path remembered for a model name, or null. */
export const rememberedModelFile = (model: string): string | null => remembered.get(model.toLowerCase()) ?? null

/** The reads remembered now: a run keeps these, so a read that lands while it works is not part of its answer. */
export type ReadsAtStart = { read: string | null; paths: string[] }
export const readsAtStart = (model: string): ReadsAtStart => ({ read: rememberedModelFile(model), paths: [...remembered.values()] })

/** A new conversation starts with nothing remembered. */
export function forgetModelFiles() {
  remembered.clear()
}

async function fromManifest($: EngineInterface, root: string, model: string): Promise<string | null> {
  const nodes = await manifestNodes($, root)
  if (!nodes) return null
  let found = nodes.filter(node => node.resource_type === 'model' && typeof node.original_file_path === 'string' && String(node.name).toLowerCase() === model)
  if (found.length > 1) {
    // The same name in an installed package: the project's own model is the one asked about.
    const own = projectLayout(String(await $.fs.read(`${root}/dbt_project.yml`).catch(() => ''))).name
    found = found.filter(node => node.package_name === own)
  }
  // Versions of a model are nodes of one name, each with its own file (or sharing one): the model is its latest version.
  let files = [...new Set(found.map(node => node.original_file_path!.replace(/^\.?\/+/, '')))]
  if (files.length > 1) {
    const versioned = found.filter(node => node.version !== undefined && node.version !== null)
    const declared = versioned.find(node => node.latest_version != null && String(node.version) === String(node.latest_version))
    // Without a declared latest version the highest number is it; versions that are not numbers have no order.
    const latest = declared ?? (versioned.every(node => Number.isFinite(Number(node.version))) ? [...versioned].sort((x, y) => Number(y.version) - Number(x.version))[0] : undefined)
    if (versioned.length !== found.length || !latest) return null
    files = [latest.original_file_path!.replace(/^\.?\/+/, '')]
  }
  if (files.length !== 1 || !insideProject(files[0]!)) return null
  const path = `${root}/${files[0]}`
  return (await $.fs.exists(path).catch(() => false)) ? path : null
}

/** A path relative to the project that stays in it, is a `.sql` file, and is not in a build or package folder. */
const insideProject = (relative: string) => /\.sql$/i.test(relative) && !NOT_A_MODEL_FILE.test(`/${relative}`) && !relative.replace(/\\/g, '/').split('/').includes('..')

/**
 * The `<model>.sql` files under the project's model folders, never in a build or package folder, and whether the search
 * saw every folder: a search cut short by a limit or an unreadable folder cannot say that a file is the only one.
 */
async function searchModels($: EngineInterface, root: string, model: string): Promise<{ hits: string[]; complete: boolean }> {
  const yml = String(await $.fs.read(`${root}/dbt_project.yml`).catch(() => ''))
  // Settings that cannot be read say nothing of where the models are.
  if (!yml.trim()) return { hits: [], complete: false }
  const declared = projectLayout(yml).models
  const folders = declared
    .map(folder => normalize(folder).replace(/^\.$/, '').replace(/\/+$/, ''))
    .filter(folder => !folder.startsWith('/') && !folder.replace(/\\/g, '/').split('/').includes('..') && !NOT_A_MODEL_FILE.test(`/${folder}/`))
  // Folders the project names but that cannot be searched (outside it, or build folders) leave it open where the model is.
  let complete = folders.length === declared.length
  const found: string[] = []
  const wanted = `${model}.sql`
  let seen = 0
  for (const folder of folders) {
    let level = [folder ? `${root}/${folder}` : root]
    for (let depth = 0; level.length > 0; depth++) {
      if (depth > MAX_DEPTH) {
        complete = false
        break
      }
      // At most MAX_DIRS folders in all: the rest of a level that does not fit is not read, and the search says it was cut short.
      const room = Math.max(0, MAX_DIRS - seen)
      if (level.length > room) complete = false
      const dirs = level.slice(0, room)
      seen += dirs.length
      const next: string[] = []
      // A level is listed a few folders at a time, not one by one.
      for (let at = 0; at < dirs.length; at += LISTING_BATCH) {
        const batch = await Promise.all(
          dirs.slice(at, at + LISTING_BATCH).map(async dir => {
            try {
              return { dir, entries: await $.fs.list(dir) }
            } catch {
              // A folder that is not there holds nothing; one that is there and cannot be read leaves the search open.
              if (await $.fs.exists(dir).catch(() => true)) complete = false
              return null
            }
          }),
        )
        for (const listed of batch) {
          if (!listed) continue
          for (const entry of listed.entries) {
            if (entry.kind === 'dir') {
              if (!entry.name.startsWith('.') && !NOT_A_MODEL_FILE.test(`/${entry.name}/`)) next.push(`${listed.dir}/${entry.name}`)
            } else if (entry.name.toLowerCase() === wanted) found.push(`${listed.dir}/${entry.name}`)
          }
        }
      }
      if (seen >= MAX_DIRS) {
        if (next.length > 0) complete = false
        break
      }
      level = next
    }
  }
  return { hits: [...new Set(found)], complete }
}

/**
 * What one project says of a model: its file (the manifest's, else the only file of that name in its model folders),
 * or that it has none, or that it cannot say (a search cut short, or two files of that name).
 */
async function inProject($: EngineInterface, root: string, model: string): Promise<{ file: string | null; unsure: boolean }> {
  // A file of a project nested inside this one belongs to that project, as the panes treat it.
  const owned = async (path: string) => (await projectRoot($, path, true).catch(() => null)) === normalize(root)
  const manifest = await fromManifest($, root, model).catch(() => null)
  if (manifest && (await owned(manifest))) return { file: manifest, unsure: false }
  const found = await searchModels($, root, model).catch(() => ({ hits: [] as string[], complete: false }))
  const hits: string[] = []
  for (const hit of found.hits) if (await owned(hit)) hits.push(hit)
  return hits.length === 1 && found.complete ? { file: hits[0]!, unsure: false } : { file: null, unsure: hits.length > 1 || !found.complete }
}

/** The projects a model may be in: the session's, the ones the main agent's reads sit in, and (for a monorepo) the ones below the session folder. */
async function projectsFor($: EngineInterface, model: string, at: ReadsAtStart | undefined): Promise<{ roots: string[]; read: string | null; readRoot: string | null }> {
  const roots = new Set<string>()
  // The project of a file the main agent read under this model's name comes first: in a monorepo it says which project is meant.
  const read = at ? at.read : rememberedModelFile(model)
  const readRoot = read ? await projectRoot($, read, true).catch(() => null) : null
  if (readRoot) roots.add(readRoot)
  const cwd = (await $.session.cwd().catch(() => null)) as string | null
  const sessionRoot = (await $.session.root().catch(() => null)) as string | null
  const starts = [...new Set([cwd, sessionRoot].filter((one): one is string => !!one))]
  for (const start of starts) {
    const own = await projectRoot($, start, false).catch(() => null)
    if (own) roots.add(own)
  }
  for (const path of (at?.paths ?? [...remembered.values()]).slice().reverse()) {
    const own = await projectRoot($, path, true).catch(() => null)
    if (own) roots.add(own)
  }
  for (const start of starts) for (const own of await projectsBelow($, start).catch(() => [] as string[])) roots.add(own)
  return { roots: [...roots], read, readRoot }
}

/** The path a person typed: as given when absolute and there, else joined to the working folder, the session root or a project, whichever has the file; none when no folder has it. */
async function explicitFile($: EngineInterface, path: string, at: ReadsAtStart | undefined): Promise<string | null> {
  if (path.startsWith('/') || /^[a-z]:[\\/]/i.test(path)) return (await $.fs.exists(path).catch(() => false)) ? path : null
  const cwd = (await $.session.cwd().catch(() => null)) as string | null
  const sessionRoot = (await $.session.root().catch(() => null)) as string | null
  const { roots } = await projectsFor($, nameOfPath(path), at)
  for (const base of [...new Set([cwd, sessionRoot, ...roots].filter((one): one is string => !!one))]) {
    const joined = normalize(`${base}/${path}`)
    if (await $.fs.exists(joined).catch(() => false)) return joined
  }
  return null
}

/**
 * The file of a model, in this order: the explicit `.sql` path, the path altimate-code or the dbt manifest gives,
 * a search under the project's model folders (only when exactly one file has the name), then a file the main
 * agent read. Null when none of them finds it.
 */
export async function resolveModelFile($: EngineInterface, model: string, given: string | null = null, at?: ReadsAtStart): Promise<string | null> {
  if (/\.sql$/i.test(model)) return explicitFile($, model, at)
  const name = model.toLowerCase()
  // dbt writes a path from the project's root; a path that names no file falls through to the project's own answer.
  const path = given && /\.sql$/i.test(given) && !NOT_A_MODEL_FILE.test(given) ? given : null
  const absolute = !!path && (path.startsWith('/') || /^[a-z]:[\\/]/i.test(path))
  // An absolute path that is there needs no project to be chosen first.
  if (path && absolute && (await $.fs.exists(path).catch(() => false))) return path
  const { roots, read, readRoot } = await projectsFor($, name, at)
  if (path && !absolute && insideProject(path)) {
    // Several projects with a file at that path leave it open which one the tool meant, unless Claude read the model in one of them.
    const holding: string[] = []
    for (const root of roots) if (await $.fs.exists(`${root}/${path}`).catch(() => false) && (await projectRoot($, `${root}/${path}`, true).catch(() => null)) === root) holding.push(`${root}/${path}`)
    const mine = readRoot ? holding.find(one => one.startsWith(`${readRoot}/`)) : undefined
    if (mine ?? (holding.length === 1 ? holding[0] : undefined)) return (mine ?? holding[0])!
  }
  // The project Claude read the model in is the one meant: its answer, or else the file it read. Without such a read
  // the projects must agree, and a project that cannot say (or two that each hold a file of the name) leaves it open:
  // a guess would show another project's SQL. A read file in no dbt project is not a model's file at all.
  if (readRoot) {
    const own = await inProject($, readRoot, name)
    // The file read when this run began: a read that lands while the project answers is another model's, not this run's.
    return own.file ?? read
  }
  const answers = new Set<string>()
  let unsure = false
  for (const root of roots) {
    const one = await inProject($, root, name)
    unsure ||= one.unsure
    if (one.file) answers.add(one.file)
  }
  return answers.size === 1 && !unsure ? [...answers][0]! : null
}

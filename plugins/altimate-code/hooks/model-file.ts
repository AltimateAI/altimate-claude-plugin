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

/** A new conversation starts with nothing remembered. */
export function forgetModelFiles() {
  remembered.clear()
}

type ManifestNode = { resource_type?: string; name?: string; package_name?: string; original_file_path?: string; version?: string | number | null; latest_version?: string | number | null }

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
  const folders = projectLayout(String(await $.fs.read(`${root}/dbt_project.yml`).catch(() => ''))).models
    .map(folder => normalize(folder).replace(/^\.$/, '').replace(/\/+$/, ''))
    .filter(folder => !folder.startsWith('/') && !folder.replace(/\\/g, '/').split('/').includes('..') && !NOT_A_MODEL_FILE.test(`/${folder}/`))
  const found: string[] = []
  const wanted = `${model}.sql`
  let seen = 0
  let complete = true
  for (const folder of folders.length ? folders : ['models']) {
    let level = [folder ? `${root}/${folder}` : root]
    for (let depth = 0; level.length > 0; depth++) {
      if (depth > MAX_DEPTH) {
        complete = false
        break
      }
      const next: string[] = []
      for (const dir of level) {
        if (seen++ >= MAX_DIRS) {
          complete = false
          break
        }
        let entries: Awaited<ReturnType<EngineInterface['fs']['list']>>
        try {
          entries = await $.fs.list(dir)
        } catch {
          complete = false
          continue
        }
        for (const entry of entries) {
          if (entry.kind === 'dir') {
            if (!entry.name.startsWith('.') && !NOT_A_MODEL_FILE.test(`/${entry.name}/`)) next.push(`${dir}/${entry.name}`)
          } else if (entry.name.toLowerCase() === wanted) found.push(`${dir}/${entry.name}`)
        }
      }
      if (!complete && seen >= MAX_DIRS) break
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
  const manifest = await fromManifest($, root, model).catch(() => null)
  if (manifest) return { file: manifest, unsure: false }
  const { hits, complete } = await searchModels($, root, model).catch(() => ({ hits: [] as string[], complete: false }))
  return hits.length === 1 && complete ? { file: hits[0]!, unsure: false } : { file: null, unsure: hits.length > 1 || !complete }
}

/** The projects a model may be in: the session's, the ones the main agent's reads sit in, and (for a monorepo) the ones below the session folder. */
async function projectsFor($: EngineInterface, model: string): Promise<{ roots: string[]; readRoot: string | null }> {
  const roots = new Set<string>()
  // The project of a file the main agent read under this model's name comes first: in a monorepo it says which project is meant.
  const read = rememberedModelFile(model)
  const readRoot = read ? await projectRoot($, read, true).catch(() => null) : null
  if (readRoot) roots.add(readRoot)
  const cwd = (await $.session.cwd().catch(() => null)) as string | null
  const start = cwd || ((await $.session.root().catch(() => null)) as string | null)
  if (start) {
    const own = await projectRoot($, start, false).catch(() => null)
    if (own) roots.add(own)
  }
  for (const path of [...remembered.values()].reverse()) {
    const own = await projectRoot($, path, true).catch(() => null)
    if (own) roots.add(own)
  }
  if (start) for (const own of await projectsBelow($, start).catch(() => [] as string[])) roots.add(own)
  return { roots: [...roots], readRoot }
}

/**
 * The file of a model, in this order: the explicit `.sql` path, the path altimate-code or the dbt manifest gives,
 * a search under the project's model folders (only when exactly one file has the name), then a file the main
 * agent read. Null when none of them finds it.
 */
export async function resolveModelFile($: EngineInterface, model: string, given: string | null = null): Promise<string | null> {
  if (/\.sql$/i.test(model)) return model
  const name = model.toLowerCase()
  const { roots, readRoot } = await projectsFor($, name)
  if (given && /\.sql$/i.test(given) && !NOT_A_MODEL_FILE.test(given)) {
    // dbt writes a path from the project's root; a path that names no file falls through to the project's own answer.
    const absolute = given.startsWith('/') || /^[a-z]:[\\/]/i.test(given)
    if (absolute) {
      if (await $.fs.exists(given).catch(() => false)) return given
    } else if (insideProject(given)) {
      for (const root of roots) if (await $.fs.exists(`${root}/${given}`).catch(() => false)) return `${root}/${given}`
    }
  }
  // The project Claude read the model in is the one meant: its answer, or else the file it read. Without such a read
  // the projects must agree, and a project that cannot say (or two that each hold a file of the name) leaves it open:
  // a guess would show another project's SQL.
  if (readRoot) {
    const own = await inProject($, readRoot, name)
    return own.file ?? rememberedModelFile(name)
  }
  const answers = new Set<string>()
  let unsure = false
  for (const root of roots) {
    const one = await inProject($, root, name)
    unsure ||= one.unsure
    if (one.file) answers.add(one.file)
  }
  return answers.size === 1 && !unsure ? [...answers][0]! : rememberedModelFile(name)
}

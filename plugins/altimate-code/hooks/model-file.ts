// Where a dbt model's SQL file is, for the panes that show a model's lines (Profile CTEs, SQL graph).
//
// Claude's own reads are only a last resort: it may have read the model through the shell, or read
// other files since. The project says where the model lives, so that is asked first.
import type { EngineInterface } from 'claude-code'

import { projectRoot, projectsBelow, SKIP_DIRS } from './bash-edits'
import { projectLayout } from './lineage-graph'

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
  const text = await $.fs.read(`${root}/target/manifest.json`).catch(() => null)
  if (!text) return null
  let nodes: Record<string, ManifestNode>
  try {
    nodes = (JSON.parse(String(text)) as { nodes?: Record<string, ManifestNode> }).nodes ?? {}
  } catch {
    return null
  }
  let found = Object.values(nodes).filter(node => node?.resource_type === 'model' && typeof node.original_file_path === 'string' && String(node.name).toLowerCase() === model)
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
    const highest = versioned.every(node => Number.isFinite(Number(node.version))) ? [...versioned].sort((x, y) => Number(y.version) - Number(x.version))[0] : undefined
    const latest = declared ?? highest
    if (versioned.length !== found.length || !latest) return null
    files = [latest.original_file_path!.replace(/^\.?\/+/, '')]
  }
  if (files.length !== 1) return null
  const path = `${root}/${files[0]}`
  return (await $.fs.exists(path).catch(() => false)) ? path : null
}

/** Every `<model>.sql` under the project's model folders, never in a build or package folder. */
async function searchModels($: EngineInterface, root: string, model: string): Promise<string[]> {
  const folders = projectLayout(String(await $.fs.read(`${root}/dbt_project.yml`).catch(() => ''))).models
    .map(folder => folder.replace(/^\.\/+/, '').replace(/^\.$/, '').replace(/\/+$/, ''))
    .filter(folder => !folder.startsWith('..') && !folder.startsWith('/'))
  const found: string[] = []
  const wanted = `${model}.sql`
  let seen = 0
  for (const folder of folders.length ? folders : ['models']) {
    let level = [folder ? `${root}/${folder}` : root]
    for (let depth = 0; depth <= MAX_DEPTH && level.length > 0 && seen < MAX_DIRS; depth++) {
      const next: string[] = []
      for (const dir of level) {
        if (seen++ >= MAX_DIRS) break
        for (const entry of await $.fs.list(dir).catch(() => [])) {
          if (entry.kind === 'dir') {
            if (!entry.name.startsWith('.') && !SKIP_DIRS.has(entry.name)) next.push(`${dir}/${entry.name}`)
          } else if (entry.name.toLowerCase() === wanted) found.push(`${dir}/${entry.name}`)
        }
      }
      level = next
    }
  }
  return [...new Set(found)]
}

/** The projects a model may be in: the session's, the ones the main agent's reads sit in, and (for a monorepo) the ones below the session folder. */
async function projectsFor($: EngineInterface, model: string): Promise<string[]> {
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
  return [...roots]
}

/**
 * The file of a model, in this order: the explicit `.sql` path, the path altimate-code or the dbt manifest gives,
 * a search under the project's model folders (only when exactly one file has the name), then a file the main
 * agent read. Null when none of them finds it.
 */
export async function resolveModelFile($: EngineInterface, model: string, given: string | null = null): Promise<string | null> {
  if (/\.sql$/i.test(model)) return model
  const name = model.toLowerCase()
  const roots = await projectsFor($, name)
  if (given && /\.sql$/i.test(given) && !NOT_A_MODEL_FILE.test(given)) {
    // dbt writes a path from the project's root; a path that names no file falls through to the project's own answer.
    const absolute = given.startsWith('/') || /^[a-z]:[\\/]/i.test(given)
    for (const path of absolute ? [given] : roots.map(root => `${root}/${given}`)) if (await $.fs.exists(path).catch(() => false)) return path
  }
  // Project by project, the one Claude read in first: the manifest, else the only file of that name in its model folders.
  for (const root of roots) {
    const path = (await fromManifest($, root, name).catch(() => null)) ?? (await searchModels($, root, name).catch(() => [] as string[]).then(hits => (hits.length === 1 ? hits[0]! : null)))
    if (path) return path
  }
  return rememberedModelFile(name)
}

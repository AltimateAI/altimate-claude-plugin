// Where /sql-graph finds a model's compiled SQL and what the manifest calls each table it reads: the project's own
// files, never a service. A compile (dbt, on the person's machine) is run only when the model has no compiled SQL,
// or when its file, an ephemeral model it reads, a macro or dbt_project.yml changed after the last one.
import type { EngineInterface } from 'claude-code'

import type { SqlGraphView } from '../types'
import { normalize, projectRoot, projectsBelow } from './bash-edits'
import { compiledScratch, profileTypeCached, runDbtSubcommand } from './dbt-mods'
import { manifestFile, projectName } from './package-runner'
import { buildGraph, type Catalog, type ManifestNode } from './sql-graph-local'
import { bracketNames, type Fold, nameKey } from './sql-graph-view'

// $.fs.read refuses files over 4 MiB: a larger manifest cannot be read here, and /sql-graph asks altimate-code for that graph instead.
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024

type RawNode = ManifestNode & { version?: string | number | null; latest_version?: string | number | null; alias?: string; relation_name?: string; original_file_path?: string; compiled_code?: string; compiled_sql?: string; path?: string; patch_path?: string; depends_on?: { nodes?: string[] }; config?: { materialized?: string } }
type Loaded = { manifest: string; mtimeMs: number; nodes: RawNode[]; byRelation: Map<string, RawNode[]>; brackets: boolean; fold: Fold }
/** How a warehouse reads a name: Snowflake raises an unquoted name to upper case and Postgres lowers it, and on both a quoted name is
 *  exactly as written. Every other adapter compares names in any case, quoted or not. */
const foldOf = (adapter: string | undefined): Fold => (/^snowflake$/i.test(adapter ?? '') ? 'upper' : /^postgres$/i.test(adapter ?? '') ? 'lower' : null)

const cache = new Map<string, Loaded>()
const dirname = (path: string) => path.replace(/[\\/][^\\/]*$/, '') || path
// A table's name part by part: a dot inside a quoted part ("a.b") is not a dot between parts (a.b).
const key = (parts: readonly string[]) => parts.map(part => part.toLowerCase()).join('\u0001')
/** A table's name part by part, each with whether it was quoted. */
export const quotedRelationParts = (name: string) =>
  [...name.matchAll(/"((?:[^"]|"")+)"|`((?:[^`]|``)+)`|\[((?:[^\]]|\]\])+)\]|([^."`[\]\s]+)/g)].flatMap(one =>
    one[2] !== undefined ? one[2].replace(/``/g, '`').split('.').map(part => ({ part, quoted: true })) : [{ part: one[1]?.replace(/""/g, '"') ?? one[3]?.replace(/\]\]/g, ']') ?? one[4]!, quoted: one[4] === undefined }],
  )
export const relationParts = (name: string) => quotedRelationParts(name).map(one => one.part)
const TABLES = new Set(['model', 'seed', 'snapshot', 'source'])

async function load($: EngineInterface, manifest: string): Promise<Loaded | 'large' | null> {
  const stat = await $.fs.stat(manifest).catch(() => null)
  if (!stat || stat.kind !== 'file') return null
  if (stat.size > MAX_MANIFEST_BYTES) return 'large'
  const hit = cache.get(manifest)
  if (hit && hit.mtimeMs === stat.mtimeMs) return hit
  let raw: { nodes?: Record<string, RawNode>; sources?: Record<string, RawNode>; metadata?: { adapter_type?: string } }
  try {
    raw = JSON.parse(String(await $.fs.read(manifest)))
  } catch {
    return null
  }
  const nodes = [...Object.values(raw.nodes ?? {}), ...Object.values(raw.sources ?? {})].filter(node => node && TABLES.has(String(node.resource_type)))
  const byRelation = new Map<string, RawNode[]>()
  for (const node of nodes) {
    // A table is known by its full name, and by the shorter forms a model writes (schema.table, table).
    const parts = node.relation_name ? relationParts(node.relation_name) : []
    if (parts.length === 0) continue
    for (let i = 0; i < parts.length; i++) {
      const name = key(parts.slice(i))
      byRelation.set(name, [...(byRelation.get(name) ?? []), node])
    }
  }
  const loaded = { manifest, mtimeMs: stat.mtimeMs, nodes, byRelation, brackets: bracketNames(raw.metadata?.adapter_type), fold: foldOf(raw.metadata?.adapter_type) }
  cache.set(manifest, loaded)
  return loaded
}

/** The dbt project folders to look in: the file Claude last touched, then the session's own. */
async function roots($: EngineInterface, file: string | null): Promise<{ found: string[]; searched: boolean }> {
  const found: string[] = []
  const push = (root: string | null) => {
    if (root && !found.includes(normalize(root))) found.push(normalize(root))
  }
  if (file) push(await projectRoot($, file, true).catch(() => null))
  const session = await $.session.root().catch(() => null)
  const cwd = await $.session.cwd().catch(() => null)
  for (const start of [session, cwd]) if (start) push(await projectRoot($, start, false).catch(() => null))
  // `searched`: no project holds the session's folder, so these are the ones below it, any of which may be the one meant.
  const searched = found.length === 0
  if (searched) for (const start of [session, cwd]) if (start) for (const below of await projectsBelow($, start).catch(() => [])) push(below)
  return { found, searched }
}

/** The model's manifest node: the one named `model` (models and snapshots), the project's own first. */
function modelNode(loaded: Loaded, model: string, pkg: string | null, file: string | null): RawNode | null {
  // A path names a model by its file; case never tells two models apart.
  const isPath = /\.sql$/i.test(model)
  const wanted = (isPath ? model.replace(/\\/g, '/').split('/').pop()!.replace(/\.sql$/i, '') : model).toLowerCase()
  const at = file ? normalize(file) : ''
  // A versioned model's file (orders_v2.sql) is not its name (orders): the file given, however the model was named, says which it is.
  const named = loaded.nodes.filter(node => (node.resource_type === 'model' || node.resource_type === 'snapshot') && (String(node.name).toLowerCase() === wanted || (!!at && !!node.original_file_path && at.endsWith(`/${node.original_file_path}`))))
  const own = pkg ? named.filter(node => node.package_name === pkg) : []
  const pool = own.length ? own : named
  if (pool.length <= 1) return pool[0] ?? null
  // Versions and same-named models of other packages: the one in the file Claude read.
  const there = pool.filter(node => node.original_file_path && at.endsWith(`/${node.original_file_path}`))
  // Versions that share one file, or (with no file given) versions of one model: the declared latest one.
  const candidates = there.length || file ? there : pool
  return candidates.find(node => node.version != null && node.latest_version != null && String(node.version) === String(node.latest_version)) ?? there[0] ?? null
}

/** When the project's own inputs to a compile last changed: its settings and its macros (their files, as far as the first 300 entries go). */
async function inputsChanged($: EngineInterface, root: string): Promise<number> {
  let newest = (await $.fs.stat(`${root}/dbt_project.yml`).catch(() => null))?.mtimeMs ?? 0
  let budget = 300
  const yml = String(await $.fs.read(`${root}/dbt_project.yml`).catch(() => ''))
  const inline = /^macro-paths:\s*\[([^\]]*)\]/m.exec(yml)?.[1]?.split(',')
  const block = /^macro-paths:[ \t]*(?:#.*)?\n((?:[ \t]*-[^\n]*\n?)+)/m.exec(yml)?.[1]?.split('\n').map(line => line.replace(/^\s*-\s*/, '').replace(/\s+#.*$/, ''))
  const declared = (inline ?? block)?.map(one => one.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  const queue = (declared?.length ? declared : ['macros']).map(one => normalize(one.startsWith('/') ? one : `${root}/${one}`))
  while (queue.length > 0 && budget > 0) {
    const dir = queue.shift()!
    for (const entry of await $.fs.list(dir).catch(() => [])) {
      if (--budget < 0) break
      const path = `${dir}/${entry.name}`
      if (entry.kind === 'dir') queue.push(path)
      else newest = Math.max(newest, (await $.fs.stat(path).catch(() => null))?.mtimeMs ?? 0)
    }
  }
  return newest
}

/** The manifest the project writes: the folder its dbt_project.yml names as target-path, else the usual one. */
async function manifestOf($: EngineInterface, root: string): Promise<string> {
  const declared = /^target-path:\s*['"]?([^'"#\n]+?)['"]?\s*(?:#.*)?$/m.exec(String(await $.fs.read(`${root}/dbt_project.yml`).catch(() => '')))?.[1]?.trim()
  if (declared) {
    const custom = normalize(declared.startsWith('/') ? declared : `${root}/${declared}`) + '/manifest.json'
    if (await $.fs.exists(custom).catch(() => false)) return custom
  }
  return manifestFile($, root)
}

/** Whether the manifest the project at `root` writes comes from an adapter that quotes names in brackets; false when there is no manifest to say. */
export async function manifestBrackets($: EngineInterface, root: string): Promise<boolean> {
  const loaded = await load($, await manifestOf($, root)).catch(() => null)
  if (loaded !== 'large') return loaded !== null && loaded.brackets
  // A manifest too large to read here: the adapter comes from the profile dbt would use.
  const type = await profileTypeCached($, root).catch(() => null)
  return bracketNames(typeof type === 'string' ? type : null)
}

/** Whether the manifest of the project a model file is in comes from an adapter that quotes names in brackets. */
export async function fileBrackets($: EngineInterface, file: string): Promise<boolean> {
  const root = await projectRoot($, file, true).catch(() => null)
  return root ? manifestBrackets($, root) : false
}

/** The model-like nodes of the manifest the project at `root` writes (its target-path, a runner's manifest, the 4 MiB limit and the cache all as /sql-graph has them); null when there is none. */
export async function manifestNodes($: EngineInterface, root: string): Promise<(ManifestNode & { original_file_path?: string; version?: string | number | null; latest_version?: string | number | null })[] | null> {
  const loaded = await load($, await manifestOf($, root))
  return loaded && loaded !== 'large' ? loaded.nodes : null
}

/** The ephemeral models a node reads, directly or through other ephemeral ones: dbt writes their SQL into the node's own compiled SQL. */
function ephemeralParents(loaded: Loaded, node: RawNode): RawNode[] {
  const byId = new Map(loaded.nodes.map(one => [one.unique_id, one]))
  const found: RawNode[] = []
  const queue = [...(node.depends_on?.nodes ?? [])]
  for (const id of queue) {
    const parent = byId.get(id)
    if (parent?.config?.materialized !== 'ephemeral' || found.includes(parent)) continue
    found.push(parent)
    queue.push(...(parent.depends_on?.nodes ?? []))
  }
  return found
}

/** The folder a node's `original_file_path` is relative to: the project's own, or the installed package's. */
const sourceRoot = (root: string, own: string | null, installed: string, node: RawNode) => (own && node.package_name && node.package_name !== own ? `${installed}/${node.package_name}` : root)

/** The folder dbt installs packages in: `packages-install-path` of dbt_project.yml, `dbt_packages` when absent or a Jinja value. */
async function installPath($: EngineInterface, root: string): Promise<string> {
  const configured = /^packages-install-path:\s*['"]?([^'"#\n]+?)['"]?\s*(?:#.*)?$/m.exec(String(await $.fs.read(`${root}/dbt_project.yml`).catch(() => '')))?.[1]
  const given = configured && !configured.includes('{{') ? configured : 'dbt_packages'
  return normalize(/^(?:\/|[A-Za-z]:)/.test(given) ? given : `${root}/${given}`)
}

/** A node's compiled SQL: its file under target/compiled, else the manifest's copy; null when there is none or a file it was built from is newer. `inputs` is when the project's settings and macros last changed. */
async function compiledOf($: EngineInterface, loaded: Loaded, root: string, own: string | null, node: RawNode, inputs: () => Promise<number>): Promise<string | null> {
  const relative = node.original_file_path
  if (!relative) return null
  // The model's own file and those of the ephemeral models inlined into it.
  let source = 0
  const installed = await installPath($, root)
  for (const one of [node, ...ephemeralParents(loaded, node)]) if (one.original_file_path) source = Math.max(source, (await $.fs.stat(`${sourceRoot(root, own, installed, one)}/${one.original_file_path}`).catch(() => null))?.mtimeMs ?? 0)
  const file = `${dirname(loaded.manifest)}/compiled/${node.package_name ?? ''}/${relative}`
  const stat = await $.fs.stat(file).catch(() => null)
  if (stat && stat.kind === 'file') {
    if (source > stat.mtimeMs) return null
    if ((await inputs()) > stat.mtimeMs) return null
    return String(await $.fs.read(file).catch(() => '')) || null
  }
  const code = node.compiled_code ?? node.compiled_sql
  if (typeof code !== 'string' || !code.trim()) return null
  return source > loaded.mtimeMs || (await inputs()) > loaded.mtimeMs ? null : code
}

/** `inputsChanged` for one graph: the folders are walked once, however many tables the graph reads. */
function inputsOnce($: EngineInterface, root: string): () => Promise<number> {
  let walked: Promise<number> | null = null
  return () => (walked ??= inputsChanged($, root))
}

function catalogOf($: EngineInterface, loaded: Loaded, root: string, own: string | null, inputs: () => Promise<number>): Catalog {
  return {
    find(parts, quoted) {
      // Where case can tell two tables apart, each side is read as the warehouse reads it: a name matching only in another case is another table, left external.
      const hits = (loaded.byRelation.get(key(parts)) ?? []).filter(hit => {
        if (!loaded.fold) return true
        const written = quotedRelationParts(hit.relation_name ?? '').slice(-parts.length)
        return parts.every((part, at) => nameKey(part, quoted?.[at] ?? false, loaded.fold) === nameKey(written[at]!.part, written[at]!.quoted, loaded.fold))
      })
      return hits.length === 1 ? hits[0]! : null
    },
    compiled: node => compiledOf($, loaded, root, own, node as RawNode, inputs),
  }
}

/** `root` is the project the graph was built from. */
export type LocalGraph =
  | { graph: SqlGraphView; root: string; brackets: boolean }
  | { message: string }
  /** The manifest is over 4 MiB: the graph is not built here, and the caller may ask altimate-code. */
  | { tooLarge: true; message: string }

/** What dbt selects the model by: its name, `.v<version>` when versioned and `<package>.` when it is not the project's own; the text as typed when the manifest does not know it. */
function selectorOf(node: RawNode | null, pkg: string | null, typed: string): string {
  if (!node?.name) return typed
  const versioned = node.version != null && node.version !== '' ? `${node.name}.v${node.version}` : String(node.name)
  return node.package_name && node.package_name !== pkg ? `${node.package_name}.${versioned}` : versioned
}

/** The model's SQL graph from its compiled SQL; a message that says what is missing otherwise. */
/** `compile: false` never runs dbt: a model with no current compiled SQL is then said so, not compiled. */
export async function localGraph($: EngineInterface, model: string, file: string | null, options: { compile?: boolean } = {}): Promise<LocalGraph> {
  const { found, searched } = await roots($, file)
  if (found.length === 0) return { message: `No dbt project found for ${model}: open the project's folder, or read the model's file first.` }
  // With no file to say which project, a name that several of the projects below hold is not one of theirs to pick.
  let folders = found
  if (searched && !file && found.length > 1) {
    const holding: string[] = []
    // A project whose manifest is missing, unreadable or too large cannot say it does not hold the name.
    let unsure = false
    for (const root of found) {
      const read = await load($, await manifestOf($, root)).catch(() => null)
      if (!read || read === 'large') unsure = true
      else if (modelNode(read, model, await projectName($, root), null)) holding.push(root)
    }
    if (holding.length > 1 || (holding.length === 1 && unsure)) return { message: `${model} is in more than one project here: read its file first, or open one project's folder.` }
    // The one project that holds the name is the one to look in, and to compile.
    if (holding.length === 1) folders = holding
  }
  let compiled = false
  let sawModel = false
  let tooLargeRoot: string | null = null
  for (const root of folders) {
    const pkg = await projectName($, root)
    const inputs = inputsOnce($, root)
    /** The model in one manifest, with its compiled SQL when that is current. */
    const look = async (manifest: string) => {
      const read = await load($, manifest)
      if (read === 'large') return 'large' as const
      const node = read ? modelNode(read, model, pkg, file) : null
      return { loaded: read, node, sql: read && node ? await compiledOf($, read, root, pkg, node, inputs) : null }
    }
    const build = async (seen: Exclude<Awaited<ReturnType<typeof look>>, 'large'>): Promise<LocalGraph> => {
      const graph = await buildGraph(seen.sql!, model, seen.node!.unique_id, catalogOf($, seen.loaded!, root, pkg, inputs), seen.loaded!.brackets, seen.loaded!.fold)
      return graph ? { graph, root, brackets: seen.loaded!.brackets } : { message: `The SQL of ${model} could not be read as a WITH clause and a final select.` }
    }
    // The project's own compiled SQL first.
    // Looked for again after a compile: a custom target-path has no manifest before it.
    const own = await look(await manifestOf($, root))
    if (own === 'large') {
      tooLargeRoot = root
      continue
    }
    if (own.sql) return build(own)
    if (own.node) sawModel = true
    // Then what this session's last compile of a model wrote in the plugin's own folder: never the project's target folder.
    let scratch = await compiledScratch($, root).catch(() => null)
    // The model as the scratch manifest resolved it: it names the model when the project's own manifest has no node for it.
    let resolved = own.node
    if (scratch) {
      const there = await look(`${scratch}/manifest.json`)
      if (there === 'large') {
        tooLargeRoot = root
        continue
      }
      if (there.sql) return build(there)
      if (there.node) sawModel = true
      resolved = resolved ?? there.node
    }
    // Nothing to read, or it is older than the model's file: one compile of the model and its ancestors, then look again.
    if (options.compile === false) continue
    if (!(await runDbtSubcommand($, root, 'compile', selectorOf(resolved, pkg, model)).catch(() => false))) continue
    compiled = true
    scratch = await compiledScratch($, root).catch(() => null)
    if (!scratch) continue
    const after = await look(`${scratch}/manifest.json`)
    if (after === 'large') {
      tooLargeRoot = root
      continue
    }
    if (after.sql) return build(after)
    if (after.node) sawModel = true
  }
  if (tooLargeRoot) {
    return { tooLarge: true, message: `The manifest of ${tooLargeRoot} is over 4 MiB, more than /sql-graph can read: ${model} has no graph here.` }
  }
  if (compiled) return { message: `dbt compile ran, but ${model} has no compiled SQL: is it a model of this project?` }
  return {
    message: sawModel
      ? `${model} has no current compiled SQL and dbt compile did not finish: run dbt compile, then /sql-graph ${model}.`
      : `${model} is not in the project's manifest: run dbt compile, then /sql-graph ${model}.`,
  }
}

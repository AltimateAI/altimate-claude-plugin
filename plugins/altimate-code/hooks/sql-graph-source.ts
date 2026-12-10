// Where /sql-graph finds a model's compiled SQL and what the manifest calls each table it reads: the project's own
// files, never a service. A compile (dbt, on the person's machine) is run only when the model has no compiled SQL,
// or when its file, an ephemeral model it reads, a macro or dbt_project.yml changed after the last one.
import type { EngineInterface } from 'claude-code'

import type { SqlGraphView } from '../types'
import { normalize, projectRoot, projectsBelow } from './bash-edits'
import { compiledScratch, profileTypeCached, runDbtSubcommand } from './dbt-mods'
import { targetFolder } from './dbt-mods-core'
import { manifestFile, projectName } from './package-runner'
import { buildGraph, type Catalog, type ManifestNode } from './sql-graph-local'
import { bracketNames, type Fold, nameKey, nameParts } from './sql-graph-view'
import { walkFiles } from './walk-files'

// $.fs.read refuses files over 4 MiB: a larger manifest cannot be read here, and /sql-graph asks altimate-code for that graph instead.
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024

type RawNode = ManifestNode & { fqn?: string[]; version?: string | number | null; latest_version?: string | number | null; alias?: string; relation_name?: string; original_file_path?: string; compiled_code?: string; compiled_sql?: string; path?: string; patch_path?: string; depends_on?: { nodes?: string[] }; config?: { materialized?: string } }
type Loaded = { manifest: string; mtimeMs: number; nodes: RawNode[]; byId: Map<string | undefined, RawNode>; byRelation: Map<string, RawNode[]>; brackets: boolean; fold: Fold }
/**
 * How a warehouse reads a name. Snowflake and Oracle raise an unquoted name to upper case and keep a quoted one exactly as written;
 * Postgres lowers an unquoted name and keeps a quoted one exactly. Redshift folds every name to lower case, a quoted one too
 * (while `enable_case_sensitive_identifier` is off, its default), so it is read in any case, like the adapters with no rule of their own.
 */
const foldOf = (adapter: string | undefined): Fold => (/^(?:snowflake|oracle)$/i.test(adapter ?? '') ? 'upper' : /^postgres$/i.test(adapter ?? '') ? 'lower' : null)

const cache = new Map<string, Loaded>()
const dirname = (path: string) => path.replace(/[\\/][^\\/]*$/, '') || path
// A table's name part by part: a dot inside a quoted part ("a.b") is not a dot between parts (a.b).
const key = (parts: readonly string[]) => parts.map(part => part.toLowerCase()).join('\u0001')
export const relationParts = (name: string) => nameParts(name).map(one => one.part)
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
  const loaded = { manifest, mtimeMs: stat.mtimeMs, nodes, byId: new Map(nodes.map(one => [one.unique_id, one])), byRelation, brackets: bracketNames(raw.metadata?.adapter_type), fold: foldOf(raw.metadata?.adapter_type) }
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
  const yml = String(await $.fs.read(`${root}/dbt_project.yml`).catch(() => ''))
  const inline = /^macro-paths:\s*\[([^\]]*)\]/m.exec(yml)?.[1]?.split(',')
  const block = /^macro-paths:[ \t]*(?:#.*)?\n((?:[ \t]*-[^\n]*\n?)+)/m.exec(yml)?.[1]?.split('\n').map(line => line.replace(/^\s*-\s*/, '').replace(/\s+#.*$/, ''))
  const declared = (inline ?? block)?.map(one => one.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  const queue = (declared?.length ? declared : ['macros']).map(one => normalize(one.startsWith('/') ? one : `${root}/${one}`))
  for (const path of await walkFiles($, queue, { budget: 300 })) newest = Math.max(newest, (await $.fs.stat(path).catch(() => null))?.mtimeMs ?? 0)
  return newest
}

/** The manifest the project writes: the folder its dbt_project.yml names as target-path, else the usual one. */
async function manifestOf($: EngineInterface, root: string): Promise<string> {
  const custom = `${targetFolder(root, String(await $.fs.read(`${root}/dbt_project.yml`).catch(() => '')))}/manifest.json`
  if (await $.fs.exists(custom).catch(() => false)) return custom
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
  const found: RawNode[] = []
  const queue = [...(node.depends_on?.nodes ?? [])]
  for (const id of queue) {
    const parent = loaded.byId.get(id)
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

/** A node's compiled SQL: its file under target/compiled, else the manifest's copy; null when there is none or a file it was built from is newer. `scan` holds what is read from the project once for a whole graph. */
async function compiledOf($: EngineInterface, loaded: Loaded, root: string, own: string | null, node: RawNode, scan: Scan): Promise<string | null> {
  const relative = node.original_file_path
  if (!relative) return null
  // The model's own file and those of the ephemeral models inlined into it.
  let source = 0
  const installed = await scan.installed()
  for (const one of [node, ...ephemeralParents(loaded, node)]) if (one.original_file_path) source = Math.max(source, (await $.fs.stat(`${sourceRoot(root, own, installed, one)}/${one.original_file_path}`).catch(() => null))?.mtimeMs ?? 0)
  const file = `${dirname(loaded.manifest)}/compiled/${node.package_name ?? ''}/${relative}`
  const stat = await $.fs.stat(file).catch(() => null)
  if (stat && stat.kind === 'file') {
    if (source > stat.mtimeMs) return null
    if ((await scan.inputs()) > stat.mtimeMs) return null
    return String(await $.fs.read(file).catch(() => '')) || null
  }
  const code = node.compiled_code ?? node.compiled_sql
  if (typeof code !== 'string' || !code.trim()) return null
  return source > loaded.mtimeMs || (await scan.inputs()) > loaded.mtimeMs ? null : code
}

/** What one graph reads from the project more than once, each read once however many tables the graph holds: when its settings and macros last changed, and where packages are installed. */
type Scan = { inputs: () => Promise<number>; installed: () => Promise<string> }

function scanOf($: EngineInterface, root: string): Scan {
  let walked: Promise<number> | null = null
  let folder: Promise<string> | null = null
  return { inputs: () => (walked ??= inputsChanged($, root)), installed: () => (folder ??= installPath($, root)) }
}

function catalogOf($: EngineInterface, loaded: Loaded, root: string, own: string | null, scan: Scan): Catalog {
  return {
    find(parts, quoted) {
      // Where case can tell two tables apart, each side is read as the warehouse reads it: a name matching only in another case is another table, left external.
      const hits = (loaded.byRelation.get(key(parts)) ?? []).filter(hit => {
        if (!loaded.fold) return true
        const written = nameParts(hit.relation_name ?? '').slice(-parts.length)
        return parts.every((part, at) => nameKey(part, quoted?.[at] ?? false, loaded.fold) === nameKey(written[at]!.part, written[at]!.quoted, loaded.fold))
      })
      return hits.length === 1 ? hits[0]! : null
    },
    compiled: node => compiledOf($, loaded, root, own, node as RawNode, scan),
  }
}

/** `root` is the project the graph was built from. `note` says where the compiled SQL was read when that is not where the plugin compiled it. */
export type LocalGraph =
  | { graph: SqlGraphView; root: string; brackets: boolean; note?: string }
  | { message: string }
  /** The manifest is over 4 MiB: the graph is not built here, and the caller may ask altimate-code. */
  | { tooLarge: true; message: string }

/**
 * What dbt selects a node by. A node of the project's own is selected by its file inside its package (`path:models/sub/orders.sql,package:shop`),
 * which names exactly one node: a bare name, `package.name` and the file path alone each also match a same-named model or a same-placed file of
 * another package. dbt looks a `path:` up in the project's own folder, so a node of an installed package cannot be named that way: it is selected
 * by its package and its fully qualified name (`package:dep,fqn:dep.staging.orders`). Otherwise the name, `.v<version>` when versioned and
 * `<package>.` when it is not the project's own; the text as typed when the manifest does not know it.
 */
function selectorOf(node: RawNode | null, pkg: string | null, typed: string): string {
  if (!node?.name) return typed
  const file = node.original_file_path?.replace(/\\/g, '/')
  const owner = node.package_name || pkg
  const installed = !!pkg && !!node.package_name && node.package_name !== pkg
  const fqn = node.fqn?.length && node.fqn[0] === owner ? node.fqn.join('.') : null
  // Spaces, commas and brackets are selector syntax, and a dot inside a name is a separator: such a node is selected by name.
  if (installed && owner && fqn && node.fqn!.every(part => !/[\s,()]/.test(part) && !part.includes('.')) && !/[\s,()]/.test(owner)) return `package:${owner},fqn:${fqn}`
  if (!installed && file && owner && !/[\s,()]/.test(file + owner)) return `path:${file},package:${owner}`
  const versioned = node.version != null && node.version !== '' ? `${node.name}.v${node.version}` : String(node.name)
  return node.package_name && node.package_name !== pkg ? `${node.package_name}.${versioned}` : versioned
}

/** Past this many nodes the compile keeps the one `+` selector: a list this long makes a command line nobody wants to run or read. */
const MAX_SELECTED = 200

/**
 * What the compile selects: the model and every ancestor of it, in any package, each by its own exact selector and as its own `--select` word.
 * A `+` in front of `path:X,package:P` would give (+path:X) intersected with package:P, which drops the ancestors of other packages; the
 * manifest says which they are, so each is named. A model the manifest does not know, or a graph past MAX_SELECTED nodes, keeps the one `+` selector.
 */
function selectionOf(loaded: Loaded | null, node: RawNode | null, pkg: string | null, typed: string): string[] {
  const single = [`+${selectorOf(node, pkg, typed)}`]
  if (!loaded || !node?.name) return single
  const found = new Map<string, RawNode>()
  const queue: RawNode[] = [node]
  for (const one of queue) {
    for (const id of one.depends_on?.nodes ?? []) {
      // Sources and anything else the manifest does not list as a model, snapshot or seed (tests, macros) are not compiled.
      const parent = loaded.byId.get(id)
      // A model, snapshot or seed this manifest does not hold is an ancestor that cannot be named: the `+` finds it.
      if (!parent) {
        if (/^(?:model|snapshot|seed)\./.test(id)) return single
        continue
      }
      if (parent.resource_type === 'source' || found.has(id)) continue
      if (!parent.name) return single
      found.set(id, parent)
      queue.push(parent)
    }
  }
  if (found.size + 1 > MAX_SELECTED) return single
  // The model itself goes by its `+` form, in its own package: dbt resolves its own-package ancestors from the files as they
  // are now, so a ref an edit just added is found though the manifest on disk predates it. Every ancestor the manifest
  // names, in any package, is added exactly.
  return [...new Set([...single, ...[...found.values()].map(one => selectorOf(one, pkg, typed))])]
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
  // Whether a compile that was started did not finish; otherwise the caller asked for none.
  let refused = false
  let tooLargeRoot: string | null = null
  for (const root of folders) {
    const pkg = await projectName($, root)
    const scan = scanOf($, root)
    /** The model in one manifest, with its compiled SQL when that is current. */
    const look = async (manifest: string) => {
      const read = await load($, manifest)
      if (read === 'large') return 'large' as const
      const node = read ? modelNode(read, model, pkg, file) : null
      return { loaded: read, node, sql: read && node ? await compiledOf($, read, root, pkg, node, scan) : null }
    }
    const build = async (seen: Exclude<Awaited<ReturnType<typeof look>>, 'large'>, note?: string): Promise<LocalGraph> => {
      // The model is named as the manifest names it, not as it was typed (a path, another case).
      const graph = await buildGraph(seen.sql!, seen.node!.name ?? model, seen.node!.unique_id, catalogOf($, seen.loaded!, root, pkg, scan), seen.loaded!.brackets, seen.loaded!.fold, false)
      return graph ? { graph, root, brackets: seen.loaded!.brackets, ...(note ? { note } : {}) } : { message: `The SQL of ${model} could not be read as a WITH clause and a final select.` }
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
    let resolvedIn = own.loaded
    if (scratch) {
      const there = await look(`${scratch}/manifest.json`)
      if (there === 'large') {
        tooLargeRoot = root
        continue
      }
      if (there.sql) return build(there)
      if (there.node) sawModel = true
      if (!resolved) {
        resolved = there.node
        resolvedIn = there.loaded
      }
    }
    // Nothing to read, or it is older than the model's file: one compile of the model and its ancestors, then look again.
    if (options.compile === false) continue
    if (!(await runDbtSubcommand($, root, 'compile', model, selectionOf(resolvedIn, resolved, pkg, model)).catch(() => false))) {
      refused = true
      continue
    }
    compiled = true
    scratch = await compiledScratch($, root).catch(() => null)
    const after = scratch ? await look(`${scratch}/manifest.json`) : null
    if (after === 'large') {
      tooLargeRoot = root
      continue
    }
    if (after?.sql) return build(after)
    if (after?.node) sawModel = true
    // An engine that ignores --target-path (dbt Fusion, dbt Cloud) writes the project's own target folder whatever folder was asked for: the compile worked, and its manifest is there.
    if (!after?.loaded) {
      const projectManifest = await manifestOf($, root)
      const projects = await look(projectManifest)
      if (projects === 'large') {
        tooLargeRoot = root
        continue
      }
      if (projects.sql) {
        const folder = projectManifest.slice(0, projectManifest.lastIndexOf('/'))
        const shownFolder = folder.startsWith(`${normalize(root)}/`) ? folder.slice(normalize(root).length + 1) : folder
        return build(projects, `This dbt ignored the plugin's own folder and wrote the compile into the project's own target folder, ${shownFolder}/. The graph is read from there.`)
      }
      if (projects.node) sawModel = true
    }
  }
  if (tooLargeRoot) {
    return { tooLarge: true, message: `The manifest of ${tooLargeRoot} is over 4 MiB, more than /sql-graph can read: ${model} has no graph here.` }
  }
  if (compiled) return { message: `dbt compile ran, but ${model} has no compiled SQL: is it a model of this project?` }
  if (!sawModel) return { message: `${model} is not in the project's manifest: run dbt compile, then /sql-graph ${model}.` }
  const why = refused ? 'dbt compile did not finish (it failed, or another dbt command was running)' : 'dbt compile was not run here'
  return { message: `${model} has no current compiled SQL and ${why}: run dbt compile, then /sql-graph ${model}.` }
}

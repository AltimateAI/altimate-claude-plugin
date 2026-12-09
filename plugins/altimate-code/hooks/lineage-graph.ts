// The lineage pane's data, with no engine calls: the model graph read from a dbt manifest, the
// column lineage dbt_lineage returns (as structured metadata, or parsed from its text for older
// altimate-code builds), impact_analysis' severity thresholds, and the desktop SVG.

import { cellFit, cells, clusters } from './query-wide'
import { BRACKET_NAME, OPERAND_TAIL, bracketNames, jinjaEnd, jinjaSpans } from './sql-graph-view'
import type {
  ColumnEdge,
  ColumnLineage,
  ColumnReachView,
  GraphNode,
  LineageGraph,
  WarehouseEdge,
} from '../types'

/** A dbt manifest, as far as the pane reads it. */
type Manifest = {
  metadata?: { adapter_type?: string }
  nodes?: Record<string, any>
  sources?: Record<string, any>
  exposures?: Record<string, any>
  metrics?: Record<string, any>
  semantic_models?: Record<string, any>
  saved_queries?: Record<string, any>
  unit_tests?: Record<string, any>
  parent_map?: Record<string, string[]>
  child_map?: Record<string, string[]>
}

export function nodeOf(id: string, node: any): GraphNode {
  const type: string = node?.resource_type ?? id.split('.')[0] ?? 'unknown'
  const columns = Object.entries<any>(node?.columns ?? {}).map(([key, col]) => String(col?.name ?? key))
  return {
    id,
    name: node?.name ?? id.split('.').pop() ?? id,
    label: type === 'exposure' ? node?.label || node?.name || id : null,
    type,
    path: node?.original_file_path ?? null,
    // The schema.yml that describes it (dbt writes `<package>://<path>`): its tests and columns come from there.
    ...(typeof node?.patch_path === 'string' ? { yml: node.patch_path.replace(/^[^:/]+:\/\//, '') } : {}),
    materialized: node?.config?.materialized ?? null,
    relation: relationOf(node),
    columns,
    ...(TEST_TYPES.has(type) ? { testColumn: testColumnOf(node), testOn: typeof node?.attached_node === 'string' ? node.attached_node : null } : {}),
    // dbt writes a model's raw_code on every parse and its compiled_code only on a compile (or run, build, show).
    ...(type === 'model' && typeof node?.raw_code === 'string' && !node?.compiled_code && !node?.compiled_sql ? { uncompiled: true as const } : {}),
  }
}

/** The node types that are tests: counted downstream, never drawn. */
const TEST_TYPES = new Set(['test', 'unit_test'])

/** The column a data test checks: dbt writes it under test_metadata.kwargs (generic tests) or as column_name. */
function testColumnOf(node: any): string | null {
  const named = node?.column_name ?? node?.test_metadata?.kwargs?.column_name
  return typeof named === 'string' && named ? named : null
}

/** `"db"."schema"."orders"` → `db.schema.orders`, lower-cased: how the warehouse names the relation. */
function relationOf(node: any): string | null {
  // dbt writes relation_name: null for a node with no table (an ephemeral model): there is none.
  if (node && 'relation_name' in node && node.relation_name === null) return null
  if (typeof node?.relation_name === 'string' && node.relation_name) {
    return node.relation_name.replace(/[`"\[\]]/g, '').toLowerCase()
  }
  const parts = [node?.database, node?.schema, node?.alias ?? node?.identifier ?? node?.name].filter(
    (part): part is string => typeof part === 'string' && part !== '',
  )
  return parts.length === 3 ? parts.join('.').toLowerCase() : null
}

/** The manifest's graph: dbt's own parent_map / child_map, rebuilt from depends_on when absent. */
export function buildGraph(manifest: Manifest): LineageGraph {
  const nodes: Record<string, GraphNode> = {}
  const groups = [manifest.nodes, manifest.sources, manifest.exposures, manifest.metrics, manifest.semantic_models, manifest.saved_queries, manifest.unit_tests]
  for (const group of groups) for (const [id, node] of Object.entries<any>(group ?? {})) nodes[id] = nodeOf(id, node)

  let parents: Record<string, string[]>
  let children: Record<string, string[]>
  if (manifest.parent_map && manifest.child_map) {
    parents = manifest.parent_map
    children = manifest.child_map
  } else {
    parents = {}
    children = {}
    for (const group of groups) {
      for (const [id, node] of Object.entries<any>(group ?? {})) {
        parents[id] = node?.depends_on?.nodes ?? []
        for (const parent of parents[id]!) (children[parent] ??= []).push(id)
      }
    }
  }
  return { nodes, parents, children, ...(bracketNames(manifest.metadata?.adapter_type) && { brackets: true }) }
}

/** A YAML line without its comment: a `#` at the start or after a space, outside quotes. Limit: escaped quotes inside a quoted path are not handled; a YAML parser would. */
export function withoutComment(line: string): string {
  let quote = ''
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (quote) {
      if (ch === quote) quote = ''
    } else if (ch === "'" || ch === '"') quote = ch
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i)
  }
  return line
}

/** A dbt_project.yml's name and folders: the few keys the SQL-file graph needs, inline or block lists. */
export function projectLayout(yml: string): { name: string; models: string[]; snapshots: string[]; seeds: string[] } {
  // Comments and blank lines out first; a `#` inside quotes stays.
  const lines = yml
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => withoutComment(line).trimEnd())
    .filter(line => line.trim() !== '')
  const unquote = (item: string) => item.trim().replace(/^['"]|['"]$/g, '')
  const list = (keys: string[], fallback: string) => {
    for (const key of keys) {
      const at = lines.findIndex(line => line.startsWith(`${key}:`))
      if (at < 0) continue
      const rest = lines[at]!.slice(key.length + 1).trim()
      if (rest.startsWith('[')) return rest.replace(/^\[|\]$/g, '').split(',').map(unquote).filter(Boolean)
      const items: string[] = []
      for (const line of lines.slice(at + 1)) {
        // YAML allows the items at the key's own indent.
        const item = /^\s*-\s*(.+)$/.exec(line)
        if (!item) break
        items.push(unquote(item[1]!))
      }
      return items
    }
    return [fallback]
  }
  const name = /^name:\s*['"]?([\w-]+)/m.exec(lines.join('\n'))?.[1] ?? 'project'
  // source-paths is model-paths' name before dbt 1.0.
  return { name, models: list(['model-paths', 'source-paths'], 'models'), snapshots: list(['snapshot-paths'], 'snapshots'), seeds: list(['seed-paths', 'data-paths'], 'seeds') }
}

const REF = /ref\s*\(\s*(['"])([^'"]+)\1(?:\s*,\s*(['"])([^'"]+)\3)?([^)]*)\)/y
const SOURCE = /source\s*\(\s*(['"])([^'"]+)\1\s*,\s*(['"])([^'"]+)\3\s*\)/y
const VERSION = /\b(?:v|version)\s*=\s*['"]?(\d+)/
const JINJA = /\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/g
const SNAPSHOT_BLOCK = /\{%-?\s*snapshot\s+(\w+)\s*-?%\}([\s\S]*?)\{%-?\s*endsnapshot\s*-?%\}/g
const MATERIALIZED = /materialized\s*=\s*['"](\w+)['"]/
// Quoted text, kept the same length so positions still line up with the original.
const blankStrings = (code: string) => code.replace(/(['"])(?:\\.|(?!\1)[^\\\n])*\1/g, text => ' '.repeat(text.length))

/** The ref() and source() calls in code: only where the call itself is code, not text inside quotes. */
function callsIn(code: string, python: boolean): { refs: RegExpExecArray[]; sources: RegExpExecArray[] } {
  // Python: triple-quoted strings (they span lines) and comments go first, then one-line strings.
  // Limit: a pattern, not a tokenizer: an escaped delimiter inside a docstring or a ref inside an
  // f-string's braces is misread. Without a manifest this graph is an approximation; `dbt parse` settles it.
  const blank = (text: string) => text.replace(/[^\n]/g, ' ')
  const masked = blankStrings(
    python ? code.replace(/'''[\s\S]*?'''|"""[\s\S]*?"""|(['"])(?:\\.|(?!\1)[^\\\n])*\1|#[^\n]*/g, text => (text.startsWith('#') || text.length >= 6 && /^('''|""")/.test(text) ? blank(text) : text)) : code,
  )
  const refs: RegExpExecArray[] = []
  const sources: RegExpExecArray[] = []
  // A Python model calls dbt.ref(); Jinja calls ref() bare.
  for (const call of masked.matchAll(python ? /\bdbt\.(ref|source)\s*\(/g : /(?<![\w.])(ref|source)\s*\(/g)) {
    const at = call.index! + (python ? 4 : 0)
    const pattern = call[1] === 'ref' ? REF : SOURCE
    pattern.lastIndex = at
    const match = pattern.exec(code)
    if (match) (call[1] === 'ref' ? refs : sources).push(match)
  }
  return { refs, sources }
}

// What dbt never renders: Jinja comments and raw blocks.
const dropUnrendered = (text: string) => text.replace(/\{#[\s\S]*?#\}/g, '').replace(/\{%-?\s*raw\s*-?%\}[\s\S]*?\{%-?\s*endraw\s*-?%\}/g, '')

/**
 * The project's graph from its files when there is no manifest: each model's and snapshot's ref() and
 * source() calls, read the way dbt renders them: inside Jinja only (`{{ }}`, `{% %}`), SQL comments
 * included (dbt renders Jinja there too, e.g. `-- depends_on: {{ ref('x') }}`), Jinja comments not.
 * Python models are read for dbt.ref() / dbt.source(). A versioned ref resolves to the `<name>_v<N>`
 * file (the highest without a version). A ref to a package's model, which has no file here, becomes a
 * node without a path. Limit: no columns, exposures or refs built by macros; `dbt parse` gives them.
 */
export function graphFromSql(project: string, files: { path: string; text: string; kind: 'model' | 'snapshot' | 'seed' }[]): LineageGraph {
  const nodes: Record<string, any> = {}
  const sources: Record<string, any> = {}
  const idOf = new Map<string, string>()
  const units: { id: string; text: string; python: boolean }[] = []
  const add = (kind: string, name: string, path: string, text: string, python = false) => {
    const id = `${kind}.${project}.${name}`
    idOf.set(name.toLowerCase(), id)
    nodes[id] = { resource_type: kind, name, original_file_path: path, depends_on: { nodes: [] }, config: { materialized: MATERIALIZED.exec(dropUnrendered(text))?.[1] ?? null } }
    units.push({ id, text, python })
  }
  for (const file of files) {
    const base = file.path.split('/').pop()!.replace(/\.(sql|csv|py)$/, '')
    if (file.kind === 'seed') {
      nodes[`seed.${project}.${base}`] = { resource_type: 'seed', name: base, original_file_path: file.path, depends_on: { nodes: [] } }
      idOf.set(base.toLowerCase(), `seed.${project}.${base}`)
    } else if (file.kind === 'snapshot') {
      // A file may hold several snapshot blocks, each its own node with its own refs; a commented-out
      // block is none.
      for (const block of dropUnrendered(file.text).matchAll(SNAPSHOT_BLOCK)) add('snapshot', block[1]!, file.path, block[2]!)
    } else add('model', base, file.path, file.text, file.path.endsWith('.py'))
  }
  // name → its highest version's id, for a ref with no version.
  const latest = new Map<string, { version: number; id: string }>()
  for (const [key, id] of idOf) {
    const versioned = /^(.+)_v(\d+)$/.exec(key)
    if (versioned && (latest.get(versioned[1]!)?.version ?? -1) < Number(versioned[2])) latest.set(versioned[1]!, { version: Number(versioned[2]), id })
  }
  const resolve = (name: string, rest: string) => {
    const lowered = name.toLowerCase()
    const version = VERSION.exec(rest)?.[1]
    if (version) return idOf.get(`${lowered}_v${version}`) ?? idOf.get(lowered)
    return idOf.get(lowered) ?? latest.get(lowered)?.id
  }
  for (const unit of units) {
    const code = unit.python ? unit.text : (dropUnrendered(unit.text).match(JINJA) ?? []).join('\n')
    const { refs, sources: sourceCalls } = callsIn(code, unit.python)
    const parents = new Set<string>()
    for (const match of refs) {
      const [pkg, model] = match[4] ? [match[2]!, match[4]] : [null, match[2]!]
      const id = (!pkg || pkg === project ? resolve(model, match[5] ?? '') : undefined) ?? `model.${pkg ?? project}.${model}`
      nodes[id] ??= { resource_type: 'model', name: model, original_file_path: null, depends_on: { nodes: [] } }
      parents.add(id)
    }
    for (const match of sourceCalls) {
      const id = `source.${project}.${match[2]}.${match[4]}`
      sources[id] ??= { resource_type: 'source', name: match[4], source_name: match[2] }
      parents.add(id)
    }
    nodes[unit.id].depends_on.nodes = [...parents]
  }
  return buildGraph({ nodes, sources })
}

/** Nodes the pane can follow: they have SQL that dbt_lineage traces. */
export const FOLLOWABLE = new Set(['model', 'snapshot'])
/** What u and d can walk to: the models and snapshots, and the sources and seeds the data enters through. */
export const WALKABLE = new Set([...FOLLOWABLE, 'source', 'seed'])

/** The model a name, path or unique_id names, else the one the text before its last dot (a `.column`) names. */
export function findModelOrColumn(graph: LineageGraph, wanted: string): string | null {
  const at = wanted.lastIndexOf('.')
  return findModel(graph, wanted) ?? (at > 0 ? findModel(graph, wanted.slice(0, at)) : null)
}

/** The package a node's unique_id names (`model.<package>.<name>[.v<N>]`). */
export const packageOf = (id: string) => id.split('.')[1]

/**
 * The model or snapshot a file path (project-relative, forward slashes), a name or a unique_id names. With `pkg` (the
 * project's own name), a node of that package wins over another's at the same path or name: a manifest holding
 * several projects' nodes (a package repo reading integration_tests') can have two `models/orders.sql`. With `ownOnly`
 * (a file of the project), another package's node is never taken.
 */
export function findModel(graph: LineageGraph, wanted: string, pkg?: string | null, ownOnly = false, walking = false): string | null {
  if (FOLLOWABLE.has(graph.nodes[wanted]?.type ?? '') || (walking && WALKABLE.has(graph.nodes[wanted]?.type ?? ''))) return wanted
  const lowered = wanted.toLowerCase()
  let other: string | null = null
  for (const node of Object.values(graph.nodes)) {
    if (!FOLLOWABLE.has(node.type)) continue
    if (node.path !== wanted && node.name.toLowerCase() !== lowered) continue
    if (!pkg || packageOf(node.id) === pkg) return node.id
    other ??= node.id
  }
  // A file of the project is one of its own nodes or none: another package's node at its path is not it.
  return ownOnly && pkg ? null : other
}

export type Walk = {
  /** The model the walk began on: b goes back to it. */
  origin: string
  originName: string
  dir: 'up' | 'down'
  /** The model whose neighbours the same key cycles through. */
  anchor: string
  /** The pane's model after this step. */
  model: string
  /** The anchor's neighbours in the order drawn, kept because the pane's graph is cut around the model it shows. */
  siblings: GraphNode[]
}

/** The neighbours one step up or down, in the order the graph and the desktop lists draw them: the order the links were found. */
export function walkTargets(graph: LineageGraph, id: string, dir: 'up' | 'down'): GraphNode[] {
  const one = (other: string) => graph.nodes[other] ?? nodeOf(other, null)
  return (graph[dir === 'up' ? 'parents' : 'children'][id] ?? []).filter(other => !isTest(graph.nodes[other], other)).map(one).filter(node => WALKABLE.has(node.type))
}

/** Where pressing u (`up`) or d would take the pane from `model`: the first neighbour, or the next sibling when the same key was just used. */
export function nextWalk(graph: LineageGraph, model: string, dir: 'up' | 'down', last: Walk | null): { target: GraphNode; anchor: string; index: number; count: number; siblings: GraphNode[] } | null {
  if (last && last.dir === dir && last.model === model) {
    const siblings = last.siblings
    const at = siblings.findIndex(node => node.id === model)
    if (siblings.length > 1 && at >= 0) return { target: siblings[(at + 1) % siblings.length]!, anchor: last.anchor, index: (at + 1) % siblings.length, count: siblings.length, siblings }
  }
  const targets = walkTargets(graph, model, dir)
  return targets.length > 0 ? { target: targets[0]!, anchor: model, index: 0, count: targets.length, siblings: targets } : null
}

/** dbt's data tests and unit tests: counted downstream, never drawn. */
export const isTest = (node: GraphNode | undefined, id: string) => TEST_TYPES.has(node?.type ?? id.split('.')[0] ?? '')

/** Direct parents, each with its own parents: the two levels the pane draws upstream. */
export function upstreamOf(graph: LineageGraph, id: string): { node: GraphNode; parents: GraphNode[] }[] {
  const named = (ids: string[] | undefined) =>
    (ids ?? []).filter(one => !isTest(graph.nodes[one], one)).map(one => graph.nodes[one] ?? nodeOf(one, null))
  return named(graph.parents[id]).map(node => ({ node, parents: named(graph.parents[node.id]) }))
}

export type DownstreamRow = { node: GraphNode; depth: number; via: string }

/**
 * Everything downstream, breadth-first, so each node carries its shortest distance (impact_analysis
 * walks depth-first, so in a diamond it may report a longer path); tests are counted, not listed.
 */
export function downstreamOf(graph: LineageGraph, id: string): { rows: DownstreamRow[]; tests: number; testIds: string[] } {
  const rows: DownstreamRow[] = []
  const testIds: string[] = []
  const seen = new Set([id])
  let tests = 0
  let frontier = [id]
  for (let depth = 1; frontier.length > 0; depth++) {
    const next: string[] = []
    for (const parent of frontier) {
      for (const child of graph.children[parent] ?? []) {
        if (seen.has(child)) continue
        seen.add(child)
        const node = graph.nodes[child] ?? nodeOf(child, null)
        if (isTest(graph.nodes[child], child)) {
          tests++
          testIds.push(child)
          continue
        }
        rows.push({ node, depth, via: parent })
        next.push(child)
      }
    }
    frontier = next
  }
  return { rows, tests, testIds }
}

export type Severity = 'SAFE' | 'LOW' | 'MEDIUM' | 'HIGH'

/** impact_analysis' thresholds, over downstream models. */
export function severityOf(downstreamModels: number): Severity {
  return downstreamModels === 0 ? 'SAFE' : downstreamModels <= 3 ? 'LOW' : downstreamModels <= 10 ? 'MEDIUM' : 'HIGH'
}

/** "1 dashboard", "2 dashboards". */
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/**
 * What reads a column, as a count: `certain` read it for sure, `maybe` may read it (or could not be
 * traced), and `incomplete` says more may (the trace stopped, columns went unchecked). A lower bound of
 * nothing reads as "no model for certain", never "at least 0 models".
 */
export function countText(certain: number, maybe: number, incomplete: boolean, noun = 'model'): string {
  const known = certain === 0 ? `no ${noun}${maybe || incomplete ? ' for certain' : ''}` : `${incomplete ? 'at least ' : ''}${plural(certain, noun)}`
  return maybe ? `${known} (${certain ? `${maybe} more` : maybe} may)` : known
}

/** A column name as dbt and warehouses compare it: one layer of quotes off, case folded. */
const bareName = (name: string | null | undefined) => (name ?? '').trim().replace(/^(["`\[])(.*)["`\]]$/, '$2').toLowerCase()

/**
 * The tests that check one column of the model itself: a test of another model that shares the column's name
 * is not counted. A test dbt does not attach to a model (attached_node, dbt 1.5+) counts when the model is its
 * only parent. Null when the graph does not say which column its tests check (one altimate-code built from a
 * large manifest): then only the model's count can be given.
 */
export function testsOnColumn(graph: LineageGraph, id: string, column: string): number | null {
  const tests = downstreamOf(graph, id).testIds.map(test => [test, graph.nodes[test]] as const)
  if (tests.some(([, node]) => node?.testColumn === undefined)) return null
  return tests.filter(([test, node]) => {
    // dbt and warehouses fold unquoted names: REVENUE typed is the yml's revenue, and "amount" is amount.
    if (bareName(node?.testColumn) !== bareName(column)) return false
    if (node?.testOn) return node.testOn === id
    const parents = graph.parents[test] ?? []
    return parents.length > 0 && parents.every(parent => parent === id)
  }).length
}

/** The pane's test count: the tests on the column in focus when the graph says which column each checks, else the model's. */
export function testCountText(graph: LineageGraph, model: string, column: string | null, modelTests: number): string {
  const onColumn = column ? testsOnColumn(graph, model, column) : null
  return onColumn === null ? plural(modelTests, 'test') : `${plural(onColumn, 'test')} on ${column}`
}

export type ImpactCounts = { direct: number; transitive: number; tests: number; exposures: string[]; severity: Severity }

export function impactOf(graph: LineageGraph, id: string): ImpactCounts {
  const { rows, tests } = downstreamOf(graph, id)
  const models = rows.filter(row => FOLLOWABLE.has(row.node.type))
  return {
    direct: models.filter(row => row.depth === 1).length,
    transitive: models.filter(row => row.depth > 1).length,
    tests,
    exposures: rows.filter(row => row.node.type === 'exposure').map(row => row.node.label ?? row.node.name),
    severity: severityOf(models.length),
  }
}

// altimate-core quotes identifiers: '"int_orders"."revenue"' → int_orders.revenue
export function sourceName(source: unknown): string {
  const text = typeof source === 'string' ? source : String((source as any)?.source ?? '')
  return text.replace(/[`"\[\]]/g, '')
}

/**
 * The dbt integration's model lineage (dbt_lineage when altimate-code runs it through the project's
 * dbt adapter): the focus model's column edges become the pane's columns, its parents the upstream.
 */
export function columnsFromModelLineage(lineage: any): ColumnLineage | null {
  const focus = lineage?.focus
  if (!focus || typeof focus.uniqueId !== 'string' || !Array.isArray(lineage.columnLineage) || !Array.isArray(lineage.nodes)) return null
  const names = new Map<string, string>(lineage.nodes.map((node: any) => [String(node?.uniqueId), String(node?.name ?? node?.uniqueId)]))
  const ref = (pair: unknown) => (Array.isArray(pair) && pair.length === 2 ? { node: String(pair[0]), column: String(pair[1]) } : null)
  const edges: ColumnEdge[] = []
  const columns = new Map<string, string[]>()
  for (const edge of lineage.columnLineage) {
    const source = ref(edge?.source)
    const target = ref(edge?.target)
    if (!source || !target || target.node !== focus.uniqueId) continue
    const from = `${names.get(source.node) ?? source.node}.${source.column}`
    const code = Array.isArray(edge?.viewsCode) ? edge.viewsCode : []
    edges.push({
      source: from,
      target: target.column,
      lineageType: edge?.type === 'indirect' ? 'indirect' : 'direct',
      lens: String(edge?.viewsType ?? 'Not sure'),
      // The last step is the expression that produces the column, as altimate-code's text shows it.
      expression: code.length > 0 ? String(code[code.length - 1]) : null,
    })
    if (edge?.type !== 'indirect') columns.set(target.column, [...(columns.get(target.column) ?? []), from])
  }
  const focusNode = lineage.nodes.find((node: any) => node?.uniqueId === focus.uniqueId)
  // Columns the integration knows but no edge reaches still belong in the list.
  for (const column of Array.isArray(focusNode?.columns) ? focusNode.columns : []) {
    if (typeof column?.name === 'string' && !columns.has(column.name)) columns.set(column.name, [])
  }
  return {
    model: String(focus.name ?? focus.uniqueId),
    id: focus.uniqueId,
    confidence: lineage.confidence === 'high' ? 'high' : 'low',
    note: Array.isArray(lineage.errors) && lineage.errors[0] ? String(lineage.errors[0]) : null,
    upstream: Array.isArray(focusNode?.parents) ? focusNode.parents.map(String) : [],
    columns: [...columns].map(([name, sources]) => ({ name, sources })),
    edges,
  }
}

/** dbt_lineage's structured metadata (altimate-code builds that send it) → the pane's columns. */
export function columnsFromMetadata(metadata: any): ColumnLineage | null {
  // The dbt integration's model lineage, sent as the result itself or inside the tool's metadata.
  const modelLineage = columnsFromModelLineage(metadata) ?? columnsFromModelLineage(metadata?.structuredContent)
  if (modelLineage) return modelLineage
  if (!metadata || typeof metadata !== 'object' || !metadata.columns || typeof metadata.columns !== 'object') return null
  const edges: ColumnEdge[] = (Array.isArray(metadata.edges) ? metadata.edges : []).map((edge: any) => ({
    source: sourceName(edge?.source),
    target: String(edge?.target ?? ''),
    lineageType: edge?.lineage_type === 'indirect' ? 'indirect' : 'direct',
    lens: String(edge?.lens_type ?? 'Not sure'),
    expression: firstTransform(edge?.lens_code),
  }))
  return {
    model: String(metadata.model_name ?? ''),
    ...(typeof metadata.model_unique_id === 'string' && { id: metadata.model_unique_id }),
    confidence: metadata.confidence === 'high' ? 'high' : 'low',
    note: Array.isArray(metadata.confidence_factors) && metadata.confidence_factors[0] ? String(metadata.confidence_factors[0]) : null,
    upstream: Array.isArray(metadata.upstream) ? metadata.upstream.map(String) : [],
    columns: Object.entries<any>(metadata.columns).map(([name, sources]) => ({
      name,
      sources: (Array.isArray(sources) ? sources : [sources]).map(sourceName),
    })),
    edges,
  }
}

function firstTransform(code: unknown): string | null {
  if (!Array.isArray(code)) return null
  const step = code.find((one: any) => one?.step_type === 'transform' && typeof one?.expression === 'string')
  return step ? String(step.expression) : null
}

function safeJson(text: string): any {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/**
 * dbt_lineage's text (formatDbtLineage): the "Column Mappings" and "Lineage Edges" sections, one
 * JSON value per line. For altimate-code builds whose dbt_lineage sends no structured metadata.
 */
export function parseDbtLineage(text: string): ColumnLineage {
  const mappings: Record<string, unknown> = {}
  const edges: any[] = []
  let section: 'map' | 'edges' | null = null
  for (const line of text.split('\n')) {
    if (line === 'Column Mappings:') {
      section = 'map'
      continue
    }
    if (line === 'Lineage Edges:') {
      section = 'edges'
      continue
    }
    if (!line.startsWith('  ')) {
      section = null
      continue
    }
    if (section === 'map') {
      const at = line.indexOf(' ← ')
      if (at > 0) mappings[line.slice(2, at)] = safeJson(line.slice(at + 3))
    } else if (section === 'edges') {
      const edge = safeJson(line.trim())
      if (edge) edges.push(edge)
    }
  }
  const model = /^Model: (.+)$/m.exec(text)?.[1] ?? ''
  const note = /^\s+Note: (.+)$/m.exec(text)?.[1] ?? null
  return columnsFromMetadata({
    model_name: model,
    confidence: /^Confidence: low/m.test(text) || note ? 'low' : 'high',
    confidence_factors: note ? [note] : [],
    columns: mappings,
    edges,
  })!
}

/** impact_analysis' column_reach metadata → the pane's column box; null for builds without it. */
export function reachFromMetadata(metadata: any, model: string, column: string): ColumnReachView | null {
  const reach = metadata?.column_reach
  if (!reach || !Array.isArray(reach.models)) return null
  return {
    model,
    column,
    models: reach.models.map((one: any) => ({
      name: String(one?.name ?? ''),
      ...(typeof one?.unique_id === 'string' && { id: one.unique_id }),
      columns: Array.isArray(one?.columns) ? one.columns.map(String) : [],
    })),
    exposures: labels(reach.exposures),
    uncertainExposures: labels(reach.uncertain_exposures),
    uncertain: unsure(reach.uncertain),
    untraced: unsure(reach.untraced),
    truncated: reach.truncated === true,
    ...(metadata.exposures_error && { exposuresError: String(metadata.exposures_error) }),
  }
}

const labels = (list: unknown) => (Array.isArray(list) ? list : []).map((one: any) => String(one?.label ?? one?.name ?? ''))
const unsure = (list: unknown) =>
  (Array.isArray(list) ? list : []).map((one: any) => ({
    name: String(one?.name ?? ''),
    ...(typeof one?.unique_id === 'string' && { id: one.unique_id }),
    reason: String(one?.reason ?? ''),
  }))

const IDENT = /[A-Za-z_][A-Za-z0-9_]*/g

function counts(texts: string[]): Map<string, number> {
  const found = new Map<string, number>()
  for (const text of texts) for (const word of text.match(IDENT) ?? []) found.set(word.toLowerCase(), (found.get(word.toLowerCase()) ?? 0) + 1)
  return found
}

/**
 * The model's columns an edit changes: those named on a line the edit adds or removes (lines only
 * in unchanged context do not count), the ones whose number of mentions changed most first.
 */
export function touchedColumns(before: string[], after: string[], columns: string[], brackets = false): string[] {
  const lines = (texts: string[]) => texts.flatMap(text => text.split('\n').map(line => line.trim()))
  const was = lines(before)
  const now = lines(after)
  // A line repeated in one text and not in the other counts once per extra copy.
  const surplus = (from: string[], other: string[]) => {
    const left = new Map<string, number>()
    for (const line of other) left.set(line, (left.get(line) ?? 0) + 1)
    return from.filter(line => {
      const n = left.get(line) ?? 0
      if (n > 0) left.set(line, n - 1)
      return n === 0
    })
  }
  const changed = [...surplus(now, was), ...surplus(was, now)]
  const named = counts(changed)
  // The output columns whose select item the edit rewrote, added or removed come first.
  const outBefore = selectItems(before.join('\n'), brackets)
  const outAfter = selectItems(after.join('\n'), brackets)
  const rewritten = new Set([...new Set([...outBefore.keys(), ...outAfter.keys()])].filter(name => outBefore.get(name) !== outAfter.get(name)))
  const wasCount = counts(before)
  const nowCount = counts(after)
  const shift = (column: string) => Math.abs((nowCount.get(column.toLowerCase()) ?? 0) - (wasCount.get(column.toLowerCase()) ?? 0))
  const rank = (column: string) => (rewritten.has(column.toLowerCase()) ? 1000 : 0) + shift(column)
  return columns.filter(column => named.has(column.toLowerCase()) || rewritten.has(column.toLowerCase())).sort((a, b) => rank(b) - rank(a))
}

// After `time zone`, `year to`, `collate` or `escape` the last word is an operand, not an alias.
const ENDS_IN_OPERAND = new RegExp(String.raw`\b(?<!\.\s*)(?:${OPERAND_TAIL})\s+["\`]?\w+["\`]?$`, 'i')

/**
 * Output name → expressions for every select item in a piece of SQL, across every SELECT scope
 * (CTEs and subqueries included). The scan keeps string literals and Jinja blocks whole (their
 * commas, parentheses and keywords do not count) and drops comments. A scope's list runs from its
 * SELECT to the FROM at the same depth, or to the closing parenthesis or the end. A fragment with no
 * SELECT (an Edit's old/new strings) is read as one list. Names come from `AS name`, a trailing
 * implicit alias, or the column itself (`t.col`); casts and table aliases are not outputs.
 */
export function selectItems(sql: string, brackets = false): Map<string, string> {
  type Token = { text: string; depth: number; word: string | null }
  const bracket = new RegExp(BRACKET_NAME, 'y')
  const tokens: Token[] = []
  let depth = 0
  // A Jinja block inside a quoted text belongs to the Jinja: its own quotes do not end the text.
  const blocks = new Map(jinjaSpans(sql, true))
  const quoted = (from: number): string | null => {
    const quote = sql[from]!
    if (quote !== "'" && quote !== '"' && quote !== '`') return null
    for (let j = from + 1; j < sql.length; ) {
      const block = blocks.get(j)
      if (block !== undefined) j = block
      else if (sql[j] !== quote) j++
      else if (quote !== '`' && sql[j + 1] === quote) j += 2
      else return sql.slice(from, j + 1)
    }
    return null
  }
  for (let i = 0; i < sql.length; ) {
    const rest = sql.slice(i)
    const skip = /^(--[^\n]*|\/\*[\s\S]*?\*\/|\{#[\s\S]*?#\})/.exec(rest)
    if (skip) {
      tokens.push({ text: ' ', depth, word: null })
      i += skip[0].length
      continue
    }
    bracket.lastIndex = i
    const jinja = rest.startsWith('{{') || rest.startsWith('{%') ? sql.slice(i, jinjaEnd(sql, i)) : null
    const text = jinja ?? quoted(i)
    const whole = text !== null ? [text] : brackets ? bracket.exec(sql) : null
    if (whole) {
      tokens.push({ text: whole[0]!, depth, word: null })
      i += whole[0]!.length
      continue
    }
    const word = /^[A-Za-z_]\w*/.exec(rest)
    if (word) {
      tokens.push({ text: word[0], depth, word: word[0].toLowerCase() })
      i += word[0].length
      continue
    }
    const ch = sql[i]!
    // A parenthesis belongs to the group it opens or closes; so does a bracket that is not a quoted name (an array or a subscript).
    const opens = ch === '(' || (!brackets && ch === '[')
    const closes = ch === ')' || (!brackets && ch === ']')
    if (opens) depth++
    tokens.push({ text: ch, depth, word: null })
    if (closes) depth = Math.max(0, depth - 1)
    i++
  }

  const lists: Token[][][] = []
  const collect = (from: number, d: number) => {
    const items: Token[][] = [[]]
    for (let k = from; k < tokens.length; k++) {
      const t = tokens[k]!
      if (t.depth < d || (t.depth === d && t.text === ')')) break
      if (t.depth === d && t.word === 'from') break
      if (t.depth === d && t.text === ',') items.push([])
      else items[items.length - 1]!.push(t)
    }
    lists.push(items)
  }
  const selects = tokens.map((t, k) => (t.word === 'select' ? k : -1)).filter(k => k >= 0)
  // A fragment whose SELECTs are all nested (an Edit of one item holding a subquery) is a list itself.
  if (!selects.some(k => tokens[k]!.depth === 0)) collect(0, 0)
  for (const k of selects) collect(k + 1, tokens[k]!.depth)

  const out = new Map<string, string>()
  for (const items of lists) {
    for (const item of items) {
      // Whitespace collapses between tokens only: a literal keeps its own spacing.
      let text = ''
      for (const t of item) text += /^\s$/.test(t.text) ? (text.endsWith(' ') ? '' : ' ') : t.text
      text = text.trim().replace(/^(?:distinct|all)\s+/i, '')
      if (!text) continue
      // Jinja control tags ({% if %} … {% endif %}) wrap an item; the alias is inside them.
      const bare = item
        .filter(t => !/^\{%/.test(t.text))
        .map(t => (/^\s$/.test(t.text) ? ' ' : t.text))
        .join('')
        .replace(/\s+/g, ' ')
        .trim()
      const name =
        /\bas\s+["`]?([A-Za-z_]\w*)["`]?$/i.exec(bare)?.[1] ??
        (ENDS_IN_OPERAND.test(bare) ? undefined : /[\s)]["`]?([A-Za-z_]\w*)["`]?$/.exec(bare)?.[1]) ??
        /^(?:[A-Za-z_]\w*\.)*["`]?([A-Za-z_]\w*)["`]?$/.exec(bare)?.[1]
      if (!name) continue
      const key = name.toLowerCase()
      // The same name in several scopes (a CTE and the outer select): any of them changing counts.
      out.set(key, out.has(key) ? `${out.get(key)}\u0000${text}` : text)
    }
  }
  return out
}

/** table_lineage records (SaaS MCP) → edges, keeping only well-formed ones. */
export function warehouseEdges(result: any): WarehouseEdge[] {
  const data = result?.data ?? result
  const records = Array.isArray(data?.records) ? data.records : []
  return records
    .filter((one: any) => typeof one?.target_table === 'string' || typeof one?.source_table === 'string')
    .map((one: any) => ({
      source: typeof one.source_table === 'string' ? one.source_table : null,
      target: typeof one.target_table === 'string' ? one.target_table : null,
      hop: Number(one.hop) || 1,
    }))
}

const escape = (text: string) => text.replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]!)

/** The columns of the desktop drawing, left to right: upstream (two levels), the model, downstream (two levels), one column per level that has nodes. */
export function svgColumns(graph: LineageGraph, id: string, maxPerColumn = 8): GraphNode[][] {
  const focus = graph.nodes[id]
  if (!focus) return []
  const up = upstreamOf(graph, id)
  const { rows } = downstreamOf(graph, id)
  const unique = (nodes: GraphNode[]) => [...new Map(nodes.map(node => [node.id, node])).values()].slice(0, maxPerColumn)
  const columns: GraphNode[][] = [
    unique(up.flatMap(one => one.parents)),
    unique(up.map(one => one.node)),
    [focus],
    unique(rows.filter(row => row.depth === 1).map(row => row.node)),
    unique(rows.filter(row => row.depth === 2).map(row => row.node)),
  ]
  // A level with nothing on it takes no room: the drawing is as wide as the lineage is deep.
  return columns.filter(col => col.length > 0)
}

/** The desktop drawing as SVG: the columns of `svgColumns`, with the lines between the nodes. */
export function toSvg(graph: LineageGraph, id: string, maxPerColumn = 8): string {
  const focus = graph.nodes[id]
  if (!focus) return '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'
  const columns = svgColumns(graph, id, maxPerColumn)
  const colWidth = 170
  const rowHeight = 34
  const height = Math.max(...columns.map(col => col.length), 1) * rowHeight + 20
  const width = colWidth * columns.length + 20
  const place = new Map<string, { x: number; y: number }>()
  columns.forEach((col, ci) => {
    const offset = (height - col.length * rowHeight) / 2
    col.forEach((node, ri) => place.set(node.id, { x: 10 + ci * colWidth, y: offset + ri * rowHeight }))
  })
  const links: string[] = []
  for (const [child, at] of place) {
    for (const parent of graph.parents[child] ?? []) {
      const from = place.get(parent)
      if (!from) continue
      links.push(
        `<path d="M${from.x + 140},${from.y + 13} C${from.x + 155},${from.y + 13} ${at.x - 15},${at.y + 13} ${at.x},${at.y + 13}" fill="none" stroke="#8b8d93" stroke-width="1.2"/>`,
      )
    }
  }
  const boxes = [...place].map(([nodeId, at]) => {
    const node = graph.nodes[nodeId]!
    const isFocus = nodeId === id
    const isExposure = node.type === 'exposure'
    const fill = isFocus ? '#f5c86b' : isExposure ? '#e3defa' : '#f1f0ec'
    const text = (isExposure ? '◆ ' : '') + (node.label ?? node.name)
    const short = text.length > 20 ? text.slice(0, 19) + '…' : text
    return (
      `<g><title>${escape(`${text} · ${node.type}${node.materialized ? ` · ${node.materialized}` : ''}`)}</title>` +
      `<rect x="${at.x}" y="${at.y}" width="140" height="26" rx="5" fill="${fill}" stroke="#55585f" stroke-width="${isFocus ? 1.6 : 0.6}"/>` +
      `<text x="${at.x + 8}" y="${at.y + 17}" font-family="ui-monospace,Menlo,monospace" font-size="11" fill="#17181c">${escape(short)}</text></g>`
    )
  })
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${links.join('')}${boxes.join('')}</svg>`
}

/** What the SVG shows, for a reader that cannot see it. */
export function describeGraph(graph: LineageGraph, id: string): string {
  const name = graph.nodes[id]?.name ?? id
  const up = upstreamOf(graph, id).map(one => one.node.name)
  const { rows } = downstreamOf(graph, id)
  const direct = rows.filter(row => row.depth === 1).map(row => row.node.label ?? row.node.name)
  return `${name} is built from ${up.join(', ') || 'nothing upstream'}; ${direct.length} node${direct.length === 1 ? '' : 's'} read it directly${direct.length ? `: ${direct.slice(0, 8).join(', ')}` : ''}.`
}

// Ancestors the pane keeps, nearest first: a source-to-mart chain of a few hundred models fits.
const MAX_UPSTREAM = 500

/**
 * The part of the graph the pane draws for one model: everything upstream (up to MAX_UPSTREAM, then
 * `upTruncated`), everything downstream, and the links between them. Kept in state in place of the
 * whole manifest graph.
 */
export function subgraph(graph: LineageGraph, id: string): LineageGraph {
  const keep = new Set([id])
  let upTruncated = false
  const queue = [id]
  while (queue.length && !upTruncated) {
    for (const parent of graph.parents[queue.shift()!] ?? []) {
      if (keep.has(parent) || isTest(graph.nodes[parent], parent)) continue
      if (keep.size > MAX_UPSTREAM) {
        upTruncated = true
        break
      }
      keep.add(parent)
      queue.push(parent)
    }
  }
  for (const row of downstreamOf(graph, id).rows) keep.add(row.node.id)
  const nodes: Record<string, GraphNode> = {}
  const parents: Record<string, string[]> = {}
  const children: Record<string, string[]> = {}
  for (const one of keep) {
    nodes[one] = graph.nodes[one] ?? nodeOf(one, null)
    parents[one] = (graph.parents[one] ?? []).filter(other => keep.has(other))
    children[one] = (graph.children[one] ?? []).filter(other => {
      if (keep.has(other)) return true
      // Tests stay as ids so downstream counts them; they are never drawn.
      if (!isTest(graph.nodes[other], other)) return false
      nodes[other] ??= graph.nodes[other] ?? { ...nodeOf(other, null), type: 'test' }
      // A test's own parents, all of them: which model it checks is read from them when dbt does not say.
      parents[other] ??= graph.parents[other] ?? []
      return true
    })
  }
  return { nodes, parents, children, ...(upTruncated && { upTruncated: true }) }
}

/** One run of text in a drawn row; `node` makes it a control that follows that node. */
export type Segment = { text: string; node?: string; color?: string; dim?: boolean; bold?: boolean }

const label = (node: GraphNode) => (node.type === 'exposure' ? `◆ ${node.label ?? node.name}` : node.name)
const fullLabel = label
/** `text` cut to at most `cap` UTF-16 units with …, on a whole character: an emoji or a letter with its marks is never split. */
const cut = (text: string, cap: number) => {
  if (text.length <= cap) return text
  let out = ''
  for (const one of clusters(text)) {
    if (out.length + one.length > cap - 1) break
    out += one
  }
  return `${out}…`
}
const pad = (text: string, width: number) => ' '.repeat(Math.max(0, width - text.length))

/**
 * Upstream as the pane draws it: each parent's own parents bracket into it, and the parents bracket
 * into the model.
 *
 *   stg_orders   ─┐
 *   stg_payments ─┼─▶ int_orders    ─┐
 *   stg_refunds  ─┘                  ├─▶ ■ fct_orders
 *                     stg_customers ─┘
 */
export function upstreamArt(graph: LineageGraph, id: string, expanded = false, width = 0): Segment[][] {
  const focus = graph.nodes[id]
  if (!focus) return []
  const all = upstreamOf(graph, id)
  const shown = expanded ? all : all.slice(0, 4)
  if (shown.length === 0) return [[{ text: 'no upstream nodes', dim: true }]]
  const grandOf = (one: (typeof all)[number]) => (expanded ? one.parents : one.parents.slice(0, 3))
  // Names that would make a row wider than the pane are cut with an ellipsis, never wrapped mid-word.
  const widths = (cap: number) => ({
    w1: Math.max(0, ...shown.flatMap(one => grandOf(one).map(node => Math.min(cap, fullLabel(node).length)))),
    w2: Math.max(...shown.map(one => Math.min(cap, fullLabel(one.node).length))),
  })
  let cap = Math.max(...shown.flatMap(one => [fullLabel(one.node).length, ...grandOf(one).map(node => fullLabel(node).length)]))
  while (width > 0 && cap > 12 && widths(cap).w1 + widths(cap).w2 + 14 + focus.name.length > width) cap--
  const { w1, w2 } = widths(cap)
  const label = (node: GraphNode) => cut(fullLabel(node), cap)
  const rows: Segment[][] = []
  const parentRows: number[] = []
  for (const one of shown) {
    const grands = grandOf(one)
    const hidden = one.parents.length - grands.length
    const count = Math.max(1, grands.length + (hidden > 0 ? 1 : 0))
    const middle = Math.floor((count - 1) / 2)
    for (let r = 0; r < count; r++) {
      const row: Segment[] = []
      const isGrand = r < grands.length
      const lastIndex = count - 1
      if (grands.length > 0 || hidden > 0) {
        if (isGrand) row.push({ text: label(grands[r]!), node: grands[r]!.id }, { text: pad(label(grands[r]!), w1) })
        else if (r === grands.length && hidden > 0) row.push({ text: `+${hidden} more`.padEnd(w1), dim: true })
        else row.push({ text: ' '.repeat(w1) })
        const mark =
          count === 1 ? '─' : r === middle ? (r === 0 ? '┬' : r === lastIndex ? '┴' : '┼') : r === 0 ? '┐' : r === lastIndex ? '┘' : '┤'
        row.push({ text: ` ─${mark}${r === middle ? '─▶ ' : '   '}`, dim: true })
      } else if (w1 > 0) {
        row.push({ text: ' '.repeat(w1 + 6) })
      }
      if (r === middle) {
        row.push({ text: label(one.node), node: one.node.id }, { text: pad(label(one.node), w2) })
        parentRows.push(rows.length)
      } else {
        row.push({ text: ' '.repeat(w2) })
      }
      rows.push(row)
    }
  }
  const first = parentRows[0]!
  const last = parentRows[parentRows.length - 1]!
  const middle = parentRows[Math.floor((parentRows.length - 1) / 2)]!
  rows.forEach((row, g) => {
    if (g < first || g > last) return
    const isParent = parentRows.includes(g)
    let mark: string
    if (parentRows.length === 1) mark = '─'
    else if (g === middle) mark = g === first ? '┬' : g === last ? '┴' : '┼'
    else if (isParent) mark = g === first ? '┐' : g === last ? '┘' : '┤'
    else mark = '│'
    row.push({ text: `${isParent ? ' ─' : '  '}${mark}${g === middle ? '─▶ ' : ''}`, dim: true })
    if (g === middle) row.push({ text: '■ ', color: 'warning' }, { text: focus.name, color: 'warning', bold: true })
  })
  if (all.length > shown.length) rows.push([{ text: `+${all.length - shown.length} more upstream · press [ to show all`, dim: true }])
  return rows
}

/**
 * Downstream as the pane draws it: one row per direct child, with what reads that child. A `width` (the room the rows
 * have) cuts the names that would make a row wider, as upstream does; 0 cuts nothing.
 *
 *   ■ fct_orders ─▶ fct_revenue_daily ─▶ ◆ Exec Revenue
 *                ─▶ mart_cohort_ltv   ─▶ ◆ Cohort LTV
 *                ─▶ 9 more models
 */
export function downstreamArt(graph: LineageGraph, id: string, expanded = false, width = 0): Segment[][] {
  const focus = graph.nodes[id]
  if (!focus) return []
  const kids = (one: string) =>
    (graph.children[one] ?? []).map(child => graph.nodes[child]).filter((node): node is GraphNode => !!node && !isTest(node, node.id))
  const direct = kids(id)
  // Every width below is in terminal cells (a CJK name takes two per character), and `width` budgets the whole row,
  // the focus name included: it is cut when it alone would leave the rest no room.
  const fit = (text: string, room: number) => (room >= 1 ? cellFit(text, room) : '')
  const spaces = (count: number) => ' '.repeat(Math.max(0, count))
  if (direct.length === 0) {
    const name = width > 0 ? fit(focus.name, width - 2) : focus.name
    const note = width > 0 ? fit(' nothing reads this model', width - 2 - cells(name)) : ' nothing reads this model'
    return [[{ text: width === 1 ? '■' : '■ ', color: 'warning' }, { text: name, color: 'warning', bold: true }, ...(note ? [{ text: note, dim: true }] : [])]]
  }
  // Drawn in the order the links were found, the order d walks them.
  const shown = expanded ? direct : direct.slice(0, direct.length > 4 ? 3 : 4)
  // Below the room the focus mark, one cell of its name and the arrow need, the layout degrades: the focus name goes first,
  // then the arrow, and the child is cut to what is left, so no row is ever wider than `width`.
  if (width > 0 && width < 8) {
    const lead = width >= 6 ? '■ ─▶ ' : width >= 3 ? '■ ' : ''
    const rows: Segment[][] = shown.map((child, i) => {
      const name = { text: cellFit(label(child), width - cells(lead)), node: child.id, color: child.type === 'exposure' ? 'suggestion' : undefined }
      return i === 0 && lead ? [{ text: lead, color: 'warning' }, name] : [{ text: spaces(cells(lead)) }, name]
    })
    if (direct.length > shown.length) rows.push([{ text: spaces(cells(lead)) }, { text: fit(`${direct.length - shown.length} more`, width - cells(lead)), dim: true }])
    return rows
  }
  // Names that would make a row wider than the pane are cut with an ellipsis, as upstream's are. One cell budget covers
  // the whole row: the prefix and arrow, the child's column, the second arrow and every tail with its separators.
  const widest = (cap: number) => Math.max(...shown.map(node => Math.min(cap, cells(label(node)))))
  // Room kept for the first child when the focus name has to be cut: a short name is shown whole, a long one yields.
  const focusName = width > 0 ? fit(focus.name, width - 6 - Math.min(widest(Infinity), 8)) || '…' : focus.name
  const focusCells = cells(focusName)
  const fixed = focusCells + 6
  // What reads a child: dashboards first, then its models, then other nodes. Names are cut to `cap`; counts are not.
  const tailOf = (child: GraphNode, cap: number): Segment[][] => {
    const next = kids(child.id)
    const exposures = next.filter(node => node.type === 'exposure')
    const models = next.filter(node => FOLLOWABLE.has(node.type))
    const parts: Segment[][] = exposures.slice(0, 2).map(node => [{ text: cellFit(label(node), cap), node: node.id, color: 'suggestion' }])
    if (exposures.length > 2) parts.push([{ text: `+${exposures.length - 2} dashboards`, color: 'suggestion' }])
    if (models.length === 1) parts.push([{ text: cellFit(models[0]!.name, cap), node: models[0]!.id }])
    else if (models.length > 1) parts.push([{ text: `${models.length} more models`, dim: true }])
    // Semantic models, metrics and saved queries read the child too.
    const others = next.length - exposures.length - models.length
    if (others > 0) parts.push([{ text: `${others} other node${others === 1 ? '' : 's'}`, dim: true }])
    return parts
  }
  const tailWidth = (parts: Segment[][]) => parts.reduce((sum, part) => sum + part.reduce((n, one) => n + cells(one.text), 0), 0) + 2 * Math.max(0, parts.length - 1)
  // The tail that fits `room` cells: names cut as short as needed, then trailing parts dropped; null when none fits.
  const fitTail = (child: GraphNode, room: number): Segment[][] | null => {
    const natural = tailOf(child, Infinity)
    if (room === Infinity || tailWidth(natural) <= room) return natural
    for (let cap = Math.max(...natural.flat().map(one => cells(one.text))); cap >= 1; cap--) {
      const parts = tailOf(child, cap)
      if (tailWidth(parts) <= room) return parts
    }
    const shortest = tailOf(child, 1)
    for (let keep = shortest.length - 1; keep >= 1; keep--) if (tailWidth(shortest.slice(0, keep)) <= room) return shortest.slice(0, keep)
    return null
  }
  const hasTails = shown.some(child => kids(child.id).length > 0)
  const wantedTail = Math.max(0, ...shown.map(child => tailWidth(tailOf(child, Infinity))))
  const reserve = hasTails ? 4 + Math.min(wantedTail, 12) : 0
  let cap = widest(Infinity)
  while (width > 0 && cap > 1 && fixed + widest(cap) + reserve > width) cap--
  const column = widest(cap)
  const room = width > 0 ? width - fixed - column - 4 : Infinity
  const indent = spaces(focusCells + 2)
  const rows: Segment[][] = shown.map((child, i) => {
    const row: Segment[] =
      i === 0 ? [{ text: '■ ', color: 'warning' }, { text: focusName, color: 'warning', bold: true }] : [{ text: indent }]
    row.push(
      { text: ' ─▶ ', dim: true },
      { text: cellFit(label(child), cap), node: child.id, color: child.type === 'exposure' ? 'suggestion' : undefined },
    )
    if (kids(child.id).length > 0) {
      const parts = fitTail(child, room)
      if (parts) {
        row.push({ text: spaces(column - cells(cellFit(label(child), cap))) }, { text: ' ─▶ ', dim: true })
        parts.forEach((part, at) => {
          if (at > 0) row.push({ text: ', ', dim: true })
          row.push(...part)
        })
      }
    }
    return row
  })
  if (direct.length > shown.length) {
    const rest = direct.slice(shown.length)
    const models = rest.filter(node => FOLLOWABLE.has(node.type)).length
    const others = rest.length - models
    rows.push([
      { text: indent },
      { text: ' ─▶ ', dim: true },
      { text: fit([models ? `${models} more model${models === 1 ? '' : 's'}` : '', others ? `${others} more` : ''].filter(Boolean).join(', '), width > 0 ? Math.max(1, width - fixed) : Infinity), dim: true },
    ])
  }
  return rows
}

/** The dbt integration's model lineage in a dbt_lineage answer, as sent or inside its metadata. */
export function modelLineageOf(value: unknown): any | null {
  const candidates = [value, (value as any)?.structuredContent]
  return candidates.find(one => (one as any)?.focus && Array.isArray((one as any)?.columnLineage)) ?? null
}

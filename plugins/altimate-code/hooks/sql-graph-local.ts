// The SQL graph of a compiled dbt model, built from the compiled SQL alone: the WITH clause's blocks, what each
// block reads, its joins and group-by, and the final select. No tool and no network is used; the manifest only
// names what a table is (a model, a seed, a source). A detail this cannot tell for certain is left out: a block's
// column count is given only when every column of it is known.
import type { SqlGraphView } from '../types'
import { blanked } from './sql-graph-view'

type GraphNode = SqlGraphView['nodes'][number]
type Column = { name: string; expression?: string }

/** What the builder needs of a manifest node. */
export type ManifestNode = {
  unique_id?: string
  name?: string
  resource_type?: string
  package_name?: string
  source_name?: string
}

/** The project the model is in, as the builder asks about it. */
export interface Catalog {
  /** The manifest node a table name written in the SQL points at, or null when none does (or more than one does). */
  find(parts: string[]): ManifestNode | null
  /** A node's compiled SQL, or null when it is missing or older than the model's file. */
  compiled(node: ManifestNode): Promise<string | null>
}

const PART = '"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[A-Za-z_][\\w$]*'
const TARGET = `(?:${PART})(?:\\s*\\.\\s*(?:${PART}))*`
const KEYWORD = 'where|on|using|group|order|having|limit|union|except|intersect|left|right|full|inner|cross|outer|join|natural|window|qualify|lateral|tablesample|pivot|unpivot|offset|fetch|for|with|select|from|semi|anti|asof'
const READ = new RegExp(`\\b(?:((?:(?:natural|left|right|full|inner|cross|outer|semi|anti|asof)\\s+)*)(join)|(from))\\s+(${TARGET})(?![\\w$]|\\s*[.(])(?:\\s+(?:as\\s+)?(?!(?:${KEYWORD})\\b)(${PART}))?`, 'gi')
const PART_ONLY = new RegExp(`(${PART})`, 'g')
// A word before `from` that makes it part of an expression, not a table: extract(year from d), trim(both from s), x is distinct from y.
const EXPRESSION_FROM = new Set(['extract', 'substring', 'trim', 'overlay', 'position'])
const NOT_ALIAS = new Set(['end', 'null', 'true', 'false', 'over', 'filter', 'then', 'else', 'when', 'case', 'and', 'or', 'not', 'is', 'in', 'like', 'ilike', 'between', 'distinct', 'interval', 'asc', 'desc', 'nulls', 'first', 'last', 'respect', 'ignore'])
const NEEDS_OPERAND = /(?:[-+*/%|=<>!,(&^~:]|\b(?:and|or|not|is|in|like|ilike|between|then|else|when|case|distinct|interval|cast|as|over|filter|within|group|by|order)\s*)$/i

const unquote = (part: string) => part.replace(/^["`[]|["`\]]$/g, '').replace(//g, '(').replace(//g, ')')
const partsOf = (target: string) => [...target.matchAll(PART_ONLY)].map(one => unquote(one[1]!))
const flat = (text: string) => text.replace(/\s+/g, ' ').trim()

/** The depth of nesting (parentheses) at each position of blanked SQL. */
function depths(bare: string): Int32Array {
  const out = new Int32Array(bare.length + 1)
  let depth = 0
  for (let i = 0; i < bare.length; i++) {
    out[i] = depth
    if (bare[i] === '(') depth++
    else if (bare[i] === ')') depth = Math.max(0, depth - 1)
  }
  out[bare.length] = depth
  return out
}

/** The word before the parenthesis that encloses `index`, lowercased. */
function enclosingFunction(bare: string, index: number): string {
  let open = 0
  for (let i = index - 1; i >= 0; i--) {
    if (bare[i] === ')') open++
    else if (bare[i] === '(') {
      if (open === 0) return /([A-Za-z_]\w*)\s*$/.exec(bare.slice(0, i))?.[1]?.toLowerCase() ?? ''
      open--
    }
  }
  return ''
}

export type Parsed = { ctes: { name: string; body: string }[]; final: string }

/** The statement as its WITH blocks and its final select; null when the WITH clause cannot be read to its end. */
export function parseStatement(sql: string): Parsed | null {
  const bare = blanked(sql)
  const head = /^\s*with\s+(?:recursive\s+)?/i.exec(bare)
  if (!head) return { ctes: [], final: sql.trim().replace(/;\s*$/, '') }
  const ctes: Parsed['ctes'] = []
  let at = head[0].length
  const open = new RegExp(`^\\s*(${PART})\\s*(?:\\([^)]*\\)\\s*)?as\\s*(?:not\\s+materialized\\s+|materialized\\s+)?\\(`, 'i')
  for (;;) {
    const m = open.exec(bare.slice(at))
    if (!m) return null
    let depth = 1
    let i = at + m[0].length
    for (; i < bare.length && depth > 0; i++) {
      if (bare[i] === '(') depth++
      else if (bare[i] === ')') depth--
    }
    if (depth > 0) return null
    ctes.push({ name: unquote(m[1]!), body: sql.slice(at + m[0].length, i - 1).trim() })
    at = i
    const comma = /^\s*,/.exec(bare.slice(at))
    if (!comma) break
    at += comma[0].length
  }
  const final = sql.slice(at).trim().replace(/;\s*$/, '')
  return final ? { ctes, final } : null
}

export type Read = { parts: string[]; alias: string | null; join: string | null; depth: number }
type Item = { star: string | null; modified: boolean; name: string; expression: string | null }
export type Analysis = { reads: Read[]; group: string | null; items: Item[] | null; derived: boolean; sets: boolean }

/** The first top-level occurrence of a pattern in blanked SQL, as its index and length. */
function topLevel(bare: string, depth: Int32Array, pattern: RegExp, from = 0): { index: number; length: number } | null {
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
  re.lastIndex = from
  for (let m = re.exec(bare); m; m = re.exec(bare)) if (depth[m.index] === 0) return { index: m.index, length: m[0].length }
  return null
}

function itemOf(text: string): Item {
  const t = text.trim()
  const star = new RegExp(`^(?:(${TARGET})\\s*\\.\\s*)?\\*(?:\\s+(?:exclude|except|replace|rename)\\b[\\s\\S]*)?$`, 'i').exec(t)
  if (star) return { star: star[1] ? partsOf(star[1]).join('.') : '', modified: /\s(?:exclude|except|replace|rename)\b/i.test(t), name: '*', expression: null }
  const as = new RegExp(`^([\\s\\S]*\\S)\\s+as\\s+(${PART})$`, 'i').exec(t)
  if (as) return { star: null, modified: false, name: unquote(as[2]!), expression: flat(as[1]!) }
  if (new RegExp(`^${TARGET}$`).test(t)) {
    const parts = partsOf(t)
    return { star: null, modified: false, name: parts[parts.length - 1]!, expression: parts.length > 1 ? parts.join('.') : null }
  }
  const implicit = new RegExp(`^([\\s\\S]*\\S)\\s+(${PART})$`).exec(t)
  if (implicit && !NOT_ALIAS.has(implicit[2]!.toLowerCase()) && !NEEDS_OPERAND.test(implicit[1]!)) {
    return { star: null, modified: false, name: unquote(implicit[2]!), expression: flat(implicit[1]!) }
  }
  return { star: null, modified: false, name: flat(t), expression: null }
}

/** What a block's SQL reads, how it joins and groups, and its select list (null when it has none to read). */
export function analyse(sql: string): Analysis {
  const bare = blanked(sql)
  const depth = depths(bare)
  const reads: Read[] = []
  for (const m of bare.matchAll(READ)) {
    const index = m.index!
    const before = /([A-Za-z_]\w*)\s*$/.exec(bare.slice(0, index))?.[1]?.toLowerCase()
    if (m[3] && (EXPRESSION_FROM.has(enclosingFunction(bare, index)) || before === 'distinct')) continue
    const mods = flat((m[1] ?? '').replace(/\b(?:natural|semi|anti|asof)\b\s*/gi, '')).toUpperCase()
    reads.push({ parts: partsOf(m[4]!), alias: m[5] ? unquote(m[5]) : null, join: m[2] ? `${mods ? `${mods} ` : ''}JOIN` : null, depth: depth[index]! })
  }
  const set = topLevel(bare, depth, /\b(?:union|intersect|except)\b/i)
  const derived = topLevel(bare, depth, /\b(?:from|join)\s*\(/i) !== null
  const group = topLevel(bare, depth, /\bgroup\s+by\b/i)
  let groupText: string | null = null
  if (group) {
    const stop = topLevel(bare, depth, /\b(?:having|qualify|window|order\s+by|limit|union|intersect|except)\b/i, group.index + group.length)
    groupText = flat(sql.slice(group.index, stop ? stop.index : sql.length).replace(/;\s*$/, ''))
  }
  // The select list: after the first top-level `select` (and its `distinct`), up to the top-level `from`, else the statement's end.
  const select = topLevel(bare, depth, /\bselect\b(?:\s+(?:distinct(?:\s+on\s*\([^)]*\))?|all)\b)?/i)
  let items: Item[] | null = null
  if (select) {
    const start = select.index + select.length
    const stop = topLevel(bare, depth, /\bfrom\b|\b(?:union|intersect|except)\b/i, start)
    const end = stop ? stop.index : bare.length
    const pieces: string[] = []
    let from = start
    for (let i = start; i < end; i++) {
      if (bare[i] === ',' && depth[i] === 0) {
        pieces.push(sql.slice(from, i))
        from = i + 1
      }
    }
    pieces.push(sql.slice(from, end))
    items = pieces.map(piece => piece.replace(/;\s*$/, '')).filter(piece => piece.trim()).map(itemOf)
    if (items.length === 0) items = null
  }
  return { reads, group: groupText, items, derived, sets: set !== null }
}

/** A table written in the SQL, for the pane: the manifest's name for it, else as written. */
export function relationLabel(node: ManifestNode | null, parts: string[]): string {
  if (node?.name) return node.resource_type === 'source' && node.source_name ? `${node.source_name}.${node.name}` : node.name
  return parts.join('.')
}

type Known = { cte: Map<string, Column[] | null> }

/** The graph of one compiled model: `sql` is its compiled text, `model` its name, `nodeId` its unique_id when known. */
export async function buildGraph(sql: string, model: string, nodeId: string | undefined, catalog: Catalog): Promise<SqlGraphView | null> {
  const parsed = parseStatement(sql)
  if (!parsed) return null
  const memo = new Map<string, Promise<Column[] | null>>()

  // The columns a table has, from its own compiled SQL: only those of a select list with no unknown part.
  const tableColumns = (node: ManifestNode | null, depth: number): Promise<Column[] | null> => {
    if (!node?.unique_id || depth > 3) return Promise.resolve(null)
    const cached = memo.get(node.unique_id)
    if (cached) return cached
    const work = (async () => {
      if (node.resource_type !== 'model' && node.resource_type !== 'snapshot') return null
      const text = await catalog.compiled(node)
      const inner = text ? parseStatement(text) : null
      return inner ? (await walk(inner, depth + 1)).final : null
    })()
    memo.set(node.unique_id, work)
    return work
  }

  // Each block's analysis and columns, in order; a block reads only the blocks before it.
  const walk = async (statement: Parsed, depth: number) => {
    const known: Known = { cte: new Map() }
    const columnsOf = async (analysis: Analysis): Promise<Column[] | null> => {
      if (!analysis.items) return null
      const sources = new Map<string, Column[] | null>()
      const order: { key: string; label: string; columns: Column[] | null }[] = []
      for (const read of analysis.reads.filter(one => one.depth === 0)) {
        const own = read.parts.length === 1 ? known.cte.get(read.parts[0]!.toLowerCase()) : undefined
        const node = own === undefined ? catalog.find(read.parts) : null
        const columns = own !== undefined ? own : await tableColumns(node, depth)
        const label = relationLabel(node, read.parts)
        const entry = { key: (read.alias ?? read.parts[read.parts.length - 1]!).toLowerCase(), label, columns }
        order.push(entry)
        sources.set(entry.key, columns)
        sources.set(read.parts[read.parts.length - 1]!.toLowerCase(), columns)
      }
      const out: Column[] = []
      for (const item of analysis.items) {
        if (item.star !== null) {
          if (item.modified || analysis.derived || analysis.sets) return null
          const picked = item.star === '' ? order : order.filter(one => one.key === item.star!.split('.').pop()!.toLowerCase())
          if (picked.length === 0 || picked.some(one => !one.columns)) return null
          for (const one of picked) for (const column of one.columns!) out.push({ name: column.name, expression: `${one.label}.${column.name}` })
        } else out.push({ name: item.name, ...(item.expression ? { expression: item.expression } : {}) })
      }
      const names = out.map(column => column.name.toLowerCase())
      return new Set(names).size === names.length ? out : null
    }
    const blocks: { name: string; body: string; analysis: Analysis; columns: Column[] | null }[] = []
    for (const cte of statement.ctes) {
      const analysis = analyse(cte.body)
      const columns = await columnsOf(analysis)
      known.cte.set(cte.name.toLowerCase(), columns)
      blocks.push({ name: cte.name, body: cte.body, analysis, columns })
    }
    const finalAnalysis = analyse(statement.final)
    return { blocks, finalAnalysis, final: await columnsOf(finalAnalysis) }
  }

  const done = await walk(parsed, 0)
  const nodes: GraphNode[] = []
  const edges: [string, string][] = []
  const ids = new Set<string>()
  const add = (node: GraphNode) => {
    if (!ids.has(node.id)) {
      ids.add(node.id)
      nodes.push(node)
    }
  }
  const edge = (from: string, to: string) => {
    if (from !== to && !edges.some(([a, b]) => a === from && b === to)) edges.push([from, to])
  }
  const cteNames = new Set(parsed.ctes.map(cte => cte.name.toLowerCase()))

  // One block (or the final select): the tables it reads feed it, directly or through a join node.
  const wire = async (id: string, analysis: Analysis, defined: Set<string>) => {
    let joins = 0
    for (const read of analysis.reads) {
      const own = read.parts.length === 1 && defined.has(read.parts[0]!.toLowerCase())
      let source: string
      let label: string
      if (own) {
        const name = parsed.ctes.find(cte => cte.name.toLowerCase() === read.parts[0]!.toLowerCase())!.name
        source = `cte:${name}`
        label = name
      } else {
        const found = catalog.find(read.parts)
        source = found?.unique_id ? `rel:${found.unique_id}` : `rel:${read.parts.join('.').toLowerCase()}`
        label = relationLabel(found, read.parts)
        const columns = await tableColumns(found, 0)
        add({ id: source, name: label, type: found?.resource_type ?? 'table', ...(found?.unique_id ? { nodeId: found.unique_id } : {}), sql: '', columns: columns ?? [] })
      }
      if (read.join) {
        const clause = `${id}:join:${joins++}`
        add({ id: clause, name: read.join, type: read.join.toLowerCase().replace(/\s+/g, '_'), sql: `${read.join} ${label}`, columns: [] })
        edge(source, clause)
        edge(clause, id)
      } else edge(source, id)
    }
    if (analysis.group) {
      const clause = `${id}:group`
      add({ id: clause, name: 'GROUP BY', type: 'group', sql: analysis.group, columns: [] })
      edge(clause, id)
    }
  }

  const defined = new Set<string>()
  for (const block of done.blocks) {
    add({ id: `cte:${block.name}`, name: block.name, type: 'cte', sql: block.body, columns: block.columns ?? [] })
    // A block sees the blocks before it (a recursive one sees itself).
    const seen = new Set(defined)
    if (/\bwith\s+recursive\b/i.test(sql)) seen.add(block.name.toLowerCase())
    await wire(`cte:${block.name}`, block.analysis, seen)
    defined.add(block.name.toLowerCase())
  }
  add({ id: 'final', name: model, type: 'model', ...(nodeId ? { nodeId } : {}), sql: parsed.final, columns: done.final ?? [] })
  await wire('final', done.finalAnalysis, cteNames)
  return { nodes, edges }
}

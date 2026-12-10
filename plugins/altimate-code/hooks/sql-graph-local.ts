// The SQL graph of a compiled dbt model, built from the compiled SQL alone: the WITH clause's blocks, what each
// block reads, its joins and group-by, and the final select. No tool and no network is used; the manifest only
// names what a table is (a model, a seed, a source). A detail this cannot tell for certain is left out: a block's
// column count is given only when every column of it is known.
import type { SqlGraphView } from '../types'
import { BRACKET_NAME, OPERAND_TAIL, blanked, type Fold, nameKey, nameParts } from './sql-graph-view'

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
  /** `quoted[i]`: the part was written quoted, so it keeps its case and must match the manifest's part exactly. */
  find(parts: string[], quoted?: boolean[]): ManifestNode | null
  /** A node's compiled SQL, or null when it is missing or older than the model's file. */
  compiled(node: ManifestNode): Promise<string | null>
}

const KEYWORD = 'where|on|using|group|order|having|limit|union|except|intersect|left|right|full|inner|cross|outer|join|natural|window|qualify|lateral|tablesample|pivot|unpivot|offset|fetch|for|with|select|from|semi|anti|asof'

// What follows a table and is no alias: a clause keyword, or the time-travel forms `as of`, `at (...)` and `before (...)`.
const ALIAS_STOP = `(?!(?:${KEYWORD}|as|of)\\b|(?:at|before)\\s*\\()`
// A time-travel clause after a table, read so the alias after it is kept: `[for] [timestamp|version|...] as of [timestamp|version|...] <value>[::type]`, `at(...)` or `before(...)` (one level of nested parentheses).
// The value is one token (a word, a function call or a string) and the alias, if any, comes after it, however many spaces separate them. A string
// is blanked to spaces in the SQL this reads, and the one after `as of` is marked instead (TIME_STRING), so spaces never stand for a value.
const TIME_KIND = 'timestamp|version|scn|system_time|system_version'
const TIME_STRING = '\ue002'
const AS_OF_WORD = `\\s+(?!(?:${TIME_KIND})\\b)[\\w.$-]+(?:\\s*\\((?:[^()]|\\([^()]*\\))*\\))?`
const AS_OF_CAST = '(?:\\s*::\\s*\\w+(?:\\s*\\(\\s*\\d+\\s*\\))?)?'
const AS_OF_VALUE = `(?:\\s+(?:${TIME_KIND}))?(?:\\s*${TIME_STRING}+|${AS_OF_WORD})${AS_OF_CAST}`
const TIME_TRAVEL = `(?:(?:\\s+for)?(?:\\s+(?:${TIME_KIND}))?\\s+as\\s+of${AS_OF_VALUE}|\\s+(?:at|before)\\s*\\((?:[^()]|\\([^()]*\\))*\\))`

/** The patterns that read names, built once for each way `[` can be read: a quoted name (T-SQL) or SQL of its own (an array, a subscript). */
const grammar = (brackets: boolean) => {
  const quoted = brackets ? `|${BRACKET_NAME}` : ''
  const PART = `"(?:[^"]|"")+"|\`(?:[^\`]|\`\`)+\`|${brackets ? `${BRACKET_NAME}|` : ''}[A-Za-z_][\\w$]*`
  const TARGET = `(?:${PART})(?:\\s*\\.\\s*(?:${PART}))*`
  const READ = new RegExp(`\\b(?:((?:(?:natural|left|right|full|inner|cross|outer|semi|anti|asof)\\s+)*)(join)|(from))\\s+(${TARGET})(?![\\w$]|\\s*[.(])(?:${TIME_TRAVEL})?(?:\\s+(?:as\\s+)?${ALIAS_STOP}(${PART}))?`, 'gi')
  return {
    PART,
    TARGET,
    READ,
    READ_AT: new RegExp(READ.source, 'gid'),
    LIST: new RegExp(`^\\s*,\\s*(${TARGET})(?![\\w$]|\\s*[.(])(?:${TIME_TRAVEL})?(?:\\s+(?:as\\s+)?${ALIAS_STOP}(${PART}))?`, 'id'),
    FUNCTION_ITEM: new RegExp(`^\\s*,\\s*${TARGET}\\s*\\(`, 'i'),
    // `from unnest(...)`, `join flatten(...)`: a function in the place of a table.
    FROM_FUNCTION: new RegExp(`\\b(?:from|join)\\s+(${TARGET})\\s*\\(`, 'gi'),
    MASKED_NAME: new RegExp(String.raw`"[^"]*"|\`[^\`]*\`${quoted}`, 'g'),
    UNCOMMENT: new RegExp(String.raw`'(?:[^'\\]|\\[\s\S]|'')*'|"(?:[^"]|"")*"|\`[^\`]*\`${quoted}|--[^\n]*|\/\*[\s\S]*?\*\/`, 'g'),
  }
}
const GRAMMAR = { names: grammar(true), plain: grammar(false) }
// A column list holds only names and commas, so one pattern reads its names whichever way `[` is read.
const PART_ONLY = new RegExp(`(${GRAMMAR.names.PART})`, 'g')
// A word before `from` that makes it part of an expression, not a table: extract(year from d), trim(both from s), x is distinct from y.
const EXPRESSION_FROM = new Set(['extract', 'substring', 'trim', 'overlay', 'position'])
const NOT_ALIAS = new Set(['end', 'null', 'true', 'false', 'over', 'filter', 'then', 'else', 'when', 'case', 'and', 'or', 'not', 'is', 'in', 'like', 'ilike', 'between', 'distinct', 'interval', 'asc', 'desc', 'nulls', 'first', 'last', 'respect', 'ignore'])
const NEEDS_OPERAND = new RegExp(String.raw`(?:[-+*/%|=<>!,(&^~:]|\b(?<!\.\s*)(?:and|or|not|is|in|like|ilike|between|then|else|when|case|distinct|interval|cast|as|over|filter|within|group|by|order|${OPERAND_TAIL})\s*)$`, 'i')

// The parentheses a quoted name holds are hidden while the SQL is scanned; they are the name's own again here.
const restore = (part: string) => part.replace(/\ue000/g, '(').replace(/\ue001/g, ')')
const unquote = (part: string) => {
  const inner = part[0] === '"' ? part.slice(1, -1).replace(/""/g, '"') : part[0] === '`' ? part.slice(1, -1).replace(/``/g, '`') : part[0] === '[' ? part.slice(1, -1).replace(/\]\]/g, ']') : part
  return restore(inner)
}
const isQuoted = (part: string) => /^["`[]/.test(part)
const partsOf = (target: string) => nameParts(target).map(one => restore(one.part))
// Which of those parts were written quoted, one flag per part `partsOf` gives.
const quotedOf = (target: string) => nameParts(target).map(one => one.quoted)
const anyQuoted = (target: string) => nameParts(target).some(one => one.quoted)
const flat = (text: string) => text.replace(/\s+/g, ' ').trim()

/** The end of the parenthesis that holds `index` (the SQL's end when it is at the top level). */
function clauseEndOfParen(depth: Int32Array, index: number): number {
  for (let i = index; i < depth.length - 1; i++) if (depth[i]! < depth[index]!) return i
  return depth.length - 1
}

/** Where the FROM clause that starts at `from`, at nesting `level`, ends: its next clause keyword, or the end of its parenthesis. */
function clauseEnd(bare: string, depth: Int32Array, from: number, level: number): number {
  let close = bare.length
  for (let i = from; i < bare.length; i++) if (depth[i]! < level) { close = i; break }
  const stop = /\b(?:where|group|order|having|limit|offset|fetch|union|intersect|except|window|qualify)\b/gi
  stop.lastIndex = from
  for (let m = stop.exec(bare); m && m.index < close; m = stop.exec(bare)) if (depth[m.index] === level) return m.index
  return close
}

/** The SQL with its comments blanked and everything else as written, so a select item never carries a comment. */
function uncommented(sql: string, brackets: boolean): string {
  return sql.replace((brackets ? GRAMMAR.names : GRAMMAR.plain).UNCOMMENT, m => (m[0] === '-' || m[0] === '/' ? m.replace(/[^\n]/g, ' ') : m))
}

/** The depth of nesting at each position of blanked SQL: parentheses, and the brackets of an array constructor or a subscript unless they quote names. */
function depths(bare: string, brackets: boolean): Int32Array {
  const out = new Int32Array(bare.length + 1)
  let depth = 0
  for (let i = 0; i < bare.length; i++) {
    out[i] = depth
    if (bare[i] === '(' || (!brackets && bare[i] === '[')) depth++
    else if (bare[i] === ')' || (!brackets && bare[i] === ']')) depth = Math.max(0, depth - 1)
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

export type Parsed = { ctes: { name: string; quoted?: boolean; body: string; names?: string[]; end?: number }[]; final: string; recursive?: boolean }

/** The statement as its WITH blocks (`jinja`: whether the text is raw model source with Jinja; compiled SQL, the default, has none) and its final select; null when the WITH clause cannot be read to its end. */
export function parseStatement(sql: string, brackets = false, jinja = false): Parsed | null {
  const bare = blanked(sql, brackets, jinja)
  const head = /^\s*with\s+(?:recursive\s+)?/i.exec(bare)
  if (!head) return { ctes: [], final: sql.trim().replace(/;\s*$/, '') }
  const recursive = /\brecursive\s*$/i.test(head[0])
  const ctes: Parsed['ctes'] = []
  let at = head[0].length
  const open = new RegExp(`^\\s*(${(brackets ? GRAMMAR.names : GRAMMAR.plain).PART})\\s*(?:\\(([^)]*)\\)\\s*)?as\\s*(?:not\\s+materialized\\s+|materialized\\s+)?\\(`, 'i')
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
    const names = m[2] === undefined ? undefined : [...m[2].matchAll(PART_ONLY)].map(one => unquote(one[1]!))
    ctes.push({ name: unquote(m[1]!), ...(isQuoted(m[1]!) ? { quoted: true } : {}), body: sql.slice(at + m[0].length, i - 1).trim(), end: i, ...(names ? { names } : {}) })
    at = i
    const comma = /^\s*,/.exec(bare.slice(at))
    if (!comma) break
    at += comma[0].length
  }
  const final = sql.slice(at).trim().replace(/;\s*$/, '')
  return final ? { ctes, final, ...(recursive ? { recursive } : {}) } : null
}

export type Read = { parts: string[]; quoted?: boolean; quotedParts?: boolean[]; alias: string | null; aliasQuoted?: boolean; join: string | null; depth: number; at: number }
type Item = { star: boolean; qualifier?: { parts: string[]; quoted: boolean[] }; modified: boolean; name: string; expression: string | null }
export type Analysis = { reads: Read[]; group: string | null; items: Item[] | null; derived: boolean; sets: boolean; uncertain: boolean }

/** The first top-level occurrence of a pattern in blanked SQL, as its index and length. */
function topLevel(bare: string, depth: Int32Array, pattern: RegExp, from = 0): { index: number; length: number } | null {
  const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
  re.lastIndex = from
  for (let m = re.exec(bare); m; m = re.exec(bare)) if (depth[m.index] === 0) return { index: m.index, length: m[0].length }
  return null
}

function itemOf(text: string, brackets: boolean): Item {
  const { PART, TARGET } = brackets ? GRAMMAR.names : GRAMMAR.plain
  const t = text.trim()
  const star = new RegExp(`^(?:(${TARGET})\\s*\\.\\s*)?\\*(?:\\s+(?:exclude|except|replace|rename)\\b[\\s\\S]*)?$`, 'i').exec(t)
  if (star) {
    // The qualifier is read once: its parts as written and whether each was quoted.
    const written = star[1] ? nameParts(star[1]) : null
    const qualifier = written ? { parts: written.map(one => restore(one.part)), quoted: written.map(one => one.quoted) } : null
    return { star: true, ...(qualifier ? { qualifier } : {}), modified: /\s(?:exclude|except|replace|rename)\b/i.test(t), name: '*', expression: null }
  }
  const as = new RegExp(`^([\\s\\S]*\\S)\\s+as\\s+(${PART})$`, 'i').exec(t)
  if (as) return { star: false, modified: false, name: unquote(as[2]!), expression: flat(as[1]!) }
  if (new RegExp(`^${TARGET}$`).test(t)) {
    const parts = partsOf(t)
    return { star: false, modified: false, name: parts[parts.length - 1]!, expression: parts.length > 1 ? parts.join('.') : null }
  }
  const implicit = new RegExp(`^([\\s\\S]*\\S)\\s+(${PART})$`).exec(t)
  if (implicit && !NOT_ALIAS.has(implicit[2]!.toLowerCase()) && !NEEDS_OPERAND.test(implicit[1]!)) {
    return { star: false, modified: false, name: unquote(implicit[2]!), expression: flat(implicit[1]!) }
  }
  return { star: false, modified: false, name: flat(t), expression: null }
}

/** The scanned text with each string right after `as of` (and its optional `timestamp`, `version`...) marked in place of its blanks, so the time-travel value is a token the alias reading never mistakes for spacing. */
function markedTimeStrings(sql: string, bare: string): string {
  let out = bare
  for (const m of sql.matchAll(new RegExp(`\\bas\\s+of(?:\\s+(?:${TIME_KIND}))?\\s*(?=')`, 'gi'))) {
    const at = m.index! + m[0].length
    const string = /'(?:[^'\\]|\\[\s\S]|'')*'/y
    string.lastIndex = at
    const end = string.exec(sql) ? string.lastIndex : -1
    if (end > at && /^\s+$/.test(bare.slice(at, end))) out = out.slice(0, at) + TIME_STRING.repeat(end - at) + out.slice(end)
  }
  return out
}

/** What a block's SQL reads, how it joins and groups, and its select list (null when it has none to read). */
export function analyse(source: string, brackets = false, jinja = false): Analysis {
  const { READ_AT, LIST, FUNCTION_ITEM, FROM_FUNCTION, MASKED_NAME } = brackets ? GRAMMAR.names : GRAMMAR.plain
  const sql = uncommented(source, brackets)
  const names = blanked(sql, brackets, jinja)
  // What the keywords are looked for in: a quoted name keeps its length but none of its words.
  const bare = markedTimeStrings(sql, names.replace(MASKED_NAME, m => `${m[0]}${'_'.repeat(m.length - 2)}${m[m.length - 1]}`))
  const depth = depths(bare, brackets)
  const reads: Read[] = []
  // The names a WITH inside the block defines, each with the span of the parenthesis it is in.
  const nested: { names: Map<string, number>; start: number; end: number }[] = []
  for (const m of bare.matchAll(/\bwith\b/gi)) {
    // A name is a block's from the end of its own definition, not inside it.
    // A recursive block's own name is in scope inside its definition too.
    const recursive = /^with\s+recursive\b/i.test(bare.slice(m.index!))
    const names = new Map((parseStatement(sql.slice(m.index!), brackets, jinja)?.ctes ?? []).map(cte => [cte.name.toLowerCase(), recursive ? m.index! : m.index! + (cte.end ?? 0)] as const))
    if (names.size > 0) nested.push({ names, start: m.index!, end: clauseEndOfParen(depth, m.index!) })
  }
  let tableFunction = false
  // `from a, (select ...) s, b c`: every comma of the FROM clause, at its own level, starts another relation of the same block.
  const commas = (start: number, level: number) => {
    const end = clauseEnd(bare, depth, start, level)
    for (let i = start; i < end; i++) {
      if (bare[i] !== ',' || depth[i] !== level) continue
      const next = LIST.exec(bare.slice(i))
      if (!next) {
        // `from t, unnest(t.arr)`: a function is no table to read, but the block is no longer just t.
        if (FUNCTION_ITEM.test(bare.slice(i))) tableFunction = true
        continue
      }
      const part = (group: number) => names.slice(i + next.indices![group]![0], i + next.indices![group]![1])
      reads.push({ parts: partsOf(part(1)), ...(anyQuoted(part(1)) ? { quoted: true, quotedParts: quotedOf(part(1)) } : {}), alias: next[2] ? unquote(part(2)) : null, ...(next[2] && isQuoted(part(2)) ? { aliasQuoted: true } : {}), join: null, depth: level, at: i })
      i += next[0].length - 1
    }
  }
  for (const m of bare.matchAll(READ_AT)) {
    const index = m.index!
    const before = /([A-Za-z_]\w*)\s*$/.exec(bare.slice(0, index))?.[1]?.toLowerCase()
    if (m[3] && (EXPRESSION_FROM.has(enclosingFunction(bare, index)) || before === 'distinct')) continue
    const mods = flat(m[1] ?? '').toUpperCase()
    const text = (group: number) => names.slice(m.indices![group]![0], m.indices![group]![1])
    reads.push({ parts: partsOf(text(4)), ...(anyQuoted(text(4)) ? { quoted: true, quotedParts: quotedOf(text(4)) } : {}), alias: m[5] ? unquote(text(5)) : null, ...(m[5] && isQuoted(text(5)) ? { aliasQuoted: true } : {}), join: m[2] ? `${mods ? `${mods} ` : ''}JOIN` : null, depth: depth[index]!, at: index })
    if (m[3]) commas(index + m[0].length, depth[index]!)
  }
  for (const m of bare.matchAll(FROM_FUNCTION)) {
    const before = /([A-Za-z_]\w*)\s*$/.exec(bare.slice(0, m.index!))?.[1]?.toLowerCase()
    if (EXPRESSION_FROM.has(enclosingFunction(bare, m.index!)) || before === 'distinct' || m[1]!.toLowerCase() === 'lateral') continue
    tableFunction = true
    // `from unnest(...) u, b`: the relations that follow the function.
    if (/^from/i.test(m[0])) {
      let close = m.index! + m[0].length
      while (close < bare.length && depth[close]! > depth[m.index!]!) close++
      commas(close, depth[m.index!]!)
    }
  }
  // A derived table first: `from (select ...) s, b`.
  for (const m of bare.matchAll(/\bfrom\s*(?=\()/gi)) {
    if (EXPRESSION_FROM.has(enclosingFunction(bare, m.index!))) continue
    // The derived table's own parenthesis first, then the relations that follow it.
    let close = m.index! + m[0].length + 1
    while (close < bare.length && depth[close]! > depth[m.index!]!) close++
    commas(close, depth[m.index!]!)
  }
  // `lateral flatten(...)`, `lateral view`: a function or lateral item is not a table; it is dropped and the graph says it may be incomplete.
  let lateral = false
  for (let i = reads.length - 1; i >= 0; i--) {
    // A table written in quotes is a table, whatever it is called.
    if (reads[i]!.parts.length === 1 && !reads[i]!.quoted && reads[i]!.parts[0]!.toLowerCase() === 'lateral') {
      reads.splice(i, 1)
      lateral = true
    }
  }
  reads.sort((x, y) => x.at - y.at)
  const set = topLevel(bare, depth, /\b(?:union|intersect|except)\b/i)
  // A WITH inside the block has names of its own: the block's columns are not followed, and those names are not tables.
  const derived = topLevel(bare, depth, /\b(?:from|join|lateral)\s*\(|,\s*\(\s*(?:select|with)\b/i) !== null || nested.length > 0 || tableFunction
  const group = topLevel(bare, depth, /\bgroup\s+by\b/i)
  let groupText: string | null = null
  if (group) {
    const stop = topLevel(bare, depth, /\b(?:having|qualify|window|order\s+by|limit|union|intersect|except)\b|\boffset\s+[\d?$:(]|\bfetch\s+(?:first|next)\b/i, group.index + group.length)
    groupText = flat(sql.slice(group.index, stop ? stop.index : sql.length).replace(/;\s*$/, ''))
  }
  // The select list: after the first top-level `select` (and its `distinct`), up to the top-level `from`, else the statement's end.
  const select = topLevel(bare, depth, /\bselect\b(?:\s+(?:distinct\s+on\s*\([^)]*\)|distinct\b|all\b))?/i)
  let items: Item[] | null = null
  if (select) {
    const start = select.index + select.length
    const stop = topLevel(bare, depth, /(?<!\bdistinct\s+)\bfrom\b|\b(?:union|intersect|except|where|having|qualify|window|limit|order\s+by|group\s+by)\b|\boffset\s+[\d?$:(]|\bfetch\s+(?:first|next)\b/i, start)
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
    items = pieces.map(piece => piece.replace(/;\s*$/, '')).filter(piece => piece.trim()).map(piece => itemOf(piece, brackets))
    if (items.length === 0) items = null
  }
  // `union by name` matches columns by name, not by place: the first select does not say what the result has.
  const byName = /\b(?:union|intersect|except)\s+(?:all\s+|distinct\s+)?by\s+name\b/i.test(bare)
  if (byName) items = null
  return { reads: reads.filter(read => !(read.parts.length === 1 && nested.some(scope => read.at >= (scope.names.get(read.parts[0]!.toLowerCase()) ?? Infinity) && read.at < scope.end))), group: groupText, items, derived, sets: set !== null, uncertain: nested.length > 0 || byName || lateral || tableFunction }
}

/** A relation's id: its parts as the warehouse reads them, a part that holds a dot kept apart from the dots between parts. */
const relationId = (read: Read, fold: Fold) => `rel:${read.parts.map((part, at) => nameKey(part, read.quotedParts?.[at] ?? false, fold)).map(key => (key.includes('.') ? `"${key}"` : key)).join('.')}`

/** A table written in the SQL, for the pane: the manifest's name for it, else as written. */
export function relationLabel(node: ManifestNode | null, parts: string[]): string {
  if (node?.name) return node.resource_type === 'source' && node.source_name ? `${node.source_name}.${node.name}` : node.name
  return parts.join('.')
}

type Known = { cte: Map<string, Column[] | null> }

/** The graph of one compiled model: `sql` is its compiled text, `model` its name, `nodeId` its unique_id when known. */
export async function buildGraph(sql: string, model: string, nodeId: string | undefined, catalog: Catalog, brackets = false, fold: Fold = null, jinja = false): Promise<SqlGraphView | null> {
  const parsed = parseStatement(sql, brackets, jinja)
  if (!parsed) return null
  const cteKey = (cte: { name: string; quoted?: boolean }) => nameKey(cte.name, cte.quoted ?? false, fold)
  // A block's node is known by the name the warehouse reads it by, so two blocks that differ only in quoting stay two nodes.
  const cteId = (cte: { name: string; quoted?: boolean }) => `cte:${cteKey(cte)}`
  // Two blocks that read as one name cannot be told apart here: nothing is shown rather than a wrong graph.
  if (new Set(parsed.ctes.map(cteKey)).size !== parsed.ctes.length) return null
  const memo = new Map<string, Promise<Column[] | null>>()
  const bindCte = (read: Read, ctes: Parsed['ctes'], visible: (name: string) => boolean) => {
    if (read.parts.length !== 1) return null
    const name = nameKey(read.parts[0]!, read.quotedParts?.[0] ?? false, fold)
    return [...ctes].reverse().find(one => cteKey(one) === name && visible(cteKey(one))) ?? null
  }
  // The tables being read right now: one that reads itself (an incremental model's `this`) or loops back has no columns to wait for.
  const active = new Set<string>()

  // The columns a table has, from its own compiled SQL: only those of a select list with no unknown part.
  const tableColumns = (node: ManifestNode | null, depth: number): Promise<Column[] | null> => {
    if (!node?.unique_id || depth > 3 || active.has(node.unique_id) || node.unique_id === nodeId) return Promise.resolve(null)
    // The answer depends on how many tables deeper it may still look, so it is kept per depth.
    const memoKey = `${node.unique_id}@${depth}`
    const cached = memo.get(memoKey)
    if (cached) return cached
    active.add(node.unique_id)
    const work = (async () => {
      if (node.resource_type !== 'model' && node.resource_type !== 'snapshot') return null
      const text = await catalog.compiled(node)
      const inner = text ? parseStatement(text, brackets, jinja) : null
      return inner ? (await walk(inner, depth + 1)).final : null
    })().finally(() => active.delete(node.unique_id!))
    memo.set(memoKey, work)
    return work
  }

  // Whether `qualifier.*` names the table a read brings in: its alias when it has one, else the trailing parts of its name.
  const starsRead = (qualifier: { parts: string[]; quoted: boolean[] }, read: Read) => {
    const same = (a: string, aq: boolean | undefined, b: string, bq: boolean | undefined) => nameKey(a, aq ?? false, fold) === nameKey(b, bq ?? false, fold)
    if (read.alias !== null) return qualifier.parts.length === 1 && same(qualifier.parts[0]!, qualifier.quoted[0], read.alias, read.aliasQuoted)
    const skip = read.parts.length - qualifier.parts.length
    return skip >= 0 && qualifier.parts.every((part, at) => same(part, qualifier.quoted[at], read.parts[skip + at]!, read.quotedParts?.[skip + at]))
  }

  // Each block's analysis and columns, in order; a block reads only the blocks before it.
  const walk = async (statement: Parsed, depth: number) => {
    const known: Known = { cte: new Map() }
    const columnsOf = async (analysis: Analysis): Promise<Column[] | null> => {
      if (!analysis.items) return null
      const order: { read: Read; label: string; columns: Column[] | null }[] = []
      for (const read of analysis.reads.filter(one => one.depth === 0)) {
        // A semi or anti join only filters: its right side adds no column to a star.
        if (read.join && /\b(?:semi|anti)\b/i.test(read.join)) continue
        const bound = bindCte(read, statement.ctes, name => known.cte.has(name))
        const own = bound ? known.cte.get(cteKey(bound)) : undefined
        const node = own === undefined ? catalog.find(read.parts, read.quotedParts) : null
        const columns = own !== undefined ? own : await tableColumns(node, depth)
        const label = relationLabel(node, read.parts)
        const entry = { read, label, columns }
        order.push(entry)
      }
      const out: Column[] = []
      for (const item of analysis.items) {
        if (item.star) {
          if (item.modified || analysis.derived || analysis.sets) return null
          const picked = item.qualifier ? order.filter(one => starsRead(item.qualifier!, one.read)) : order
          if (picked.length === 0 || picked.some(one => !one.columns)) return null
          for (const one of picked) for (const column of one.columns!) out.push({ name: column.name, expression: `${one.label}.${column.name}` })
        } else out.push({ name: item.name, ...(item.expression ? { expression: item.expression } : {}) })
      }
      const names = out.map(column => column.name.toLowerCase())
      return new Set(names).size === names.length ? out : null
    }
    const blocks: { name: string; quoted: boolean; body: string; analysis: Analysis; columns: Column[] | null }[] = []
    for (const cte of statement.ctes) {
      const analysis = analyse(cte.body, brackets, jinja)
      let columns = await columnsOf(analysis)
      // `with a (x, y) as (...)` renames the columns it lists; when the select list does not match them, none are shown.
      if (cte.names) columns = columns && columns.length === cte.names.length ? columns.map((column, i) => ({ name: cte.names![i]!, expression: column.expression ?? column.name })) : null
      known.cte.set(cteKey(cte), columns)
      blocks.push({ name: cte.name, quoted: cte.quoted ?? false, body: cte.body, analysis, columns })
    }
    const finalAnalysis = analyse(statement.final, brackets, jinja)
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
  const cteNames = new Set(parsed.ctes.map(cteKey))

  // One block (or the final select): the tables it reads feed it, directly or through a join node.
  const wire = async (id: string, analysis: Analysis, defined: Set<string>) => {
    let joins = 0
    for (const read of analysis.reads) {
      const bound = bindCte(read, parsed.ctes, name => defined.has(name))
      let source: string
      let label: string
      if (bound) {
        source = cteId(bound)
        label = bound.name
      } else {
        const found = catalog.find(read.parts, read.quotedParts)
        source = found?.unique_id ? `rel:${found.unique_id}` : relationId(read, fold)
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
    add({ id: cteId(block), name: block.name, type: 'cte', sql: block.body, columns: block.columns ?? [] })
    // A block sees the blocks before it (a recursive one sees itself).
    const seen = new Set(defined)
    if (parsed.recursive) seen.add(cteKey(block))
    await wire(cteId(block), block.analysis, seen)
    defined.add(cteKey(block))
  }
  add({ id: 'final', name: model, type: 'model', ...(nodeId ? { nodeId } : {}), sql: parsed.final, columns: done.final ?? [] })
  await wire('final', done.finalAnalysis, cteNames)
  const incomplete = done.blocks.some(block => block.analysis.uncertain) || done.finalAnalysis.uncertain
  return incomplete ? { nodes, edges, incomplete } : { nodes, edges }
}

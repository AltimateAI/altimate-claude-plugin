// What the terminal's /sql-graph and /profile-ctes panes draw, as plain data: the graph with its join and
// group-by steps folded into the CTE they belong to, the flow as box-drawing lanes, the aligned table, a
// CTE's lines in the model's own file, and where each column comes from. Pure functions: the panes only lay
// them out.
import type { SqlGraphView } from '../types'
import { clusterCells, clusters } from './query-wide'

/** How a warehouse folds the case of an unquoted name: Snowflake to upper, Postgres to lower; null for any other, which is read case-insensitively. */
export type Fold = 'upper' | 'lower' | null

/** A name part as the warehouse reads it: a quoted part is exact where the warehouse folds, an unquoted one is folded; with no fold every part is lowercased. */
export const nameKey = (part: string, quoted: boolean, fold: Fold) => (quoted && fold ? part : fold === 'upper' ? part.toUpperCase() : part.toLowerCase())

// The most of a node's SQL the panes draw; a larger statement is cut, and says so.
const SQL_LIMIT = 20_000

/** Text from the repo or the CLI drawn as one line of plain characters: escape sequences and control characters out. */
export function plain(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, ' ')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
}

/** The first SQL_LIMIT characters of `sql`, line by line as plain text. */
export const plainLines = (sql: string) => sql.slice(0, SQL_LIMIT).split('\n').map(plain).join('\n')
/** `kept` (the shown part of `sql`) with a last line that says how much was left out, when any was. */
export const cutNote = (sql: string, kept: string) => (sql.length > SQL_LIMIT ? `${kept}\n… ${sql.length - SQL_LIMIT} more characters not shown` : kept)

/** The lines of a CTE as the model file has them: control characters out and cut at the limit, but no line dropped, so the file's own line numbers still hold. */
export const sourceText = (sql: string) => cutNote(sql, plainLines(sql))

type Node = SqlGraphView['nodes'][number]

const KNOWN = ['cte', 'model', 'source', 'seed', 'snapshot']
export const CLAUSE = /^(?:(?:left|right|full|inner|cross|outer|natural|semi|anti|asof)\s+)*(?:join|group\s+by|order\s+by|where|having|qualify|union|limit|window)\b/i

/** Control characters out, as one line. */
const flat = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()

/** `text` cut to `max` terminal cells with an ellipsis; padded to it when `pad`. */
export function fit(text: string, max: number, pad = false): string {
  const one = flat(text)
  const cut = cellWidth(one) > max ? (max <= 0 ? '' : `${headCells(graphemes(one), max - 1)}…`) : one
  return pad ? cut + ' '.repeat(Math.max(0, max - cellWidth(cut))) : cut
}

/** `text` broken at spaces into rows of at most `max` terminal cells, so none of it is cut; a single word wider than `max` is cut with an ellipsis. */
export function wrapWords(text: string, max: number): string[] {
  const rows: string[] = []
  let row = ''
  for (const word of flat(text).split(' ').filter(Boolean)) {
    const next = row ? `${row} ${word}` : word
    if (row && cellWidth(next) > max) {
      rows.push(row)
      row = word
    } else row = next
  }
  if (row) rows.push(row)
  return rows.map(one => fit(one, max))
}

/** Like fit, but a cut name keeps its end: names that share a start (customer_orders, customer_payments) stay apart. */
export function fitMiddle(text: string, max: number, pad = false): string {
  const one = flat(text)
  if (cellWidth(one) <= max || max < 5) return fit(text, max, pad)
  const tail = Math.floor((max - 1) / 2)
  const chars = graphemes(one)
  const end: string[] = []
  let used = 0
  for (let i = chars.length - 1; i >= 0 && used + clusterCells(chars[i]!) <= tail; i--) {
    used += clusterCells(chars[i]!)
    end.unshift(chars[i]!)
  }
  const cut = `${headCells(chars, max - 1 - used)}…${end.join('')}`
  return pad ? cut + ' '.repeat(Math.max(0, max - cellWidth(cut))) : cut
}

/** The leading graphemes that fit `room` cells. */
function headCells(chars: readonly string[], room: number): string {
  let used = 0
  let out = ''
  for (const ch of chars) {
    if (used + clusterCells(ch) > room) break
    used += clusterCells(ch)
    out += ch
  }
  return out
}

/** How many terminal cells a string takes. */
export const cellWidth = (text: string): number => widthOf(graphemes(text))

/** Whether a node is a clause of a CTE (a join or a group by) rather than a relation or a CTE. */
const isClause = (node: Node) => !KNOWN.includes(node.type.toLowerCase()) && CLAUSE.test(node.name.trim())

/** A clause as a short note: `group by order_id`, `left join orders`. */
export function clauseNote(node: Node): string {
  const kind = node.name.trim().match(CLAUSE)![0].toLowerCase().replace(/\s+/g, ' ')
  const body = flat(node.sql || node.name).replace(CLAUSE, '').trim()
  if (/join$/.test(kind)) {
    const target = /^([\w."`]+)/.exec(body)?.[1]
    return target ? `${kind} ${target.replace(/["`]/g, '')}` : kind
  }
  // `payments.order_id, payments.status` reads `order_id, status`: the table is the CTE's own.
  const cleaned = body.replace(/\b[\w"`]+\./g, '').replace(/\s*,\s*/g, ', ')
  return cleaned ? fit(`${kind} ${cleaned}`, 36) : kind
}

export type Flow = {
  /** The nodes a person sees, in the order the flow reads: a node after everything that feeds it. */
  nodes: Node[]
  edges: [string, string][]
  /** The joins and group-bys folded into a CTE, by that CTE's id. */
  notes: Map<string, string[]>
}

/** The graph with each clause node folded into the CTE it feeds: its inputs now feed that CTE and it adds a note. */
export function foldGraph(graph: SqlGraphView, order: (graph: SqlGraphView) => Node[]): Flow {
  const byId = new Map(graph.nodes.map(node => [node.id, node]))
  const outOf = (id: string) => graph.edges.find(([from]) => from === id)?.[1]
  // A clause hosts into what it feeds, through other clauses, never into itself.
  const host = (id: string, seen = new Set<string>()): string | null => {
    const node = byId.get(id)
    if (!node || !isClause(node)) return id
    const to = outOf(id)
    if (!to || seen.has(id)) return null
    return host(to, new Set([...seen, id]))
  }
  const folded = new Set(graph.nodes.filter(node => isClause(node) && host(node.id) !== null && host(node.id) !== node.id).map(node => node.id))
  const notes = new Map<string, string[]>()
  for (const node of graph.nodes) {
    if (!folded.has(node.id)) continue
    const at = host(node.id)!
    notes.set(at, [...(notes.get(at) ?? []), clauseNote(node)])
  }
  const seen = new Set<string>()
  const edges: [string, string][] = []
  for (const [from, to] of graph.edges) {
    // A clause that feeds more than the CTE it is in: that CTE feeds the other consumer.
    if (folded.has(from)) {
      const at = host(from)!
      const other = folded.has(to) ? host(to)! : to
      const key = `${at}\u0000${other}`
      if (at !== other && !seen.has(key)) {
        seen.add(key)
        edges.push([at, other])
      }
      continue
    }
    const target = folded.has(to) ? host(to)! : to
    const key = `${from}\u0000${target}`
    if (from === target || seen.has(key)) continue
    seen.add(key)
    edges.push([from, target])
  }
  const nodes = graph.nodes.filter(node => !folded.has(node.id))
  return { nodes: order({ nodes, edges }), edges, notes }
}

/** The lanes that draw the flow, one string per node, all the same width: `●` the node, `│` a line passing, `─┘` an input joining, `─┐` an output splitting off. */
export function laneRows(nodes: readonly Node[], edges: readonly [string, string][]): Map<string, string> {
  const position = new Map(nodes.map((node, i) => [node.id, i]))
  const lanes: (string | null)[] = []
  const rows = new Map<string, string[]>()
  let width = 1
  for (const node of nodes) {
    const arriving = lanes.flatMap((to, i) => (to === node.id ? [i] : []))
    const outs = [...new Set(edges.filter(([from]) => from === node.id).map(([, to]) => to))].sort((a, b) => (position.get(a) ?? 0) - (position.get(b) ?? 0))
    let col = arriving[0]
    if (col === undefined) {
      col = lanes.indexOf(null)
      if (col < 0) col = lanes.length
    }
    while (lanes.length <= col) lanes.push(null)
    const forks: number[] = []
    for (let k = 1; k < outs.length; k++) {
      // A split lane sits right of the node, where the `─┐` that joins it can be drawn.
      let j = lanes.findIndex((to, i) => i > col && to === null && !arriving.includes(i) && !forks.includes(i))
      if (j < 0) {
        lanes.push(null)
        j = lanes.length - 1
      }
      forks.push(j)
    }
    const last = Math.max(col, ...arriving, ...forks)
    const cells: string[] = []
    for (let i = 0; i < Math.max(lanes.length, last + 1); i++) {
      const across = i > col && i < last
      const glyph = i === col ? '●' : arriving.includes(i) ? (i < last ? '┴' : '┘') : forks.includes(i) ? (i < last ? '┬' : '┐') : lanes[i] !== null && lanes[i] !== undefined ? (across ? '┼' : '│') : across ? '─' : ' '
      cells.push(glyph + (i >= col && i < last ? '─' : ' '))
    }
    rows.set(node.id, cells)
    width = Math.max(width, cells.length)
    for (const i of arriving.slice(1)) lanes[i] = null
    lanes[col] = outs[0] ?? null
    forks.forEach((j, k) => (lanes[j] = outs[k + 1] ?? null))
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop()
  }
  return new Map([...rows].map(([id, cells]) => [id, cells.join('').padEnd(width * 2).trimEnd().padEnd(width * 2)]))
}

/** A line cut at `max` characters with an ellipsis, spaces kept. */
export const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text)

export type FlowRow = { id: string; lane: string; name: string; kind: string; columns: string; reads: string }

/** The nodes as table rows: name, kind, column count, and what each reads with its folded joins and group-bys. */
export function flowRows(flow: Flow, plain: (text: string) => string): FlowRow[] {
  const lanes = laneRows(flow.nodes, flow.edges)
  const nameOf = new Map(flow.nodes.map(node => [node.id, plain(node.name)]))
  const feeds = new Set(flow.edges.map(([from]) => from))
  return flow.nodes.map(node => {
    const type = node.type.toLowerCase()
    const reads = flow.edges.filter(([, to]) => to === node.id).map(([from]) => nameOf.get(from) ?? from)
    const final = type !== 'cte' && !feeds.has(node.id)
    const kind = final ? 'final select' : type === 'cte' ? 'CTE' : plain(type).replace(/[_\s]+/g, ' ').toLowerCase()
    const notes = (flow.notes.get(node.id) ?? []).map(plain)
    return {
      id: node.id,
      lane: lanes.get(node.id) ?? '',
      name: (nameOf.get(node.id) ?? node.id).replace(/ \(final select\)$/, ''),
      kind,
      columns: node.columns.length > 0 ? String(node.columns.length) : '',
      reads: [...(reads.length ? [reads.join(', ')] : []), ...notes].join(' · '),
    }
  })
}

/** The header's summary: `2 refs · 4 CTEs · final select`. */
export function flowSummary(flow: Flow): string {
  const feeds = new Set(flow.edges.map(([from]) => from))
  // A ref is a table something reads: the select that reads nothing is the model itself.
  const refs = flow.nodes.filter(node => node.type.toLowerCase() !== 'cte' && feeds.has(node.id) && flow.edges.every(([, to]) => to !== node.id)).length
  const ctes = flow.nodes.filter(node => node.type.toLowerCase() === 'cte').length
  const finals = flow.nodes.filter(node => node.type.toLowerCase() !== 'cte' && !feeds.has(node.id)).length
  return [`${refs} ${refs === 1 ? 'ref' : 'refs'}`, `${ctes} ${ctes === 1 ? 'CTE' : 'CTEs'}`, finals > 1 ? `${finals} final selects` : 'final select'].join(' · ')
}

/** The table as lines of one width each: a marker, the lane, then name, kind, columns and reads aligned. */
export function tableLines(rows: readonly FlowRow[], selected: string | null, columns: number): { header: string; lines: { id: string; text: string }[] } {
  const lane = Math.max(0, ...rows.map(row => row.lane.length))
  let nameW = Math.min(24, Math.max(4, ...rows.map(row => row.name.length)))
  let kindW = Math.max(4, ...rows.map(row => row.kind.length))
  const colW = 4
  const room = () => columns - 2 - lane - 1 - nameW - 2 - kindW - 2 - colW - 2
  // A narrow pane gives the name and the kind up before the reads, down to a floor each.
  while (room() < 12 && nameW > 8) nameW--
  while (room() < 12 && kindW > 6) kindW--
  const readsW = Math.max(0, room())
  const line = (marker: string, laneText: string, name: string, kind: string, count: string, reads: string) =>
    clip(`${marker} ${laneText.padEnd(lane)} ${fitMiddle(name, nameW, true)}  ${fit(kind, kindW, true)}  ${count.padStart(colW)}  ${fit(reads, readsW)}`.trimEnd(), columns)
  return {
    header: line(' ', '', 'name', 'kind', 'cols', 'reads'),
    lines: rows.map(row => ({ id: row.id, text: line(row.id === selected ? '▸' : ' ', row.lane, row.name, row.kind, row.columns, row.reads) })),
  }
}

/** A bracket-quoted name as regex source, as T-SQL reads it: `[` always opens one, and `]]` is a `]` inside it. */
export const BRACKET_NAME = String.raw`\[(?:[^\]\n]|\]\])*\]`

/** Whether a dbt adapter quotes names in brackets (SQL Server, Synapse, Fabric, SQLite); for every other adapter a `[` is an array or a subscript. */
export function bracketNames(adapter: string | null | undefined): boolean {
  return ['sqlserver', 'synapse', 'fabric', 'sqlite'].includes((adapter ?? '').toLowerCase())
}

/**
 * Where the Jinja block opening at `at` (`{{` or `{%`) ends: past its closer, read through quoted strings, nested blocks and
 * dict literals (`{{ {'a': {'b': 1}} }}`), so a hook such as `post_hook="insert into {{ this }} select ..."` is one block.
 * Just past the opener when it never closes: it is then literal text. Each call reads on to the end of `sql` when the opener never closes.
 */
export function jinjaEnd(sql: string, at: number): number {
  let depth = 0
  // Open `{` of a dict literal inside the block: its `}` closes it, whether or not another `}` follows.
  let braces = 0
  let quote: string | null = null
  for (let j = at; j < sql.length; j++) {
    const ch = sql[j]!
    if (quote) {
      if (ch === '\\') j++
      else if (ch === quote) quote = null
      continue
    }
    if (braces > 0 && ch === '}') {
      braces--
      continue
    }
    const two = sql.slice(j, j + 2)
    if (two === '{{' || two === '{%') {
      depth++
      j++
    } else if (braces > 0 && two === '%}') {
      // A `%` inside a dict literal is an operator; the `}` after it closes the dict.
    } else if (two === '}}' || two === '%}') {
      j++
      if (--depth === 0) return j + 1
    } else if (depth > 0 && ch === '{') braces++
    else if (depth > 0 && (ch === "'" || ch === '"')) quote = ch
  }
  return at + 2
}

/** The source with each Jinja block and comment of `jinjaSpans` replaced by what `fill` makes of its text. */
function replaceJinja(sql: string, fill: (block: string) => string, jinja: boolean): string {
  let out = ''
  let at = 0
  for (const [start, end] of jinjaSpans(sql, jinja)) {
    out += sql.slice(at, start) + fill(sql.slice(start, end))
    at = end
  }
  return out + sql.slice(at)
}

/** The raw model source with each Jinja block and comment replaced by a space: a hook's or a macro's text is not the model's. */
export const withoutJinja = (sql: string): string => replaceJinja(sql, () => ' ', true)

/**
 * The Jinja blocks of SQL as [start, end) ranges, found with SQL read alongside: a comment or a quoted name hides
 * what it holds, and a string hides an opener that never closes (`'{{'`), but a block that closes inside a string is Jinja,
 * read as dbt renders it (`'{{ '(' }}'` is one expression whose own string holds the parenthesis).
 * `jinja` says what the text is. Raw model source (`true`) is rendered by dbt, so its Jinja is found. Compiled SQL (`false`) has
 * none left: `'{{'` and `-- {%` there are plain text, and no block is reported.
 */
export function jinjaSpans(sql: string, jinja = true): [number, number][] {
  const spans: [number, number][] = []
  if (!jinja) return spans
  const block = (at: number): number => {
    const two = sql.slice(at, at + 2)
    if (two !== '{#' && two !== '{{' && two !== '{%') return at + 1
    const comment = two === '{#' ? sql.indexOf('#}', at + 2) : -1
    return two === '{#' ? (comment < 0 ? at + 2 : comment + 2) : jinjaEnd(sql, at)
  }
  for (let i = 0; i < sql.length; ) {
    const ch = sql[i]!
    const two = sql.slice(i, i + 2)
    if (two === '--' || two === '/*') {
      const close = two === '--' ? sql.indexOf('\n', i) : sql.indexOf('*/', i + 2)
      i = close < 0 ? sql.length : two === '--' ? close : close + 2
    } else if (ch === "'" || ch === '"' || ch === '`') {
      let j = i + 1
      for (; j < sql.length; ) {
        if (sql[j] === ch) {
          if (sql[j + 1] !== ch) break
          j += 2
        } else if (ch === "'" && sql[j] === '\\') j += 2
        else {
          const end = block(j)
          if (end > j + 2) {
            spans.push([j, end])
            j = end
          } else j++
        }
      }
      i = j + 1
    } else {
      const end = block(i)
      if (end > i + 2) spans.push([i, end])
      i = Math.max(end, i + 1)
    }
  }
  return spans
}

/** The tokens that hide their text from a scan of SQL: strings, quoted names (brackets too when `brackets`), line and block comments and `$tag$ ... $tag$` bodies. Jinja is read by `jinjaSpans`, not here. */
export const blankTokens = (brackets: boolean) => new RegExp(String.raw`'(?:[^'\\]|\\[\s\S]|'')*'|"(?:[^"]|"")*"|\`[^\`]*\`${brackets ? `|${BRACKET_NAME}` : ''}|--[^\n]*|\/\*[\s\S]*?\*\/|\$(\w*)\$[\s\S]*?\$\1\$`, 'g')
const BLANK_TOKENS = { names: blankTokens(true), plain: blankTokens(false) }

/** The source with comments, string contents and jinja capture blocks blanked (Jinja is read only when `jinja`: raw model source true, compiled SQL false), line breaks and length kept, so positions match the original. A quoted name (double quotes, backticks, and brackets when `brackets` is set) keeps its letters, only its parentheses are hidden. */
export function blanked(sql: string, brackets = false, jinja = true): string {
  const blank = (m: string) => m.replace(/[^\n]/g, ' ')
  // Capture blocks (`set x`, `macro`, `call`) hold SQL of their own that is not the model's: all of it goes. The rest of the Jinja
  // (if, for, set with a value, expressions) and its comments are blanked by their own spans below, so their strings and parentheses stay out of the way.
  const noBlocks = !jinja ? sql : sql.replace(/\{%-?\s*(set\s+\w+(?:\s*\|[^%=]*)?|macro\s[^%]*|call\b[^%]*?)\s*-?%\}[\s\S]*?\{%-?\s*end(?:set|macro|call)\s*-?%\}/g, blank)
  return replaceJinja(noBlocks, blank, jinja)
    .replace((brackets ? BLANK_TOKENS.names : BLANK_TOKENS.plain), m => (m[0] === '"' || m[0] === '`' || m[0] === '[' ? m.replace(/[()]/g, c => (c === '(' ? '\uE000' : '\uE001')) : blank(m)))
}

/** A name's parts as written, each with whether it was quoted: `"a"."b".c` is a, b and c; a name in one pair of backticks (BigQuery's `project.dataset.table`) is the parts it holds. Quoted parts are given without their quotes. */
export const nameParts = (name: string): { part: string; quoted: boolean }[] =>
  [...name.matchAll(/"((?:[^"]|"")+)"|`((?:[^`]|``)+)`|\[((?:[^\]]|\]\])+)\]|([^."`[\]\s]+)/g)].flatMap(one =>
    one[2] !== undefined ? one[2].replace(/``/g, '`').split('.').map(part => ({ part, quoted: true })) : [{ part: one[1]?.replace(/""/g, '"') ?? one[3]?.replace(/\]\]/g, ']') ?? one[4]!, quoted: one[4] === undefined }],
  )

/** The tail of an operand-keyword lookbehind that SQL select-item readers share: after `time zone`, `year to`, `collate` or `escape` the next word is an operand, not an alias. */
export const OPERAND_TAIL = String.raw`(?<=\btime\s+)zone|(?<=\b(?:similar|year|month|day|hour|minute|second)\s+)to|(?<=\S\s+)(?:collate|escape)`

const escape = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export type Span = { start: number; end: number; text: string }

/** A CTE's own lines in the model file: its first and last line numbers and the text as written, outdented. */
export function cteSpan(source: string, name: string, line?: number, brackets = false, jinja = true): Span | null {
  const bare = blanked(source, brackets, jinja)
  // The name as the SQL may write it: bare, or in double quotes, backticks or brackets, each with its own escape for the quote.
  const norm = name.replace(/[()]/g, c => (c === '(' ? '\uE000' : '\uE001'))
  const written = `"(${escape(norm.replace(/"/g, '""'))})"|\`(${escape(norm.replace(/`/g, '``'))})\`|${brackets ? `\\[(${escape(norm.replace(/\]/g, ']]'))})\\]` : '(?!)()'}|(${escape(norm)})`
  const pattern = new RegExp(`(\\bwith\\s+(?:recursive\\s+)?|,\\s*)(?:${written})\\s*(?:\\([^)]*\\)\\s*)?as\\s*(?:not\\s+materialized\\s+|materialized\\s+)?\\(`, 'gi')
  // A name defined more than once (nested, or in both branches of a jinja if) cannot be told apart without its line:
  // the lines are then not shown, and the caller shows the whole SQL unhighlighted.
  const lineAt = (at: number) => bare.slice(0, at).split('\n').length
  const found: RegExpExecArray[] = []
  for (let m = pattern.exec(bare); m; m = pattern.exec(bare)) {
    // A quoted name is case-sensitive; a bare one is not.
    const exact = m[2] !== undefined ? norm.replace(/"/g, '""') : m[3] !== undefined ? norm.replace(/`/g, '``') : m[4] !== undefined ? norm.replace(/\]/g, ']]') : null
    if (exact !== null && (m[2] ?? m[3] ?? m[4]) !== exact) continue
    found.push(m)
  }
  const head = line !== undefined ? found.find(m => lineAt(m.index + m[1]!.length) === line) ?? (found.length === 1 ? found[0] : undefined) : found.length === 1 ? found[0] : undefined
  if (!head) return null
  const start = head.index + head[1]!.length
  let depth = 0
  let end = -1
  for (let i = head.index + head[0].length - 1; i < bare.length; i++) {
    if (bare[i] === '(') depth++
    else if (bare[i] === ')' && --depth === 0) {
      end = i
      break
    }
  }
  if (end < 0) return null
  const lineOf = (at: number) => source.slice(0, at).split('\n').length
  const indent = /^[ \t]*/.exec(source.slice(source.lastIndexOf('\n', start - 1) + 1, start))?.[0].length ?? 0
  const text = source
    .slice(start, end + 1)
    .split('\n')
    .map((row, i) => (i === 0 ? row : row.replace(new RegExp(`^[ \\t]{0,${indent}}`), '')))
    .join('\n')
  return { start: lineOf(start), end: lineOf(end), text }
}

/** Where a node's columns come from, one short line each: `name ← expression`, else `name ← input`, else its type. */
export function columnSources(node: Node, inputs: readonly string[], limit: number, width: number): string[] {
  // A narrow pane gives the name up before the origin, down to a floor.
  const nameW = Math.min(24, Math.max(4, ...node.columns.map(column => cellWidth(flat(column.name)))), Math.max(4, width - 14))
  const lines = node.columns.slice(0, limit).map(column => {
    const expression = column.expression ? flat(column.expression) : ''
    const same = expression && expression.toLowerCase() === column.name.toLowerCase()
    const origin = expression && !same ? expression : inputs.length === 1 ? inputs[0]! : column.datatype ? column.datatype : inputs.length ? inputs.join(', ') : ''
    const room = width - nameW - 5
    return `${fit(column.name, nameW, true)}  ${origin && room >= 2 ? `← ${fit(origin, room)}` : ''}`.trimEnd()
  })
  const more = node.columns.length - limit
  return more > 0 ? [...lines, fit(`… ${more} more ${more === 1 ? 'column' : 'columns'}`, width)] : lines
}

/** The relative path to show for a model file: from `models/` (or `snapshots/`, `analyses/`) when it is inside one, else its name. */
export function shortPath(file: string): string {
  const path = file.replace(/\\/g, '/')
  return /(?:^|\/)((?:models|snapshots|analyses)\/.+)$/.exec(path)?.[1] ?? path.slice(path.lastIndexOf('/') + 1)
}

export type SqlRow = { no: string; text: string }

const widthOf = (chars: readonly string[]) => chars.reduce((n, ch) => n + clusterCells(ch), 0)
/** Whether the characters take at most `limit` cells, counted no further than that. */
const fitsIn = (chars: readonly string[], limit: number) => {
  let n = 0
  for (const ch of chars) if ((n += clusterCells(ch)) > limit) return false
  return true
}
const graphemes = clusters

const isQuote = (ch: string) => ch === "'" || ch === '"' || ch === '`'

/** The quote a run of characters leaves open, starting from the quote already open. The last `commentLen` characters are a `--` comment and open or close nothing. */
function scanQuote(chars: readonly string[], open: string, commentLen = 0): string {
  let q = open
  for (let i = 0; i < chars.length - commentLen; i++) {
    const ch = chars[i]!
    if (q) {
      if (ch === q) q = ''
    } else if (isQuote(ch)) q = ch
  }
  return q
}

/** How many trailing characters are a `--` comment: from the first `--` outside a quoted string to the end of the line. */
function commentSuffix(chars: readonly string[], open: string): number {
  let q = open
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!
    if (q) {
      if (ch === q) q = ''
    } else if (isQuote(ch)) q = ch
    else if (ch === '-' && chars[i + 1] === '-') return chars.length - i
  }
  return 0
}

/** Each line's graphemes with a quote or dash inside a block comment (which may span lines) replaced by a letter, so only real strings and `--` comments are read as such. Same lengths as the lines. */
function maskBlockComments(lines: readonly string[]): string[][] {
  let q = ''
  let block = false
  return lines.map((line) => {
    const chars = graphemes(line)
    let lineComment = false
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i]!
      if (block) {
        if (ch === '*' && chars[i + 1] === '/') {
          block = false
          i++
        } else if (isQuote(ch) || ch === '-') chars[i] = 'x'
      } else if (lineComment) continue
      else if (q) {
        if (ch === q) q = ''
      } else if (isQuote(ch)) q = ch
      else if (ch === '-' && chars[i + 1] === '-') lineComment = true
      else if (ch === '/' && chars[i + 1] === '*') {
        block = true
        i++
      }
    }
    return chars
  })
}

/** The SQL as rows that fit `columns` terminal cells: a line number on the first row of each line, a blank gutter on its continuations, which hang two columns under the line's own indent and break after a space, comma or operator outside a quoted string. A word or string longer than the row is cut where the row ends, with nothing dropped. */
export function wrapSql(source: string, startLine: number, columns: number): { rows: SqlRow[]; wrapped: boolean } {
  const lines = source.split('\n')
  const digits = String(startLine + lines.length - 1).length
  const room = Math.max(4, columns - digits - 2)
  const rows: SqlRow[] = []
  let wrapped = false
  // A quoted string can run over several source lines: its state travels with them.
  let quote = ''
  const masked = maskBlockComments(lines)
  lines.forEach((line, index) => {
    const no = String(startLine + index).padStart(digits)
    const indent = line.match(/^\s*/)![0].length
    const hang = Math.min(indent + 2, Math.floor(room / 2))
    let rest = graphemes(line)
    // What `rest` is, as the quote scans read it: the same graphemes, minus the quotes of a block comment.
    let offset = 0
    const lex = () => masked[index]!.slice(offset, offset + rest.length)
    let commentLen = commentSuffix(lex(), quote)
    // The spaces at the end of a line are dropped, except inside a string that goes on over the next line.
    if (!scanQuote(lex(), quote, commentLen)) {
      const before = rest.length
      while (rest.length && /\s/.test(rest[rest.length - 1]!)) rest.pop()
      if (commentLen) commentLen -= before - rest.length
    }
    let first = true
    for (;;) {
      const width = first ? room : room - hang
      const pad = first ? '' : ' '.repeat(hang)
      const label = first ? no : ' '.repeat(digits)
      if (fitsIn(rest, width)) {
        quote = scanQuote(lex(), quote, commentLen)
        rows.push({ no: label, text: pad + rest.join('') })
        break
      }
      wrapped = true
      // The longest head that fits, then the last boundary inside it.
      let end = 0
      let used = 0
      while (end < rest.length) {
        const w = clusterCells(rest[end]!)
        if (used + w > width) break
        used += w
        end++
      }
      end = Math.max(end, 1)
      const lx = lex()
      let q = quote
      let cut = -1
      let cutQuote = ''
      for (let i = 0; i <= end && i < rest.length; i++) {
        const ch = rest[i]!
        const lc = lx[i]!
        const inComment = rest.length - i <= commentLen
        // The first grapheme past the row only counts when it is a space: the row then ends exactly at its edge.
        if (i === end && ch !== ' ') break
        if (q && !inComment) {
          if (lc === q) q = ''
        } else if (!q && !inComment && isQuote(lc)) q = lc
        else if (!q && i + 1 < rest.length && /[ ,(=<>+\-*/|]/.test(ch) && rest.slice(0, i + 1).join('').trim() !== '' && !(ch === ' ' && rest[i + 1] === ' ')) {
          cut = i + 1
          cutQuote = q
        }
      }
      if (cut > 0) {
        rows.push({ no: label, text: pad + rest.slice(0, cut).join('').replace(/\s+$/, '') })
        rest = rest.slice(cut)
        offset += cut
        while (rest.length && rest[0] === ' ') {
          rest.shift()
          offset++
        }
        quote = cutQuote
      } else {
        // A word that would be cut only because of the indent in front of it moves left instead.
        let lead = 0
        while (rest[lead] === ' ') lead++
        // The word runs to the next place a row may end: a space, comma, parenthesis or operator.
        let token = lead
        // Only a word that fits a row is moved, so a longer one is not read to its end.
        const reach = lead + width + 1
        if (token < rest.length && isQuote(lx[token]!)) {
          // A quoted string is one word, up to its closing quote.
          const open = lx[token++]
          while (token < rest.length && token < reach) {
            if (lx[token++] !== open) continue
            // A doubled quote is a quote inside the string, not its end.
            if (lx[token] !== open) break
            token++
          }
        } else {
          while (token < rest.length && token < reach) {
            const ch = rest[token++]!
            if (/[ ,(=<>+\-*/|]/.test(ch)) break
          }
        }
        const tokenWidth = widthOf(rest.slice(lead, token)) - (rest[token - 1] === ' ' ? 1 : 0)
        if (!quote && lead > 0 && tokenWidth <= width && lead + tokenWidth > width) {
          rest = rest.slice(lead + tokenWidth - width)
          offset += lead + tokenWidth - width
          continue
        }
        rows.push({ no: label, text: pad + rest.slice(0, end).join('') })
        rest = rest.slice(end)
        offset += end
        quote = q
      }
      first = false
      if (!rest.length) break
    }
  })
  return { rows, wrapped }
}

/** Formatted SQL for display: at most one blank line in a row, none inside a select list (from `select` to `from`), none at either end. Lines inside a quoted string that spans lines are left as they are. */
export function collapseBlankLines(sql: string): string {
  const lines = sql.split('\n')
  const masked = maskBlockComments(lines)
  const out: string[] = []
  let quote = ''
  let inSelect = false
  lines.forEach((line, i) => {
    const open = quote
    quote = scanQuote(masked[i]!, quote, commentSuffix(masked[i]!, quote))
    const blank = line.trim() === ''
    if (!blank || open) {
      if (!open) {
        if (/^\s*select\b/i.test(line)) inSelect = true
        if (/^\s*from\b/i.test(line)) inSelect = false
      }
      out.push(line)
    } else if (!inSelect && out.length > 0 && out[out.length - 1]!.trim() !== '') out.push('')
  })
  while (out.length && out[out.length - 1]!.trim() === '') out.pop()
  return out.join('\n')
}

/** The rows `from..from+size` of `total`, with `from` held inside what leaves a full window. */
export function windowOf(total: number, size: number, from: number): { from: number; to: number } {
  const start = Math.max(0, Math.min(from, Math.max(0, total - size)))
  return { from: start, to: Math.min(total, start + Math.max(0, size)) }
}

/** The window of `size` rows that keeps `selected` in view, centred where it can be. */
export function windowAround(total: number, size: number, selected: number): { from: number; to: number } {
  return windowOf(total, size, selected - Math.floor(size / 2))
}

export type PaneBudget = { nodeRows: number; columnRows: number; sqlRows: number; sqlHidden: boolean; detail: boolean; canOpen: boolean }

const SQL_FLOOR = 2
const COLUMN_MAX = 7 // plus the "… N more columns" line: at most 8 lines

/**
 * How many lines each block of the terminal pane gets so the whole pane is at most `height` lines.
 * `fixed` is what is always drawn (title, table header, footer, any notes). The node list is always drawn
 * whole, never as a window; the other blocks give way to it: the SQL shrinks to its floor first, then the
 * column block collapses to its one summary line, then the SQL is hidden behind a key (unless `sqlOpen`).
 * Only a node list too long for the height on its own makes the pane taller than `height`; the host then
 * scrolls to the focused node.
 */
export function paneBudget(input: { height: number; fixed: number; nodes: number; columns: number; reads: boolean; sqlTotal: number; hasChosen: boolean; sqlOpen?: boolean }): PaneBudget {
  const rest = Math.max(0, input.height - input.fixed) - input.nodes
  if (!input.hasChosen) return { nodeRows: input.nodes, columnRows: 0, sqlRows: 0, sqlHidden: false, detail: false, canOpen: false }
  const columnBlock = (shown: number) => (shown === 0 && !input.reads && input.columns === 0 ? 0 : 1 + (input.reads ? 1 : 0) + shown + (input.columns > shown ? 1 : 0))
  const total = Math.max(input.sqlTotal, 1)
  const floor = Math.min(total, SQL_FLOOR)
  const full = Math.min(input.columns, COLUMN_MAX)
  const sqlSpace = (columns: number) => rest - columnBlock(columns) - 2
  const give = (columns: number, space: number): PaneBudget => ({ nodeRows: input.nodes, columnRows: columns, sqlRows: Math.min(total, Math.max(space, floor)), sqlHidden: false, detail: true, canOpen: false })
  if (sqlSpace(full) >= floor) return give(full, sqlSpace(full))
  if (sqlSpace(0) >= floor) return give(0, sqlSpace(0))
  // The SQL was asked for: it takes the room the reads and column lines would have.
  if (input.sqlOpen && rest >= 3) return { nodeRows: input.nodes, columnRows: 0, sqlRows: Math.min(total, Math.max(1, rest - 2)), sqlHidden: false, detail: false, canOpen: false }
  let columns = 0
  while (columns < full && rest - columnBlock(columns + 1) >= 0) columns++
  return { nodeRows: input.nodes, columnRows: columns, sqlRows: 0, sqlHidden: true, detail: columnBlock(columns) <= rest, canOpen: rest >= 3 }
}

// SQL graph: /sql-graph lists a model's CTEs, joins and filters.
//
// The plugin calls each function below at its moment, in the order features/index.ts fixes; one with
// nothing to do stays a no-op. This feature's own hooks (its commands and panes, each under a matcher
// no other part uses) go in `register`. The events the whole plugin shares (session start and end,
// turns, Bash and file tool calls, the band) come through the other functions, since a plugin hooks
// each of those once. The status-line part is set with `setStatusPart($, 'sqlGraph', text)`.
import { atom, read, update } from 'claude-code'
import type { Args, EngineInterface, EventResult, On, RenderElement, ToolCallResult } from 'claude-code'

import type { SqlGraphState, SqlGraphView } from '../../types'
import { later, within } from '../altimate-cli'
import { localGraph } from '../sql-graph-source'
import { mustBePlaced, openTracked } from '../usage'
import { projectLayout } from '../lineage-graph'
import type { BashCall, ContextLines, EditedFile, FileCall } from '../tool-chain'
import { collapseBlankLines, columnSources, fitMiddle, cteSpan, flowRows, flowSummary, foldGraph, paneBudget, shortPath, tableLines, windowOf, wrapSql } from '../sql-graph-view'
import { desktopTable, type Cell } from '../desktop-table'
import { appOnly } from '../dbt-mods-core'
import { emptyState, isApp, notice, paneHeader, section } from '../desktop-kit'
import type { BandUi, FeatureContext } from './index'

const PANE = 'altimate-sql-graph'
const PANE_TITLE = 'SQL graph'
const COMMAND = 'sql-graph'
// How long /sql-graph waits for the graph before it replies without it; the pane shows it when it lands.
const COMMAND_WAIT_MS = 2_000
const PANE_SIZE = { columns: 100, rows: 30 }

const stateAtom = atom({ plugin: 'altimate-code', key: 'sqlGraph' } as const, null, { shape: 'sql-graph-1' })

const EMPTY: SqlGraphState = { lastModel: null, shown: null }

// Where the SQL block's window starts: its first row, for the node and ask it belongs to. A newer ask or another node starts at the top.
type SqlScroll = { request: number; node: string; from: number }
// Where the node list's window starts, for the ask it belongs to. It moves only when the selection comes within a row of its edge, so the rows keep their places while the arrow keys walk them and the next row is always drawn.
const nodesAtom = atom({ plugin: 'altimate-code', key: 'sqlGraphNodes' } as const, null as { request: number; from: number } | null)
// How many node rows the last drawing gave the list: the focus handler needs it to move the window, and a drawing cannot write state.
let nodeRowsDrawn = 0

/** The first row of the node window after the selection moved to row `at`, from where the window started. */
export function nodesFrom(prev: number, total: number, size: number, at: number): number {
  if (size <= 0 || size >= total) return 0
  if (size < 3) return Math.max(0, Math.min(at, total - size))
  let from = prev
  if (at <= from && from > 0) from = at - 1
  else if (at >= from + size - 1 && from + size < total) from = at - size + 2
  return Math.max(0, Math.min(from, total - size))
}

/** Selects a node and moves the node window with it. */
async function choose($: EngineInterface, shown: NonNullable<SqlGraphState['shown']>, id: string) {
  const nodes = foldGraph(shown.graph!, orderNodes).nodes
  const at = nodes.findIndex(node => node.id === id)
  const kept = await read($, nodesAtom)
  // The selection first: a drawing in between would put the focus back on the node that was selected before.
  await showing($, shown.request, { selected: id, note: null })
  await update($, nodesAtom, () => ({ request: shown.request, from: nodesFrom(kept?.request === shown.request ? kept.from : 0, nodes.length, nodeRowsDrawn, Math.max(0, at)) }))
}

const scrollAtom = atom({ plugin: 'altimate-code', key: 'sqlGraphScroll' } as const, null as SqlScroll | null)
// The desktop pane has no height to measure: its SQL block shows this many lines at a time.
const DESKTOP_SQL_LINES = 20

// Folders at the top of a dbt project that hold no model, and build or package folders at any depth. A folder inside a model path keeps its name: `models/tests/orders.sql` is a model.
const NOT_MODEL_TOP = /^(macros|tests|analyses|analysis|snapshots|seeds)$/i
const NOT_MODEL_ANYWHERE = /^(target|dbt_packages|dbt_modules)$/i
// The most of a node's SQL the pane draws; a larger statement is cut, and says so.
const SQL_LIMIT = 20_000

/** Whether a dbt project's folder sits among the installed packages of an enclosing project: a default package folder at any depth, or its `packages-install-path`. */
async function insideInstalledPackages($: EngineInterface, root: string): Promise<boolean> {
  let dir = root
  for (let i = 0; i < 40; i++) {
    const cut = dir.lastIndexOf('/')
    if (cut <= 0) return false
    dir = dir.slice(0, cut)
    if (!(await $.fs.exists(`${dir}/dbt_project.yml`).catch(() => false))) continue
    const inside = root.slice(dir.length).replace(/^\/+/, '').split('/')
    if (inside.some(part => NOT_MODEL_ANYWHERE.test(part))) return true
    const yml = await $.fs.read(`${dir}/dbt_project.yml`).catch(() => '')
    const custom = /^packages-install-path:\s*['"]?([^'"#\n]+?)['"]?\s*(?:#.*)?$/m.exec(String(yml))?.[1]
    // The configured folder as a path from this project: an absolute one counts only when it is inside the project.
    const given = (custom ?? '').replace(/\\/g, '/')
    const from = `${dir.replace(/\/+$/, '')}/`
    // A drive or UNC prefix is absolute too, and never inside a POSIX project path.
    const absolute = given.startsWith('/') || /^[A-Za-z]:/.test(given)
    const relative = absolute ? (given.startsWith(from) ? given.slice(from.length) : null) : given
    const kept: string[] = []
    let outside = relative === null
    for (const part of relative === null ? [] : relative.split('/')) {
      if (part === '..') {
        // A path that climbs above the project root is outside it.
        if (kept.length === 0) outside = true
        else kept.pop()
      } else if (part && part !== '.') kept.push(part)
    }
    const own = outside ? '' : kept.join('/')
    const here = inside.join('/')
    // An enclosing project that does not hold this one among its packages leaves the outer ones to be asked.
    if (own && (here === own || here.startsWith(`${own}/`))) return true
  }
  return false
}

/** The model a SQL file holds, by its file name; null for a file outside a dbt project's model folders. */
export async function modelOf($: EngineInterface, file: string): Promise<string | null> {
  if (!/\.sql$/i.test(file)) return null
  const path = file.replace(/\\/g, '/')
  let dir = path.slice(0, path.lastIndexOf('/'))
  let root: string | null = null
  for (let i = 0; i < 40 && dir; i++) {
    if (await $.fs.exists(`${dir}/dbt_project.yml`).catch(() => false)) {
      root = dir
      break
    }
    const cut = dir.lastIndexOf('/')
    if (cut <= 0) break
    dir = dir.slice(0, cut)
  }
  // An installed package has a dbt_project.yml of its own: its models are not this project's.
  if (!root || NOT_MODEL_ANYWHERE.test(root.split('/').slice(-2, -1)[0] ?? '')) return null
  if (await insideInstalledPackages($, root)) return null
  const relative = path.slice(root.length).replace(/^\/+/, '')
  const folders = relative.split('/').slice(0, -1)
  if (folders.some(part => NOT_MODEL_ANYWHERE.test(part)) || NOT_MODEL_TOP.test(folders[0] ?? '')) return null
  const layout = projectLayout(await $.fs.read(`${root}/dbt_project.yml`).catch(() => ''))
  const inside = layout.models.some(folder => {
    const own = folder.replace(/^\.\/+/, '').replace(/^\.$/, '').replace(/\/+$/, '')
    return own === '' || relative.startsWith(`${own}/`)
  })
  return inside ? relative.slice(relative.lastIndexOf('/') + 1).replace(/\.sql$/i, '') || null : null
}

/** How many CTEs a model's SQL defines: `with a as (…), b (c) as (…)`; comments and strings are not read. */
export function cteCount(sql: string): number {
  // One pass, so a `--` inside a string and a quote inside a comment each stay where they are.
  const bare = sql.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\/|\{#[\s\S]*?#\}/g, m => (m[0] === '"' ? '"x"' : ' '))
  return [
    ...bare.matchAll(
      /(?:\bwith\s+(?:recursive\s+)?|,\s*)(?:"[^"]+"|`[^`]+`|\w+)\s*(?:\([^)]*\)\s*)?as\s*(?:not\s+materialized\s+|materialized\s+)?\(/gi,
    ),
  ].length
}

/** Text from the repo, the CLI or the backend drawn as one line of plain characters: escape sequences and control characters out. */
function plain(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, ' ')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
}

/** A node's SQL as drawn: lines kept, escape sequences and other control characters out, and cut at SQL_LIMIT. */
function sqlText(sql: string): string {
  const kept = collapseBlankLines(sql.slice(0, SQL_LIMIT).split('\n').map(plain).join('\n'))
  return sql.length > SQL_LIMIT ? `${kept}\n… ${sql.length - SQL_LIMIT} more characters not shown` : kept
}

/** The graph's nodes in dependency order: a node comes after everything that feeds it; ties keep the backend's order. */
export function orderNodes(graph: SqlGraphView): SqlGraphView['nodes'] {
  const ids = new Set(graph.nodes.map(node => node.id))
  const pending = new Map<string, number>()
  const feeds = new Map<string, string[]>()
  for (const [from, to] of graph.edges) {
    if (!ids.has(from) || !ids.has(to) || from === to) continue
    pending.set(to, (pending.get(to) ?? 0) + 1)
    feeds.set(from, [...(feeds.get(from) ?? []), to])
  }
  const done = new Set<string>()
  const ordered: SqlGraphView['nodes'] = []
  // Repeated passes in the backend's order: a cycle (which SQL cannot have) falls out as the rest, unsorted.
  while (ordered.length < graph.nodes.length) {
    const ready = graph.nodes.filter(node => !done.has(node.id) && (pending.get(node.id) ?? 0) === 0)
    const batch = ready.length ? ready : graph.nodes.filter(node => !done.has(node.id))
    for (const node of batch) {
      done.add(node.id)
      ordered.push(node)
      for (const to of feeds.get(node.id) ?? []) pending.set(to, (pending.get(to) ?? 1) - 1)
    }
    if (!ready.length) break
  }
  return ordered.length === graph.nodes.length ? ordered : graph.nodes
}

/** A node's kind in plain words: CTE, model, source; an operator such as LEFT_JOIN as "left join". */
export function kindWord(type: string): string {
  return type.toLowerCase() === 'cte' ? 'CTE' : type.replace(/[_\s]+/g, ' ').trim().toLowerCase()
}

const CLAUSE = /^(?:(?:left|right|full|inner|cross|outer)\s+)*(?:join|group\s+by|order\s+by|where|having|qualify|union|limit|window)\b/i

/** A node as the pane names it: a clause such as `GROUP BY x` by what it feeds, a final select that shares a CTE's name as "name (final select)". */
export function nodeLabel(graph: SqlGraphView, node: SqlGraphView['nodes'][number], seen: ReadonlySet<string> = new Set()): string {
  const type = node.type.toLowerCase()
  if (!['cte', 'model', 'source', 'seed', 'snapshot'].includes(type) && CLAUSE.test(node.name.trim()) && !seen.has(node.id)) {
    const kind = node.name.trim().match(CLAUSE)![0].toLowerCase().replace(/\s+/g, ' ')
    const target = graph.edges.find(([from]) => from === node.id)?.[1]
    const into = graph.nodes.find(one => one.id === target)
    return `${kind} in ${into ? nodeLabel(graph, into, new Set([...seen, node.id])) : 'the final select'}`
  }
  const twin = type !== 'cte' && !['source', 'seed', 'snapshot'].includes(type) && !graph.edges.some(([from]) => from === node.id) && graph.nodes.some(one => one.id !== node.id && one.type.toLowerCase() === 'cte' && one.name === node.name)
  return twin ? `${node.name} (final select)` : node.name
}

/** The inputs of a node: the ids with an edge into it. */
export function inputsOf(graph: SqlGraphView, id: string): string[] {
  return graph.edges.filter(([, to]) => to === id).map(([from]) => from)
}

async function merge($: EngineInterface, change: (prev: SqlGraphState) => SqlGraphState) {
  await update($, stateAtom, prev => change(prev ?? EMPTY))
}

// The ask that owns the pane. Only an answer to that ask is written, so an older ask for the same model, or one
// from before a new conversation, never replaces a newer one.
let latestRequest = 0

async function showing($: EngineInterface, request: number, change: Partial<NonNullable<SqlGraphState['shown']>>) {
  await merge($, prev => (prev.shown?.request === request ? { ...prev, shown: { ...prev.shown, ...change } } : prev))
}

/** Builds the model's graph from its compiled SQL, on this machine, and puts it, or why there is none, in the pane. */
async function load($: EngineInterface, model: string): Promise<'shown' | 'failed' | 'replaced'> {
  const request = ++latestRequest
  await merge($, prev => ({ ...prev, shown: { model, request, graph: null, loading: true, message: null, selected: null } }))
  let outcome: 'shown' | 'failed' = 'failed'
  try {
    // The model's own file, when Claude read it: it says which project and which file, and each CTE's lines there, as written.
    const last = (await read($, stateAtom))?.lastPath ?? null
    const own = last && last.replace(/\\/g, '/').split('/').pop()!.toLowerCase() === `${model}.sql`.toLowerCase() ? last : null
    const built = await localGraph($, model, own)
    if (!('graph' in built)) {
      await showing($, request, { loading: false, message: plain(built.message) })
    } else {
      const nodes = built.graph.nodes
      const graph = built.graph
      const text = own ? await $.fs.read(own).catch(() => null) : null
      const spans: Record<string, { start: number; end: number; text: string }> = {}
      if (text !== null) for (const node of nodes) if (node.type.toLowerCase() === 'cte') { const span = cteSpan(String(text), node.name); if (span) spans[node.id] = span }
      await showing($, request, { loading: false, graph, file: text !== null ? own : null, spans, showSql: false, note: null })
      outcome = 'shown'
    }
  } catch (error) {
    await showing($, request, { loading: false, message: plain(`No SQL graph for ${model}: ${String(error)}`) })
  }
  return (await read($, stateAtom))?.shown?.request === request ? outcome : 'replaced'
}

/** Adds this feature's own hooks. */
export function register(on: On, context: FeatureContext) {
  on('command.run', { command: COMMAND }, async ($, e, next) => {
    // The engine's own run goes last, whatever the answer: a command answered without it is recorded in the history without its arguments.
    try {
      const asked = e.args.trim()
      const model = asked || (await read($, stateAtom))?.lastModel || ''
      if (!model) return { text: 'Read or edit a dbt model, or run /sql-graph <model>.' }
      const shownModel = plain(model)
      try {
        mustBePlaced(await openTracked($, 'sql_graph', () => $.ui.open({ id: PANE, title: PANE_TITLE, ...PANE_SIZE, focus: true, closeOnEscape: true })))
      } catch (error) {
        return { text: plain(`Could not open the SQL graph: ${String(error)}`) }
      }
      // One backend call and one warehouse metadata read, per command, never per edit.
      const landed = await within($, COMMAND_WAIT_MS, load($, model))
      // On an app the pane shows the graph itself, so only the "opened" line is dropped.
      if (landed === 'shown' && (await appOnly($))) return {}
      if (landed === null) return { text: `The SQL graph for ${shownModel} is loading; the pane shows it when it is ready.` }
      if (landed === 'replaced') return { text: `The SQL graph for ${shownModel} was replaced by a newer /sql-graph.` }
      return { text: landed === 'shown' ? `The SQL graph for ${shownModel} is open.` : ((await read($, stateAtom))?.shown?.message ?? `No SQL graph for ${shownModel}.`) }
    } finally {
      await next(e).catch(() => undefined)
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui = $.ui.resolve(e)
    const { Box, Button, Text } = ui
    // Per render: the desktop's text is proportional, so its table is drawn on the monospaced cell.
    const Code = 'Code' in ui ? (ui as any).Code : null
    const shown = (await read($, stateAtom))?.shown
    if (isApp(e)) return desktopPane($, { Box, Button, Text, Code }, shown ?? null, await read($, scrollAtom))
    if (!shown) {
      return (
        <Box key="sql-graph" flexDirection="column">
          <Text key="title" bold>SQL graph</Text>
          <Text key="hint" dimColor>Run /sql-graph &lt;model&gt;.</Text>
        </Box>
      )
    }
    if (shown.loading) {
      return (
        <Box key="sql-graph" flexDirection="column">
          <Text key="title" bold>{`SQL graph · ${plain(shown.model)}`}</Text>
          <Text key="hint" dimColor>{`Building the SQL graph for ${plain(shown.model)}…`}</Text>
        </Box>
      )
    }
    if (!shown.graph) {
      return (
        <Box key="sql-graph" flexDirection="column">
          <Text key="title" bold>{`SQL graph · ${plain(shown.model)}`}</Text>
          <Text key="hint" dimColor>{plain(shown.message ?? `No SQL graph for ${shown.model}.`)}</Text>
          {retryButton($, { Box, Button }, shown)}
        </Box>
      )
    }
    const scroll = await read($, scrollAtom)
    const height = Number((e as any).props?.scroll?.bodyRows) || PANE_SIZE.rows
    const kept = await read($, nodesAtom)
    return terminalPane($, { Box, Button, Text, Code }, shown, Number((e as any).props?.bodyColumns) || 80, height, scroll, kept?.request === shown.request ? kept.from : 0)
  })

  // The arrow keys move the focus ring over the rows: the row it lands on is the selected one.
  on('ui.focus', { requestId: PANE }, async ($, e, next) => {
    const element = (e as { element?: string; key?: string }).element ?? (e as { key?: string }).key
    const id = typeof element === 'string' && element.startsWith('node-') ? element.slice('node-'.length) : null
    const shown = id === null ? null : (await read($, stateAtom))?.shown
    if (id !== null && shown && shown.selected !== id && shown.graph?.nodes.some(node => node.id === id)) await choose($, shown, id)
    return next(e)
  })
}

/** The press that asks again. */
function retryButton($: EngineInterface, ui: { Box: any; Button: any }, shown: NonNullable<SqlGraphState['shown']>) {
  const { Box, Button } = ui
  return (
    <Box key="sql-graph-retry-row" flexDirection="row" columnGap={1} flexWrap="wrap">
      <Button key="sql-graph-retry" variant="secondary" label="Retry" onPress={() => later($, async () => void (await load($, shown.model)))} />
    </Box>
  )
}

/** Shown when the local reader met SQL it cannot read with confidence. */
const INCOMPLETE = 'Some parts of this SQL could not be read; the graph may be incomplete'

/** The model's file name for the header, else the model. */
const fileName = (shown: NonNullable<SqlGraphState['shown']>) => (shown.file ? shortPath(shown.file).split('/').pop()! : `${plain(shown.model)}.sql`)

/** The terminal pane: the flow and its table, the chosen node's columns, and its SQL in a window; the whole pane never exceeds `height` lines, and the keys that work sit in the footer. */
function terminalPane($: EngineInterface, ui: { Box: any; Button: any; Text: any; Code: any }, shown: NonNullable<SqlGraphState['shown']>, columns: number, height: number, scroll: SqlScroll | null, nodeFrom: number) {
  const { Box, Button, Text, Code } = ui
  const graph = shown.graph!
  const flow = foldGraph(graph, orderNodes)
  const rows = flowRows(graph, flow, plain)
  const chosen = flow.nodes.find(node => node.id === shown.selected) ?? flow.nodes.find(node => node.type.toLowerCase() === 'cte') ?? flow.nodes[0]
  const table = tableLines(rows, chosen?.id ?? null, columns)
  const nameOf = new Map(flow.nodes.map(node => [node.id, plain(node.name)]))
  const kind = chosen ? rows.find(row => row.id === chosen.id)?.kind ?? '' : ''
  const span = chosen ? (shown.spans && Object.prototype.hasOwnProperty.call(shown.spans, chosen.id) ? shown.spans[chosen.id] : undefined) : undefined
  const sql = chosen ? (span ? span.text : chosen.sql ? sqlText(chosen.sql) : '') : ''
  const lines = sql.split('\n')
  const wrappedSql = wrapSql(sql, span ? span.start : 1, columns)
  const sqlRows = wrappedSql.rows
  const inputs = chosen ? flow.edges.filter(([, to]) => to === chosen.id).map(([from]) => nameOf.get(from) ?? from) : []
  const fullReads = chosen ? rows.find(row => row.id === chosen.id)?.reads ?? '' : ''
  const unit = sqlRows.length === lines.length ? 'lines' : 'rows'
  // Title, table header, and a footer that may wrap to two lines are always drawn; so are the notes when there are any.
  const fixed = 2 + 3 + (graph.incomplete ? 1 : 0) + (shown.note ? 1 : 0)
  const budget = paneBudget({ height, fixed, nodes: table.lines.length, columns: chosen?.columns.length ?? 0, reads: !!fullReads, sqlTotal: sqlRows.length, hasChosen: !!chosen })
  const selectedAt = Math.max(0, table.lines.findIndex(row => row.id === chosen?.id))
  nodeRowsDrawn = budget.nodeRows
  const nodeWindow = windowOf(table.lines.length, budget.nodeRows, nodesFrom(nodeFrom, table.lines.length, budget.nodeRows, selectedAt))
  const sources = chosen ? columnSources(chosen, inputs, budget.columnRows, columns - 4) : []
  const mine = chosen && scroll?.request === shown.request && scroll.node === chosen.id ? scroll.from : 0
  const sqlWindow = windowOf(sqlRows.length, budget.sqlRows, mine)
  const clipped = sqlRows.length > budget.sqlRows
  const step = Math.max(1, Math.floor(budget.sqlRows / 2))
  const scrollTo = (from: number) => later($, () => update($, scrollAtom, () => ({ request: shown.request, node: chosen!.id, from: windowOf(sqlRows.length, budget.sqlRows, from).from })))
  const what = kind === 'CTE' ? 'this CTE' : 'this node'
  const select = (id: string) => later($, () => choose($, shown, id))
  const copy = (press: any) =>
    later($, async () => {
      const result = await $.ui.copy({ text: sql || chosen!.name, surface: press?.surface })
      await showing($, shown.request, { note: result.isCopied ? `Copied ${plain(chosen!.name)} (${lines.length} ${lines.length === 1 ? 'line' : 'lines'}) to the clipboard.` : `Could not copy: ${result.reason}.` })
    })
  const ask = () =>
    later($, async () => {
      const where = span && shown.file ? ` (lines ${span.start}-${span.end} of ${shortPath(shown.file)})` : ''
      await $.prompt.submit({ text: `In the dbt model ${plain(shown.model)}, look at ${kind === 'CTE' ? 'the CTE' : 'the node'} \`${plain(chosen!.name)}\`${where}:\n\n\`\`\`sql\n${sql || '(no SQL)'}\n\`\`\`\n\nWhat does it do, and can it be simpler or faster?` })
      await showing($, shown.request, { note: `Asked Claude about ${plain(chosen!.name)}.` })
    })
  const lineRange = span ? ` · lines ${span.start}-${span.end} of ${shown.file ? shortPath(shown.file) : ''}` : sql ? ' · formatted SQL' : ''
  const where = clipped ? ` · ${unit} ${sqlWindow.from + 1}–${sqlWindow.to} of ${sqlRows.length}` : ''
  const nodesNote = table.lines.length > budget.nodeRows ? ` · nodes ${nodeWindow.from + 1}–${nodeWindow.to} of ${table.lines.length}` : ''
  return (
    <Box key="sql-graph" flexDirection="column">
      <Text key="title" bold>{fitMiddle(`${fileName(shown)} · ${flowSummary(flow)}${nodesNote}`, columns)}</Text>
      <Text key="head" dimColor>{table.header}</Text>
      {table.lines.slice(nodeWindow.from, nodeWindow.to).map(row => {
        const selected = row.id === chosen?.id
        return (
          <Button key={`node-${row.id}`} plain autoFocus={selected ? true : undefined} onPress={() => select(row.id)}>
            <Text inverse={selected} bold={selected}>{row.text}</Text>
          </Button>
        )
      })}
      {chosen && (fullReads || sources.length > 0) ? (
        <Box key="detail" flexDirection="column" marginTop={1}>
          {fullReads && <Text key="reads" dimColor>{fitMiddle(`reads: ${fullReads}`, columns)}</Text>}
          {sources.map((line, i) => <Text key={`col-${i}`} dimColor={line.startsWith('…')}>{line}</Text>)}
        </Box>
      ) : null}
      {chosen ? (
        <Box key="sql" flexDirection="column" marginTop={1}>
          <Text key="sql-head" bold>{fitMiddle(`${plain(chosen.name)} · ${kind}${lineRange}${where}`, columns)}</Text>
          {sql === '' ? <Text key="sql-text">(no SQL)</Text> : !clipped && !wrappedSql.wrapped && Code ? (
            <Code key="sql-code" source={sql} language="sql" startLine={span ? span.start : 1} wrap="wrap" />
          ) : (
            <Box key="sql-rows" flexDirection="column">
              {sqlRows.slice(sqlWindow.from, sqlWindow.to).map((row, i) => <Text key={`sql-row-${i}`}><Text dimColor>{`${row.no}  `}</Text>{row.text}</Text>)}
            </Box>
          )}
        </Box>
      ) : null}
      {graph.incomplete ? <Text key="incomplete" dimColor>{fitMiddle(INCOMPLETE, columns)}</Text> : null}
      {shown.note ? <Text key="note" color="success">{fitMiddle(shown.note, columns)}</Text> : null}
      <Box key="footer" marginTop={1} flexDirection="row" flexWrap="wrap" columnGap={1}>
        <Text dimColor>{`esc close · ↑↓ nodes${clipped ? ' ·' : ''}`}</Text>
        {clipped && sqlWindow.from > 0 ? <Button key="sql-up" plain hotkey="p" label={`SQL ${unit} up`} onPress={() => scrollTo(sqlWindow.from - step)} /> : null}
        {clipped && sqlWindow.to < sqlRows.length ? <Button key="sql-down" plain hotkey="n" label={`SQL ${unit} down`} onPress={() => scrollTo(sqlWindow.from + step)} /> : null}
        <Text dimColor>·</Text>
        {chosen ? <Button key="copy" plain hotkey="c" label="copy" onPress={copy} /> : null}
        {chosen ? <Text dimColor>·</Text> : null}
        {chosen ? <Button key="ask" plain hotkey="a" label={`ask Claude about ${what}`} onPress={ask} /> : null}
      </Box>
    </Box>
  )
}

/** The pane on an app: the model's nodes as a table, the chosen one's SQL as code. */
async function desktopPane($: EngineInterface, ui: { Box: any; Button: any; Text: any; Code: any }, shown: NonNullable<SqlGraphState['shown']> | null, scroll: SqlScroll | null) {
  const { Box, Button, Text, Code } = ui
  if (!shown) {
    return (
      <Box key="sql-graph" flexDirection="column">
        {paneHeader({ Box, Text }, { key: 'sql-graph-header', title: PANE_TITLE })}
        {emptyState({ Box, Text }, { key: 'sql-graph-empty', title: 'No model selected', body: 'Open or mention a dbt model, and ask Claude to graph its SQL.' })}
      </Box>
    )
  }
  const model = plain(shown.model)
  if (shown.loading) {
    return (
      <Box key="sql-graph" flexDirection="column">
        {paneHeader({ Box, Text }, { key: 'sql-graph-header', title: PANE_TITLE, subtitle: model, status: { text: 'Reading the model and its CTEs…', tone: 'neutral' } })}
      </Box>
    )
  }
  if (!shown.graph) {
    return (
      <Box key="sql-graph" flexDirection="column">
        {paneHeader({ Box, Text }, { key: 'sql-graph-header', title: PANE_TITLE, subtitle: model })}
        {notice({ Box, Text }, {
          key: 'sql-graph-error',
          tone: 'error',
          text: `Couldn't read the SQL for ${model}`,
          action: <Button key="sql-graph-retry" variant="secondary" label="Try again" onPress={() => later($, async () => void (await load($, shown.model)))} />,
        })}
        <Text dimColor>{plain(shown.message ?? `No SQL graph for ${shown.model}.`)}</Text>
      </Box>
    )
  }
  const graph = shown.graph
  const nodes = orderNodes(graph)
  const chosen = nodes.find(node => node.id === shown.selected)
  const nameOf = new Map(nodes.map(node => [node.id, nodeLabel(graph, node)]))
  const ctes = nodes.filter(node => node.type === 'cte').length
  // The final select is what nothing else reads.
  const consumed = new Set(graph.edges.map(([from]) => from))
  const finals = nodes.filter(node => node.type !== 'cte' && !consumed.has(node.id)).length
  const select = (id: string) => later($, () => showing($, shown.request, { selected: id }))
  // The SQL is its own window of DESKTOP_SQL_LINES lines: a long statement does not make the pane taller than the node list needs.
  const sqlLines = chosen?.sql ? sqlText(chosen.sql).split('\n') : []
  const sqlClipped = sqlLines.length > DESKTOP_SQL_LINES
  const sqlWindow = windowOf(sqlLines.length, DESKTOP_SQL_LINES, chosen && scroll?.request === shown.request && scroll.node === chosen.id ? scroll.from : 0)
  const visibleSql = sqlClipped ? sqlLines.slice(sqlWindow.from, sqlWindow.to).join('\n') : sqlLines.join('\n')
  const scrollSql = (from: number) => later($, () => update($, scrollAtom, () => ({ request: shown.request, node: chosen!.id, from: windowOf(sqlLines.length, DESKTOP_SQL_LINES, from).from })))
  return (
    <Box key="sql-graph" flexDirection="column">
      {paneHeader({ Box, Text }, { key: 'sql-graph-header', title: PANE_TITLE, subtitle: model, status: { text: `${ctes} ${ctes === 1 ? 'CTE' : 'CTEs'} · ${finals} final select${finals === 1 ? '' : 's'}`, tone: 'neutral' } })}
      {section({ Box, Text }, {
        key: 'sql-graph-nodes',
        title: 'CTEs',
        count: nodes.length,
        children: desktopTable(
          { Box, Text },
          {
            key: 'sql-graph-table',
            headers: ['CTE', 'Type', 'Columns', 'Reads from'],
            max: [30, 14, 8, 50],
            rows: nodes.map(node => {
              const from = inputsOf(graph, node.id).map(id => nameOf.get(id) ?? id)
              const label = `${node.id === shown.selected ? '▸ ' : ''}${plain(nodeLabel(graph, node))}`
              return [{ node: <Button key={`node-${node.id}`} plain label={label} onPress={() => select(node.id)} />, text: label }, plain(node.type), String(node.columns.length), from.map(plain).join(', ')] as Cell[]
            }),
          },
        ),
      })}
      {section({ Box, Text }, {
        key: 'sql-graph-sql',
        title: chosen ? `SQL · ${plain(nodeLabel(graph, chosen))}${sqlClipped ? ` · lines ${sqlWindow.from + 1}–${sqlWindow.to} of ${sqlLines.length}` : ''}` : 'SQL',
        children: chosen ? (
          <Box key="sql-window" flexDirection="column">
            {sqlClipped ? (
              <Box key="sql-scroll" flexDirection="row" columnGap={1}>
                {sqlWindow.from > 0 ? <Button key="sql-up" plain label="Earlier lines" onPress={() => scrollSql(sqlWindow.from - DESKTOP_SQL_LINES / 2)} /> : null}
                {sqlWindow.to < sqlLines.length ? <Button key="sql-down" plain label="Later lines" onPress={() => scrollSql(sqlWindow.from + DESKTOP_SQL_LINES / 2)} /> : null}
              </Box>
            ) : null}
            {chosen.sql && Code ? <Code key="text" source={visibleSql} language="sql" /> : <Text key="text">{chosen.sql ? visibleSql : '(no SQL)'}</Text>}
          </Box>
        ) : <Text dimColor>Select a CTE to see its SQL.</Text>,
      })}
      {graph.incomplete ? <Text key="incomplete" dimColor>{INCOMPLETE}</Text> : null}
    </Box>
  )
}

/** After the session started: the place to register commands. */
export async function sessionStart($: EngineInterface, e: Args<'session.start'>) {
  await update($, stateAtom, () => EMPTY)
  await $.command.register({
    name: COMMAND,
    description: "Show a dbt model's CTEs, joins and filters as a graph beside the chat",
    argumentHint: '[model]',
  })
}

/** Also called for a subagent's turns, which carry `e.agentId`. */
export async function turnStart($: EngineInterface, e: Args<'turn.start'>) {}

/** After the turn's answer; `out` is what the turn ended with. Also called for a subagent's turns (`e.agentId`). */
export async function turnComplete($: EngineInterface, e: Args<'turn.complete'>, out: EventResult<'turn.complete'>) {}

export async function sessionEnd($: EngineInterface, e: Args<'session.end'>) {
  await update($, stateAtom, () => EMPTY)
}

/** This feature's line in the band, under the lineage line; null when there is nothing to say. */
export async function bandLine($: EngineInterface, ui: BandUi): Promise<RenderElement | null> {
  return null
}

/** The command to run in place of `e.command`; null keeps it. */
export async function bashRewrite($: EngineInterface, e: BashCall): Promise<string | null> {
  return null
}

/**
 * `{ deny }` refuses the Bash call; null lets it run. A gate that throws is logged and the call runs:
 * a gate that must hold the call when its own check fails catches that failure and returns `{ deny }`.
 */
export async function bashGate($: EngineInterface, e: BashCall): Promise<{ deny: string } | null> {
  return null
}

export async function bashAfter($: EngineInterface, e: BashCall, result: ToolCallResult): Promise<ContextLines> {}

/** `file.before` holds the text from before the edit only when `editReadsBefore` is true. */
export async function editAfter($: EngineInterface, e: FileCall, result: ToolCallResult, file: EditedFile): Promise<ContextLines> {
  if (!(await modelOf($, file.path))) return
  const sql = await $.fs.read(file.path).catch(() => null)
  const count = sql === null ? 0 : cteCount(sql)
  // One line; the backend is asked only when the person runs /sql-graph.
  if (count > 0) return [`${count} ${count === 1 ? 'CTE' : 'CTEs'} · /sql-graph`]
}

/** The model Claude last read or edited is the one /sql-graph shows without a name. */
export async function readOrEditAfter($: EngineInterface, e: FileCall, result: ToolCallResult, file: { path: string }): Promise<ContextLines> {
  const model = await modelOf($, file.path)
  if (model) await merge($, prev => (prev.lastModel === model && prev.lastPath === file.path ? prev : { ...prev, lastModel: model, lastPath: file.path }))
}

/** Whether `editAfter` needs the file's text from before the edit (one extra read per edit). */
export const editReadsBefore = false

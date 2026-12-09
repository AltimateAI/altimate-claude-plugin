// The helpers of lineage that take no engine and register nothing; the rest is in integrations.tsx.
import type { ColumnLineage, ColumnReachView, ImpactView, LineageFocus, LineageGraph } from '../types'
import { parseJson, textOf } from './altimate-cli'
import type { Tone } from './desktop-kit'
import { type ColumnAnswer, mayCarryGroups } from './impact-report'
import { columnsFromMetadata, packageOf, parseDbtLineage, type Segment } from './lineage-graph'
import type { Layered, ViewKind } from './lineage-layout'
import type { PaneSpec } from './pane-size'

export const LINEAGE_PANE = 'altimate-lineage'

export const LINEAGE_PANE_TITLE = 'Altimate lineage'

export const LINEAGE_COMMAND = 'lineage'

export const DBT_LINEAGE = /__dbt_lineage$/

export const WAREHOUSE_TOOL = /^mcp__(.+)__((?:databricks_)?table_lineage)$/

// $.fs.read refuses files over 4 MiB; bigger manifests are read through altimate-code's tools.
export const LINEAGE_MAX_MANIFEST_BYTES = 4 * 1024 * 1024

// How long an edit waits for the column reach before it goes ahead without it.
export const HOLD_MS = 5_000

// The whole lookup (project, manifest, columns) before an edit runs; the edit waits no longer.
export const HOLD_TOTAL_MS = 8_500

export const LINEAGE_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit'])

// How long /lineage waits for its lookup before it replies without the answer.
export const LINEAGE_COMMAND_WAIT_MS = 2_000

// Claude Code's fullscreen layout docks a pane beside the chat from this width.
export const DOCK_COLUMNS = 110

// The most columns one edit's impact check traces.
export const MAX_EDIT_COLUMNS = 3

// How long an edit waits for its model's own columns from the CLI, and the time it keeps for the reach after.
export const EDIT_COLUMNS_MS = 3_000

export const REACH_RESERVE_MS = 2_500

// A seed or a source has no columns to trace: the tool's 'not found in manifest' reply is no warning for a model the walk reached.
export const colNote = (columns: { note?: string | null } | null | undefined, node: { type?: string } | null | undefined): string | null =>
  columns?.note && !(/not found in manifest/i.test(columns.note) && (node?.type === 'seed' || node?.type === 'source')) ? columns.note : null

/** A model the graph lacks, or one only a ref() names: no manifest entry and no SQL file stand behind it. */
export const isGone = (node: { type: string; path: string | null } | undefined) => !node || (node.type === 'model' && node.path === null)

// Graphs altimate-code returned for a manifest over 4 MiB, by manifest, revision and model.
export const toolsCache = new Map<string, { graph: LineageGraph; id: string; columns: ColumnLineage | null } | null>()

export const lineageContextGiven = new Set<string>()

export const VIEWS: (ViewKind | 'list')[] = ['graph', 'ends', 'folders', 'list']

export const VIEW_TITLE: Record<ViewKind | 'list', string> = { graph: 'GRAPH', ends: 'SOURCES AND SELECTED', folders: 'FOLDERS', list: 'LIST' }

// Narrower than this, boxes do not fit and the text lists stand in.
export const MIN_GRAPH_COLUMNS = 48

// Boxes per layer before the rest fold into "+N more"; the ] key raises it to UNFOLDED, which still bounds
// the rows a very wide layer draws.
export const BOX_CAP = 4

export const UNFOLDED = 40

// Rows asked for when the pane sits above the prompt (about four boxes high). Docked, its width is the
// widest dock, which the surface caps at 45% of the terminal; a size the person set wins.
export const PANE_SIZES: PaneSpec = { rows: 34 }

// The engine's label for a column it could not classify, which is every column read from a CTE or a
// qualified table, so all of a dbt model's. It says nothing about the column, so the pane leaves it out.
export const NOT_SURE = 'Not sure'

export const LENS_COLOR: Record<string, string> = {
  Original: 'success',
  Alias: 'suggestion',
  Transformation: 'warning',
  'Non select': 'inactive',
  [NOT_SURE]: 'subtle',
}

export const SEVERITY_COLOR: Record<ImpactView['severity'], string> = {
  SAFE: 'success',
  LOW: 'suggestion',
  MEDIUM: 'warning',
  HIGH: 'error',
}

/** One focus: the model in one manifest revision. Async answers for another are dropped. */
export const sameFocus = (a: LineageFocus | null, b: LineageFocus | null) =>
  !!a && !!b && a.model === b.model && a.manifest === b.manifest && a.mtimeMs === b.mtimeMs

export const lineageDirname = (path: string) => path.replace(/[\\/][^\\/]*$/, '') || path

export const lineageRelative = (root: string, path: string) => path.slice(root.length).replace(/^[\\/]+/, '').replace(/\\/g, '/')

export const elapsed = (ms: number) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`)

export const lineageFirstLine = (text: string | undefined) => text?.split('\n').find(line => line.trim())?.trim().slice(0, 200) ?? null

// SQL files a shell command reads (`cat models/x.sql`, `sed -n 1,40p x.sql`): Claude often reads that way.
export const SQL_IN_COMMAND = /(?:^|[\s'"=])((?:\/|\.{0,2}\/)?[\w./-]+\.sql)(?=$|[\s'";|&)])/g

export function sqlFilesIn(command: string, cwd: string): string[] {
  return [...command.matchAll(SQL_IN_COMMAND)].map(match => {
    const file = match[1]!
    return file.startsWith('/') ? file : `${cwd.replace(/[\\/]+$/, '')}/${file.replace(/^\.\//, '')}`
  })
}

// Per project folder: the graph read from its SQL files when it has no manifest, kept until a refresh
// or an edit of a .sql file.
export const sqlGraphs = new Map<string, LineageGraph>()

// Work asked for again while the same work still runs (a burst of edits, a re-read) shares its answer.
export const lineageInFlight = new Map<string, Promise<any>>()

// Each model's output columns from dbt_lineage, by manifest revision and model: the pane fills it as it
// reads a model's columns, and an edit's check fills it for a model the pane never showed.
export const modelColumns = new Map<string, string[]>()

export const columnsKey = (manifest: string, mtimeMs: number, id: string) => `${manifest}\u0000${mtimeMs}\u0000${id}`

export function rememberColumns(key: string, names: string[]) {
  // A long session can see many revisions: the oldest go first.
  if (modelColumns.size >= 500) modelColumns.delete(modelColumns.keys().next().value!)
  modelColumns.set(key, names)
}

export const namesOf = (columns: ColumnLineage) => columns.columns.map(one => one.name)

export function shared<T>(key: string, work: () => Promise<T>): Promise<T> {
  const running = lineageInFlight.get(key)
  if (running) return running
  const started = work().finally(() => lineageInFlight.delete(key))
  lineageInFlight.set(key, started)
  return started
}

// The last drawing of the graph views and what it was drawn from.
// `canvas`: the graph's full width when the pane shows a window of it (0 for the views that fit).
export type Drawn = { rows: Segment[][]; hidden: number; canvas: number; folded: { up: string[]; down: string[] } }

// Graph drawings too big for a pane, by drawing and width: shown as folders without drawing them again.
export const tooBigCache = new Map<string, { elements: number; chars: number }>()

// Graph drawings wider than their pane, by drawing and width, with that width: drawn as their ends without drawing the whole graph again.
export const tooWideCache = new Map<string, number>()

// What a pane may hold, under Claude Code's limits (20,000 elements, 100,000 characters) with room for the rest of it.
// drawingSize undercounts Claude Code's elements (a 600-box graph it counted past 20,000 sizes at about 12,000 here).
export const MAX_DRAWN_ELEMENTS = 8_000

export const MAX_DRAWN_CHARS = 80_000

/** The nodes the drawing's `+N more` boxes stand for, by side. */
export const foldedOf = (view: Layered) => {
  const out = { up: [] as string[], down: [] as string[] }
  for (const box of view.layers.flat()) if (box.kind === 'more' && box.folded) out[box.node === 'more:up' ? 'up' : 'down'].push(...box.folded)
  return out
}

// Limit: a cap on files read per project; past it the graph is partial. A walk that streams would lift it.
export const MAX_SQL_FILES = 5000

/**
 * A file is that model only when its path is the model's (a macro or analysis of the same name is not) and, with `pkg`,
 * the model is the project's own: in a manifest holding another project's `models/orders.sql`, that one is not the file's.
 */
export function checkPath<T extends { graph: LineageGraph; id: string } | null>(built: T, path?: string, pkg?: string | null): T | null {
  return built && (!path || (built.graph.nodes[built.id]?.path === path && (!pkg || packageOf(built.id) === pkg))) ? built : null
}

export type FollowInput = {
  file?: string
  model?: string
  /** A folder the model belongs under, when no file names it: a shell command's working folder. */
  root?: string
  /**
   * Led by the models Claude's answer names in this turn, not by something Claude read: it does not count
   * as a read, and it does not claim the pane once a newer turn has started.
   */
  fromAnswer?: number
  column?: string | null
  columns?: ColumnLineage | null
  /** Focus the pane: /lineage and presses. */
  open?: boolean
  /** Claude's own call led here: the pane opens unfocused, once a conversation, and only failures the user can act on are shown. */
  auto?: boolean
  /** Re-read the manifest (and, unless a large manifest's cached columns stand, the column lineage) even when the model is unchanged. */
  refresh?: boolean
  /** The manifest changed under the pane: a refresh nobody asked for, so it counts as no ask, opens nothing, and gives way to any other follow that starts meanwhile. */
  reload?: boolean
  /** `model` may end in `.column`: read so only when the whole text is not itself a model (a unique_id or path has dots). */
  dottedColumn?: boolean
  /** A walk with u or d: the target may be a source or a seed, which a name or file never reaches. */
  walk?: boolean
  /** The manifest a tool call named (Claude's own dbt_lineage call): its project is the one to follow. */
  manifest?: string
}

/** The out-of-date note as one short line for the terminal; the refresh key is in the footer. */
export const terseStale = (text: string) => text.replace(/ after the manifest was written: run `dbt (compile|parse)`, then press r$/, ' since the last $1').replace(/ was removed after the manifest was written: run `dbt (compile|parse)`, then press r$/, ' was removed since the last $1')

/** Several columns' reach as one: models and dashboards that read any of them, each named once. */
export function mergeReach(reaches: ColumnReachView[]): ColumnReachView | null {
  if (reaches.length === 0) return null
  if (reaches.length === 1) return reaches[0]!
  // Keyed by unique_id where altimate-code gives one: two packages or versions may share a name.
  const key = (one: { name: string; id?: string }) => one.id ?? one.name
  const models = new Map<string, { name: string; id?: string; columns: Set<string> }>()
  for (const reach of reaches) {
    for (const one of reach.models) {
      const entry = models.get(key(one)) ?? { name: one.name, ...(one.id && { id: one.id }), columns: new Set<string>() }
      for (const col of one.columns) entry.columns.add(col)
      models.set(key(one), entry)
    }
  }
  const unique = <T,>(list: T[], by: (one: T) => string) => [...new Map(list.map(one => [by(one), one])).values()]
  const exposuresError = reaches.find(one => one.exposuresError)?.exposuresError
  return {
    model: reaches[0]!.model,
    column: reaches.map(one => one.column).join(', '),
    models: [...models.values()].map(one => ({ ...one, columns: [...one.columns] })),
    exposures: unique(reaches.flatMap(one => one.exposures), one => one),
    uncertainExposures: unique(reaches.flatMap(one => one.uncertainExposures), one => one).filter(one => !reaches.some(r => r.exposures.includes(one))),
    uncertain: unique(reaches.flatMap(one => one.uncertain), key).filter(one => !models.has(key(one))),
    untraced: unique(reaches.flatMap(one => one.untraced), key),
    truncated: reaches.some(one => one.truncated),
    ...(exposuresError && { exposuresError }),
  }
}

export type ImpactNote = { key: string; toast: string; context: string; view: ImpactView }

// Claude's context is not the place for a repo's free text at any length.
export const LINEAGE_MAX_NOTE = 4000

export const LINEAGE_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g

/** Project text as one line of at most 80 characters, JSON-quoted (ASCII only) unless it is a plain name. */
export const lineageQuoted = (text: string) => {
  const one = String(text).replace(LINEAGE_CONTROL, ' ').trim().slice(0, 80)
  // Non-ASCII is escaped, so the note's length in characters is its size in bytes.
  return /^[\w.$-]+$/.test(one) ? one : JSON.stringify(one).replace(/[\u0080-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/** At most `max` entries, then how many more. */
export const capped = (items: string[], max: number) => items.slice(0, max).join(', ') + (items.length > max ? `, ... ${items.length - max} more` : '')

export const listed = (items: string[], max = 10) => capped(items.map(lineageQuoted), max)

/** The first `max` characters of ASCII text (so `max` bytes), never ending on part of an escape (a backslash-u code, an escaped backslash or quote). */
export function lineageCut(text: string, max: number): string {
  const head = text.slice(0, max).replace(/\\u[0-9a-f]{0,3}$/, '')
  return head.match(/\\*$/)![0].length % 2 ? head.slice(0, -1) : head
}

/** dbt_lineage's answer as a ToolResult row carries it: structured content, or its text. */
export function lineageFromOutput(output: unknown): ColumnLineage | null {
  // A result the server cut for size may hold only part of the lineage: let the pane fetch it whole.
  const body = (output as any)?.structuredContent ?? output
  if ((body as any)?.truncated === true) return null
  const structured = columnsFromMetadata(body)
  if (structured) return structured
  let text = textOf(output)
  if (text.trim().startsWith('{')) {
    const json = parseJson<any>(text)
    if (json?.truncated === true) return null
    const fromJson = columnsFromMetadata(json)
    if (fromJson) return fromJson
    text = typeof json?.report === 'string' ? json.report : ''
  }
  return text.includes('Column Mappings:') ? parsedLineage(text) : null
}

/** dbt_lineage's text report as columns; null when it holds none (an error or a preview), so nothing is cached as known. */
export function parsedLineage(text: string | undefined): ColumnLineage | null {
  if (!text) return null
  const parsed = parseDbtLineage(text)
  return parsed.columns.length > 0 || parsed.edges.length > 0 ? parsed : null
}

/** How many may-carry models each reason covers, in the report's order: " (by reason: below 11, unresolved 6)". */
export function mayCarryWhy(answer: ColumnAnswer): string {
  const counts = (mayCarryGroups(answer) ?? []).map(group => `${group.reason} ${group.models.length}`)
  return counts.length ? ` (by reason: ${counts.join(', ')})` : ''
}

export type LineageUi = { Box: any; Button: any; Text: any }

/**
 * A pane note as the desktop says it: the "run X, then press r" hint becomes a short line and the command a button.
 * The notes themselves stay as they are, for the terminal and for Claude.
 */
export function desktopNote(text: string): { text: string; run: 'compile' | 'parse' | null; retry: boolean } {
  const then = /^(.*?): run `dbt (compile|parse)`, then press r$/.exec(text)
  if (then) return { text: `${then[1]}.`, run: then[2] as 'compile' | 'parse', retry: false }
  const partial = /, the first (\d+) files only\. Run `dbt parse` for columns and dashboards\.$/.exec(text)
  if (partial) return { text: `No target/manifest.json: lineage from the first ${partial[1]} SQL files only, so some models may be missing.`, run: 'parse', retry: false }
  if (/ Run `dbt parse` for columns and dashboards\.$/.test(text)) return { text: 'No target/manifest.json: lineage from the SQL files only.', run: 'parse', retry: false }
  if (/ Press r to retry\.$/.test(text)) return { text: `${text.replace(/ Press r to retry\.$/, '').replace(/: is dbt still writing it\?$/, '')}.`, run: null, retry: true }
  const failed = /^(dbt_lineage|impact_analysis) failed: (.*)$/.exec(text)
  if (failed) return { text: `${failed[1] === 'dbt_lineage' ? "Couldn't read column lineage" : "Couldn't trace the column"}: ${plainWords(failed[2]!)}`, run: null, retry: true }
  if (/^Column reach failed: /.test(text)) return { text: text.replace(/^Column reach failed: /, "Couldn't trace the column: "), run: null, retry: true }
  return { text: plainWords(text), run: null, retry: false }
}

/** Tool names read as plain words on an app. */
export const plainWords = (text: string) =>
  text
    .replace(/^Column reach needs an altimate-code build whose impact_analysis reports column_reach\.$/, 'Column reach needs a newer Altimate version.')
    .replace(/needs an altimate-code build whose dbt_lineage supports include_graph/, 'needs a newer Altimate version')
    .replace(/\bcolumn_reach\b/g, 'column reach')
    .replace(/\bdbt_lineage\b/g, 'column lineage')
    .replace(/\bimpact_analysis\b/g, 'impact analysis')
    .replace(/\baltimate-code did not answer\b/g, 'Altimate did not answer')

export const lineageSentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

export const RISK: Record<ImpactView['severity'], { text: string; tone: Tone }> = {
  SAFE: { text: 'Safe', tone: 'success' },
  LOW: { text: 'Low', tone: 'success' },
  MEDIUM: { text: 'Medium', tone: 'warning' },
  HIGH: { text: 'High', tone: 'error' },
}

export const DESKTOP_LIST_ROWS = 12
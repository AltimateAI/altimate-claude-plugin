export type ProviderId = 'github' | 'jira' | 'linear'

export type ProviderState = 'connected' | 'expired' | 'rejected' | 'detected' | 'available' | 'not_found'

export type SyncState = 'synced' | 'local' | 'pending' | 'blocked'

export type SourceKind = 'cli' | 'env' | 'mcp' | 'mcp-remote' | 'browser'

export type Provider = {
  id: ProviderId
  name: string
  state: ProviderState
  source: { kind: SourceKind; label: string } | null
  account: string | null
  syncable: boolean
  sync: SyncState
  updatedAt: string | null
  /** ISO time the access token stops working; null when it does not expire or the provider does not report it. */
  expiresAt?: string | null
  note: string | null
  /** False for a connection made by hand in the web app, which this tool does not manage. */
  managed?: boolean
  /** A credential found on this machine while the row shows a connection made by hand: it can still be connected here. */
  found?: { source: { kind: SourceKind; label: string }; account: string | null }
}

export type IntegrationsStatus = {
  workspace: { name: string; tenant: string | null; linked?: boolean; id?: number | null; signedIn?: boolean }
  providers: Provider[]
}

/** A workspace this folder can be linked to. */
export type WorkspaceChoice = { id: number; name: string }

/** The action running now, with what the pane shows while it runs. */
export type Busy = { provider: ProviderId | 'all'; label: string }

/**
 * One credential field of a provider's form, as `altimate integrations fields` reports it.
 * A secret carries no value: only whether it is set and its masked tail.
 */
export type FormField = {
  name: string
  label: string
  secret: boolean
  required: boolean
  value: string | null
  hasValue: boolean
  masked: string | null
}

export type Form = {
  provider: ProviderId
  variant: string
  variants: string[]
  fields: FormField[]
  tokenUrl: string | null
}

/** Which provider's form is open, and whether it adds credentials or updates them. */
export type Expanded = { provider: ProviderId; mode: 'connect' | 'update'; variant: string | null }

/** One node of the dbt graph, as the lineage pane draws it. */
export type GraphNode = {
  id: string
  name: string
  /** An exposure's label (a dashboard's display name); null for other nodes. */
  label: string | null
  /** dbt resource type: model, source, seed, snapshot, exposure, test, … */
  type: string
  /** Project-relative file path. */
  path: string | null
  /** The project-relative schema.yml that describes the node, when there is one. */
  yml?: string
  materialized: string | null
  /** database.schema.table, lower-cased: how the warehouse names it. */
  relation: string | null
  /** Columns documented in the manifest. */
  columns: string[]
  /** A test's column (test_metadata.kwargs.column_name or column_name); null when it has none or is not a test. */
  testColumn?: string | null
  /** The model a test is attached to (attached_node), when dbt names it. */
  testOn?: string | null
  /** A model the manifest has no compiled SQL for (a `dbt parse` manifest): column lineage can't be read for it. */
  uncompiled?: true
}

export type LineageGraph = {
  nodes: Record<string, GraphNode>
  parents: Record<string, string[]>
  children: Record<string, string[]>
  /** Set when downstream stopped at the node limit. */
  truncated?: boolean
  /** Set when upstream stopped at the node limit. */
  upTruncated?: boolean
  /** Built from a project's SQL files that stopped at the file limit. */
  partial?: boolean
  /** Set when the manifest's adapter quotes names in brackets (SQL Server, Synapse, Fabric, SQLite). */
  brackets?: boolean
}

/** One column edge from dbt_lineage: an upstream column feeding an output column. */
export type ColumnEdge = {
  source: string
  target: string
  lineageType: 'direct' | 'indirect'
  /** altimate-core's lens: Original, Alias, Transformation, Not sure, Non select. */
  lens: string
  expression: string | null
}

/** A dbt model an answer names, with the project (and manifest) it was found in. */
export type AnswerModel = { id: string; name: string; root: string; manifest?: string }

/** dbt_lineage for one model. */
export type ColumnLineage = {
  model: string
  /** The model's unique_id, when the answer gives it: a name can match models of two projects. */
  id?: string
  confidence: 'high' | 'low'
  note: string | null
  upstream: string[]
  columns: { name: string; sources: string[] }[]
  edges: ColumnEdge[]
}

/** impact_analysis' column reach: the downstream models whose SQL reads a column. */
export type ColumnReachView = {
  model: string
  column: string
  /** `id` is the model's unique_id: names repeat across packages and versions. */
  models: { name: string; id?: string; columns: string[] }[]
  exposures: string[]
  /** Dashboards on models that may read it or could not be traced. */
  uncertainExposures: string[]
  /** Models that may read it: only outside their select list, or through an ambiguous table name. */
  uncertain: { name: string; id?: string; reason: string }[]
  /** Models the lineage engine could not trace (no compiled SQL, unparseable SQL). */
  untraced: { name: string; id?: string; reason: string }[]
  truncated: boolean
  /** The dashboards could not be read: their count is a lower bound. */
  exposuresError?: string
}

/** A table_lineage edge from a SaaS MCP server: what the warehouse's query history shows. */
export type WarehouseEdge = { source: string | null; target: string | null; hop: number }

/** The model the lineage pane follows, and where its manifest is. */
export type LineageFocus = {
  model: string
  root: string
  manifest: string
  /** How the graph was read: the manifest file, or altimate-code's tools for a manifest over 4 MiB. */
  via: 'manifest' | 'tools' | 'sql'
  /** Milliseconds the graph took to read. */
  readMs: number
  /** The manifest's modification time when it was read: a recompile is a new focus. */
  mtimeMs: number
  /** When this follow ran: what the pane draws from changes with it. */
  stamp?: number
}

/** `complete` is false when the warehouse answer was paged or cut, so a missing edge proves nothing. */
export type WarehouseView = { server: string; tool: string; table: string; edges: WarehouseEdge[]; complete: boolean }

/** What the band reports after Claude edits a model. */
export type ImpactView = {
  model: string
  column: string | null
  severity: 'SAFE' | 'LOW' | 'MEDIUM' | 'HIGH'
  direct: number
  transitive: number
  tests: number
  exposures: string[]
  /** Downstream models that read the edited column; null when no column was traced. */
  readers: number | null
  /** Models that may read it or could not be traced: `readers` is then a lower bound. */
  unsettled: number
  /** Of `unsettled`, the models that may read it or could not be traced. */
  maybeReaders: number
  /** Of `exposures`, the dashboards on models that only may read it. */
  maybeExposures: number
  /** The dashboards could not be read: the count is a lower bound. */
  dashboardsUnsettled?: boolean
  /** altimate-code stopped the graph at its node limit: `transitive` is a lower bound. */
  truncated: boolean
}

/** A node a dbt run, test or build left failed: from run_results.json, or the command's text. */
export type DbtFailure = {
  id: string
  name: string
  /** model, test, seed, snapshot, or project for an error before any node ran. */
  kind: string
  status: 'error' | 'fail'
  message: string
  /** Project-relative file, when known. */
  path: string | null
  /** A failed test's failing row count. */
  failures: number | null
  /** A generic test as a person reads it, from the manifest's test metadata ("accepted_values on stg_orders.status"). */
  label?: string
  /** The model (or seed, snapshot) a failed test is attached to, when the manifest says. */
  model?: string
  /** The file of that model, when the manifest says. */
  modelPath?: string
}

/** The last failed dbt command Claude ran, offered for Explain and Fix. */
export type FailureView = {
  command: string
  root: string
  /** run, test, build, seed, snapshot or retry; a command that ran several joins them (`run+test`). */
  verb: string
  /**
   * What it ran with: every flag but the selection and display-only ones (target, vars, `--full-refresh`, …),
   * sorted by flag, a repeated flag's values in the order written (the last wins), a `--X`/`--no-X` pair
   * reduced to its effective value; then the environment set in the command (each value as a short hash,
   * never in the clear), then `cwd:<folder it ran in>`. A passing run with anything else clears nothing. A
   * command that ran several invocations with different contexts keeps each one's list, in order.
   */
  options: string[] | string[][]
  /** The failed command's --select; null when it ran the whole project. A compound command's selections are joined (`a | b`, `*` for a whole-project one). */
  select: string | null
  failures: DbtFailure[]
  at: number
}

/** What compile-and-validate found after Claude edited a model. */
export type CheckView = {
  model: string
  /** The dbt project the model is in. */
  root: string
  /** Project-relative path of the model's file. */
  file: string
  /** `partial`: not fully checked (see `reason`): its columns could not be compared, or dbt has no model for the file. */
  status: 'running' | 'ok' | 'warn' | 'error' | 'partial'
  /** What was not checked, for a `partial` check. */
  reason: string | null
  /** Whether dbt compiled and ran the model at all. */
  ran: boolean
  /** Project-relative path of the schema file that documents the model, when the manifest names one. */
  schema: string | null
  /** The project's artifact folder (absolute): edits there are dbt's output, not sources. */
  target: string
  /** The project below a package's folder that dbt ran from (`integration_tests`), relative to the package; absent when dbt ran in the project itself. */
  ranFrom?: string
  /** dbt's compile or warehouse errors. */
  errors: string[]
  /** Columns schema.yml documents that the warehouse did not return. */
  missing: string[]
  /** Columns the warehouse returned that schema.yml does not document, that the edit made (new or renamed ones). */
  undocumented: string[]
  /** Undocumented columns that were undocumented before the edit too: not the edit's gaps. */
  undocumentedBefore?: string[]
  /** Those were already said once this conversation: the band and Claude's note leave them out. */
  oldGapsSaid?: boolean
  /** Relations the model names by table that are a dbt model, seed, snapshot or source: each with the ref() or source() to use. */
  hardcoded?: { relation: string; use: string }[]
  /** Columns the warehouse returned; null when it returned no row to read them from. */
  columns: number | null
  /** Their names, in the query's order. */
  returned: string[]
  /** The columns schema.yml documents for the model. */
  documented: string[]
  ms: number
  at: number
}

/** One query's rows, as the results pane shows them. */
export type QueryResult = {
  id: string
  /** The model name, or the start of the inline SQL. */
  title: string
  root: string
  select: string | null
  inline: string | null
  /** The context flags it ran with (target, profile, vars, …), part of its identity. */
  options: string[]
  /** Claude's own dbt invocation, as the shell ran it: Re-run runs it again. Null for /dbt-show's queries. */
  argv?: string[] | null
  /** The folder Claude ran it in. */
  cwd?: string | null
  /** False when Claude's command used shell variables or an env prefix: it cannot be run again word for word. */
  replayable?: boolean
  columns: string[]
  rows: unknown[][]
  limit: number
  ms: number | null
  at: number
  error: string | null
  /** The flags the plugin added from /defer and /target to this run ("defer prod-state · target dev"); null when none. */
  flags?: string | null
  /** Who ran it first: Claude's own `dbt show`, or the person's /dbt-show. A Re-run keeps it. */
  by: 'claude' | 'you'
}

/** A query kept in the results pane's history or bookmarks, rows included (capped). */
export type SavedQuery = QueryResult & { bookmarked: boolean }

export type DoctorCheck = {
  id: 'dbt' | 'python' | 'adapter' | 'manifest' | 'packages' | 'connection'
  label: string
  status: 'ok' | 'warn' | 'fail'
  detail: string
  fix: string | null
}

/** The environment doctor's last answer for the session's dbt project. */
export type DoctorView = {
  root: string
  /** The project dbt is run in for the checks, a parse and deps: the root, or the project below it that installs it. */
  place?: string
  checks: DoctorCheck[]
  at: number
  /** Files changed after the manifest was written, newest first, when it is stale. */
  staleFiles: string[]
  /** What runs now: a parse, a connection test, the check itself. */
  busy: string | null
}

/** A column of a model's manifest entry, as Claude is told about it on Read. */
export type ModelContextColumn = { name: string; type: string | null; description: string | null; tests: string[] }

export type ModelContext = {
  id: string
  name: string
  path: string | null
  materialized: string | null
  description: string | null
  relation: string | null
  columns: ModelContextColumn[]
  tests: string[]
  parents: string[]
  children: string[]
  upstreamDepth: number
  downstreamDepth: number
  tags: string[]
}

/** How far a changed column's value reaches downstream. */
export type Reach = {
  columns: number
  models: number
  ends: number
  hops: number
  mayCarry: number
  unresolved: number
  modelLevel: number | null
  truncated: boolean
}

/** `note` says why a found column has no reach to give (models it reads were not read), in place of one. */
/** `value`: a column whose values the change alters though no select item of the model changed (an expression in a Jinja block, say). */
export type SummaryColumn = { name: string; reach: Reach | null; failed: boolean; note?: string; value?: boolean }

/** What the band shows after a task that changed models. */
export type TaskSummaryView = {
  state: 'tracing' | 'ready'
  /** `more`: changed columns past the three traced, counted only. `moreValues`: columns whose values may change past the
   * three shown, traced and in the report. */
  /** id: the model's unique_id when its name may also be another local project's (a package repo and integration_tests). */
  models: {
    name: string
    id?: string
    /** The task created this model: its band line is one line, with its column count. */
    created?: boolean
    /** How many columns the created model has. */
    columnCount?: number
    modelLevel: number | null
    columns: SummaryColumn[]
    more?: number
    moreValues?: number
  }[]
  /** Models whose SQL could not be read, across every column traced: the reach is a lower bound. */
  unresolved: number
  /** Models read in full that may pass a column on without naming it (`select *`), where no reach was traced. */
  unseen?: number
  truncated: boolean
  /** Where the report was written, once one was asked for. */
  report: string | null
  /** Tracing upstream and writing the report, after a press. */
  building?: boolean
  /** The report could not be opened: its path is shown as a link instead. */
  openFailed: boolean
}

/** What the band shows for a plan: the models it names, at the model level. */
export type PlanImpactView = {
  state: 'tracing' | 'ready'
  models: { name: string; modelLevel: number | null; tests: number | null; exposures: number | null; declared: number | null; failed: boolean }[]
  /** Models the plan names past the ones looked up. */
  more: number
}

// ---------------------------------------------------------------------------------------------------
// Runs (/runs): the dbt commands Claude ran and their results.
// Filled in by that feature alone (the feature's section of hooks/integrations.tsx); the other features never read or write it.
// ---------------------------------------------------------------------------------------------------
export type RunRow = {
  uniqueId: string
  name: string
  status: string
  executionTimeSec: number | null
  /** Cut to a few hundred characters. */
  message: string | null
}

export type RunRecord = {
  /** The artifact's invocation id; when the artifact has none, the project folder plus its completion time. */
  id: string
  /** The dbt project folder the run was read from. */
  project: string
  /** The command as Claude ran it, with the folder it ran in and a secret's value left out; what Re-run fills in. */
  commandLine: string
  /** `dbt retry` with the launcher, environment and folder flags the command had; what Re-run failed fills in. */
  retryLine: string
  /** The folder run_results.json was read from, as the command named it; absent in a run stored before it was kept. */
  folder?: string
  /** The dbt subcommand the artifact names (`build`, `run`…). */
  command: string
  elapsedSec: number | null
  completedAt: string
  /** Every node dbt reported. */
  total: number
  /** Nodes that succeeded, passed or warned. */
  passed: number
  /** Nodes that errored or failed. */
  failed: number
  /** Nodes dbt skipped. */
  skipped: number
  /** How many nodes warned, counted before the rows were cut. */
  warned?: number
  /** The run had more nodes than the rows the plugin was given, so a warning among the rest is not counted in `warned`. */
  cut?: boolean
  /** The rows kept: failures first, then the rest, at most as many as the plugin holds. */
  rows: RunRow[]
}

export interface RunsState {
  /** The session folder the runs below were recorded for. */
  root: string
  /** Newest first, at most 50 of each project: a session folder that covers several dbt projects holds up to 50 per project. */
  runs: RunRecord[]
  /** The run the pane shows in full; null for the list. */
  open: string | null
  /** The open run's selected result row, as an index into its rows with failures first; the first when absent. */
  selected?: number
  /** What the last press did (a copy), shown under the open run; absent for none. */
  note?: string | null
}

// ---------------------------------------------------------------------------------------------------
// Defer and target: the target and defer state dbt commands run with.
// Filled in by that feature alone (the feature's section of hooks/integrations.tsx); the other features never read or write it.
// ---------------------------------------------------------------------------------------------------
export interface DeferState {
  /** The dbt project the session works in; null when there is none (nothing is rewritten). */
  projectDir: string | null
  /** The project's Power User setting turns defer on and gives a usable state directory. */
  enabled: boolean
  favorState: boolean
  mode: 'local' | 'remote' | 'none'
  /** The directory passed as `--state`; null when there is none to use. */
  stateDir: string | null
  /** Why defer is configured but cannot be applied. */
  reason: string | null
  /** /defer on or off for this session; null follows the project's setting. */
  override: boolean | null
  /** The profile's default target and its output names. */
  defaultTarget: string | null
  targets: string[]
  /** /target for this session; null leaves the command's own or the profile's default. */
  target: string | null
  /** When reading the setting failed (engine clock, ms); null when it was read. */
  failedAt: number | null
}

// ---------------------------------------------------------------------------------------------------
// Raw SQL to model: the SQL being turned into a dbt model.
// Filled in by that feature alone (the feature's section of hooks/integrations.tsx); the other features never read or write it.
// ---------------------------------------------------------------------------------------------------
/** How a table of the SQL matched a model or source: every part the same, the same but for case, fewer parts written, or none. */
export type RelationMatch = 'exact' | 'case_insensitive' | 'partial' | 'none'

export interface ToModelState {
  /** The model to write. */
  name: string
  /** Where the SQL came from: a file path, or "selection". */
  source: string
  /** The folder the project keeps its models in, relative to the session's root, or whole when the project lies outside it; unset when neither the SQL's folder nor the session's root is in a dbt project. */
  modelsDir?: string
  /** One row per table; the rows that need a decision (no match, equal matches, the model itself) come first. */
  rows: {
    raw: string
    replaceWith: string
    match: RelationMatch
    candidates: { replaceWith: string; kind: string; name: string; relationName: string; match: RelationMatch }[]
  }[]
  /** altimate-code could not parse the SQL: the tables come from a scan of its text, so some may be missing or not be tables. */
  scanned?: boolean
  /** The SQL, kept so the prompt can quote it. */
  sql: string
  /** Where the work stands: the mapping Claude is working from, the model it wrote, or its compile failing. Unset is the mapping. */
  phase?: 'mapping' | 'done' | 'failed'
  /** The model file Claude wrote (as written in the Write/Edit), once it did. */
  file?: string
  /** What the written model has: its output columns and the models and sources it reads; set when it compiled. */
  created?: { columns: number | null; reads: string[]; brackets?: boolean }
  /** The first error line of a failed compile. */
  error?: string
  /** The SQL file is a file of the project (not a selection), so it is still where it was. */
  sourceKept?: boolean
  /** The person pressed "Use these": the decision is with Claude. */
  decided?: boolean
}

// ---------------------------------------------------------------------------------------------------
// Team comments: the shared docs' comments on the project's models.
// Filled in by that feature alone (the feature's section of hooks/integrations.tsx); the other features never read or write it.
// ---------------------------------------------------------------------------------------------------
/** One open comment thread on a shared docs page, as the docs_share_comments tool lists it. */
export interface CommentsThread {
  shareId: number
  shareName: string
  groupId: number
  /** The model file, relative to the dbt project folder. */
  filePath?: string
  uniqueId?: string
  column?: string
  field?: string
  /** The text the comment was made on. */
  highlight?: string
  /** 0-based lines the comment was made on, when the page stored a range. */
  range?: { start: { line: number }; end: { line: number } }
  messages: { id: number; author: string; text: string }[]
}

export interface CommentsState {
  /** The dbt project folder the threads belong to. */
  root: string | null
  project: string | null
  threads: CommentsThread[]
  loadedAt: number | null
  loading: boolean
  /** Set when the installed altimate-code has no docs_share_comments tool: what to tell the person. */
  needs: string | null
  /** Why the last load failed. */
  error: string | null
  /** Set when the last list was only part of the threads: what to tell the person. */
  partial: string | null
  /** The outcome of the last post. */
  note: string | null
  /** Reply text typed so far, by `shareId:groupId`. */
  drafts: Record<string, string>
  /** `shareId:groupId` of the thread being posted to. */
  posting: string | null
}

// ---------------------------------------------------------------------------------------------------
// Cost check: the last scan estimate and any scan allowed once.
// Filled in by that feature alone (the feature's section of hooks/integrations.tsx); the other features never read or write it.
// ---------------------------------------------------------------------------------------------------
export interface CostState {
  /** The warehouse with no estimate (not BigQuery), once the tool said so: nothing is estimated after that. */
  unsupportedAdapter: string | null
  /** The newest estimate: what was estimated, in bytes, as BigQuery's dry run gave it. */
  lastEstimate: { target: string; bytes: number; display: string } | null
  /** The command held for being over the limit, until it is allowed or a later dbt command is estimated under the limit; `bytes` is its scan's upper bound. */
  held: { command: string; target: string; bytes: number; display: string } | null
  /** /allow-scan was given for the held command: that same command runs once. */
  allowOnce: boolean
}

// ---------------------------------------------------------------------------------------------------
// Project health: the health check issues on the changed models.
// Filled in by that feature alone (the feature's section of hooks/integrations.tsx); the other features never read or write it.
// ---------------------------------------------------------------------------------------------------
/** One DataPilot insight on a model, as altimate-code's dbt_health returns it. */
export interface HealthInsight {
  uniqueId: string
  path: string
  name: string
  severity: string
  message: string
  recommendation: string
  /** The model's SQL file and its properties file, absolute; empty when the model is not the project's own. */
  file: string
  properties: string
}

export interface HealthState {
  /** `uniqueId\u0000insight name` of every insight the project had at session start; null until that run lands. */
  baseline: string[] | null
  /** Model files changed since the last check. */
  pending: string[]
  /** Every model file changed this session. */
  touched: string[]
  /** What the last check found that the baseline lacked, on the touched models. */
  issues: HealthInsight[]
  /** Why the check can't run, shown once per distinct reason. */
  problem: string | null
  running: boolean
}

// ---------------------------------------------------------------------------------------------------
// SQL graph: the edited model's SQL graph.
// Filled in by that feature alone (the feature's section of hooks/integrations.tsx); the other features never read or write it.
// ---------------------------------------------------------------------------------------------------
export interface SqlGraphState {
  /** The model Claude last read or edited, which /sql-graph shows when it is given no name. */
  lastModel: string | null
  /** The model the pane shows, with its graph once it is built from the model's compiled SQL; `request` is the ask that owns it, so an older ask's answer is dropped. */
  shown: {
    model: string
    request: number
    graph: SqlGraphView | null
    loading: boolean
    message: string | null
    selected: string | null
    /** The model's file and each CTE's lines in it (by node id), when the file was found. */
    file?: string | null
    spans?: Record<string, { start: number; end: number; text: string }>
    /** One line of feedback for the last copy or ask. */
    note?: string | null
    /** Where the compiled SQL was read when that is not the plugin's own folder; it stays while rows are selected. */
    readNote?: string | null
    /** Where the graph was built: on this machine, or by altimate-code for a manifest too large to read here. */
    source?: 'local' | 'tool'
  } | null
}

/** The SQL graph the plugin builds from a model's compiled SQL: one node per CTE, relation or select, and the edges between them (input id, then consumer id). A node's `id` is unique; its `name` is only what is shown and can repeat. */
export interface SqlGraphView {
  nodes: { id: string; name: string; type: string; nodeId?: string; sql: string; columns: { name: string; datatype?: string; expression?: string }[] }[]
  edges: [string, string][]
  /** The local reader met SQL it cannot read with confidence: the blocks shown are the ones it is sure of. */
  incomplete?: boolean
}

// ---------------------------------------------------------------------------------------------------
// Docs coverage and propagation: what the project documents.
// Filled in by that feature alone (the feature's section of hooks/integrations.tsx); the other features never read or write it.
// ---------------------------------------------------------------------------------------------------
/** A downstream column that can take a description: the lineage confirms the traced column reaches it unchanged (Original) or only renamed (Alias), or does not confirm it (Not sure), and the person decides. */
export interface DocsCandidate {
  model: string
  /** The model's unique_id: names repeat across packages and versions. */
  id?: string
  column: string
  lens: 'Original' | 'Alias' | 'Not sure'
}

/** A description to copy, and the columns that can take it: one Claude wrote or /propagate was asked about, or a copy between a column and the one it comes from. */
export interface DocsGroup {
  model: string
  /** The model's unique_id, set only when the manifest lists the model: without a node there is no id to give. */
  id?: string
  column: string
  description: string
  manifest: string
  /** The dbt project folder the model belongs to. */
  root?: string
  /** The YAML file the description was written in. */
  file: string
  candidates: DocsCandidate[]
}

/** The documentation coverage of the model whose SQL Claude last edited. */
export interface DocsCoverageView {
  model: string
  percent: number
  documented: number
  total: number
  /** Output columns without a description. */
  missing: string[]
  /** Every output column of the model. */
  columns?: string[]
  /** The project folder the model belongs to. */
  root?: string
  /** The normalized path of the SQL file whose edit this coverage was read for. */
  file?: string
  hasDescription: boolean
  /** Read from a manifest dbt wrote before the model's last edit; the next SQL edit's check reads it again. */
  stale: boolean
}

export interface DocsState {
  /** Written descriptions with candidates, oldest first. */
  groups: DocsGroup[]
  /** Candidates the person unticked in the pane, keyed `manifest|model.column>unique_id.column`. */
  skipped: string[]
  coverage: DocsCoverageView | null
}

// ---------------------------------------------------------------------------------------------------
// Profile CTEs: each CTE's row count and timing.
// Filled in by that feature alone (the feature's section of hooks/integrations.tsx); the other features never read or write it.
// ---------------------------------------------------------------------------------------------------
export type CteTier = 'hot' | 'warm' | 'cool'

export interface CteRow {
  name: string
  line: number
  /** Offset of the WITH keyword the CTE belongs to: CTEs of one WITH clause build on each other. */
  clause: number
  status: 'pending' | 'running' | 'done' | 'failed'
  /** Wall time of the count query, which holds every earlier CTE of its clause (a warehouse may skip those the CTE does not use). */
  queryMs?: number
  rows?: number
  /** The rows (by position) of the earlier CTEs of its clause it reads, when altimate-code says. */
  reads?: number[]
  /** Time this CTE adds: over the CTEs it reads where that is known, else over the one before it. */
  marginalMs?: number
  /** Its count took less than the CTEs it reads took on their own (the warehouse shared their work): own part shown as ≈0. */
  underReads?: boolean
  tier?: CteTier
  error?: string
}

export interface CteProfileState {
  model: string
  status: 'listing' | 'running' | 'stopping' | 'done' | 'stopped' | 'failed'
  rows: CteRow[]
  message?: string
  /** The model's SQL file, when the run found it. */
  file?: string
  /** Whether the project's adapter quotes names in brackets (SQL Server, Synapse, Fabric, SQLite), so the file's SQL is read that way. */
  brackets?: boolean
  /** The row the terminal pane has chosen (its clause, name and line), whether its SQL is open, and one line about the last copy or ask. */
  selected?: string
  showSql?: boolean
  note?: string | null
}

/** A warehouse's settings as the CLI listed them: each its value, or null where the CLI did not read it. */
export type WarehouseConfig = { size: string | null; type: string | null }

/** The warehouse platforms /savings can check. */
export type SavingsPlatform = 'databricks' | 'snowflake'

/** An altimate-code connection as /savings knows it: never its credentials. */
export type SavingsConnection = {
  name: string
  /** Null for a connection of any other type. */
  platform: SavingsPlatform | null
  /** The compute it runs on: a Databricks SQL warehouse id, or a Snowflake warehouse name; null when its config does not say. */
  warehouse: string | null
  /** The Snowflake account it reaches; null when its config does not say, and for anything else. */
  account: string | null
}

/** The compute a tool call runs on. */
export type SavingsWarehouseRef = {
  platform: SavingsPlatform
  warehouse: string
  /** Which Snowflake account that name is in: a name means nothing across accounts. Null on Databricks, whose ids are unique. */
  scope: string | null
}

/** One finding of a /savings run, as the pane draws it. */
export type SavingsFinding = {
  /** The check that raised it, by its id in Altimate's catalog. */
  checkId: string
  title: string
  /** `sql_warehouse`, `warehouse`, `cluster` or `job`. */
  resourceType: string
  resourceId: string
  /** Cleaned for showing. */
  resourceName: string
  /** As the workspace spells it, to recognise it in files, commands and connections. */
  matchName: string
  /** The workspace it is in; null when the check read only one. */
  workspace: string | null
  /** The workspace it is in, whether or not the check read several. */
  workspaceId: string | null
  /** Both 0 when the finding has no dollar estimate. */
  monthlyMin: number
  monthlyMax: number
  evidence: string[]
  /** The one fact a line under a tool call quotes. */
  fact: string
  /** What the resource cost a day over the window, from billing; null when the answer does not say. */
  dailyCost: number | null
  /** A warehouse's settings when it was measured, each as read or null; null for anything else. */
  config: WarehouseConfig | null
  /** The request "Draft the fix" puts in the prompt box: the change, for Claude to draft and the person to review. */
  fixRequest: string
}

/** What became of a drafted fix, as of one run. */
export type SavingsFixLine = {
  /** The fixed resource's type, as its finding gave it (`sql_warehouse`, `warehouse`, `cluster`, `job`). */
  resourceType: string
  resourceId: string
  /** The workspace the fixed resource is in; null when the answer does not say. */
  workspaceId: string | null
  resourceName: string
  /** `lower`: the change was seen and billed spend fell; amounts from different weeks, so not a measured saving. */
  state: 'measuring' | 'lower' | 'no_saving' | 'unchanged' | 'unmeasured'
  text: string
}

/** One /savings run's answer, as the pane draws it. */
export type SavingsView = {
  platform: SavingsPlatform
  /** The altimate-code connection that ran the check. */
  connection: string | null
  /** What the answer is about: the workspace host or Snowflake account, else the project it ran in. It is shown only there. */
  identity: string
  /** The Snowflake account the answer is about (its connection's name when the account is not known); null on Databricks. */
  scope: string | null
  /** How its dollars are priced: `list price`, or the account's own credit price. */
  pricing: string
  /** The SQL warehouse its queries ran on. */
  ranOn: string | null
  /** The window the check read (YYYY-MM-DD, UTC) and its length in days; `days` is derived from the ends when the CLI did not send `lookback_days`, and is absent only on reports saved before it was kept. */
  window: { start: string; end: string; days?: number }
  /**
   * What was read; `workspaces` counts the Databricks workspaces the run read warehouses, clusters or jobs from.
   * `submitted`: workloads of one-time submissions; absent in a view kept from before that check.
   */
  checked: { warehouses: number; clusters: number; jobs: number; submitted?: number; workspaces: number }
  /**
   * What did not run in full, each with the CLI's reason in brackets: a check whose system tables the connection
   * could not read, that hit the run's time limit (its query may still be running) or whose facts core refused;
   * on Snowflake also warehouses the role cannot list.
   */
  skipped: string[]
  /** What a query read only the first 10,000 of, e.g. `jobs`. */
  limited: string[]
  /** Dollars a month, each resource with a dollar estimate counted once at its largest saving. */
  total: { min: number; max: number; resources: number }
  findings: SavingsFinding[]
  /** What each flagged warehouse would cost at other sizes or as serverless. */
  whatIf: {
    resourceId: string
    resourceName: string
    /** The workspace it is in; null when the check read only one. */
    workspace: string | null
    /** The workspace it is in, whether or not the check read several; null when the answer does not say. */
    workspaceId: string | null
    currentMonthly: number
    choices: { label: string; monthlyCost: number; monthlySaving: number; fits: boolean; cores: number; coresNeeded: number }[]
  }[]
  /** Warehouses whose size or type changed since a run first flagged them, with their observed spend a month before and
   * after: billed in different weeks, so not a saving measured with the workload held constant. */
  changes: { resourceId: string; workspaceId: string | null; name: string; from: string; to: string; since: string; monthlyBefore: number; monthlyNow: number }[]
  /**
   * Every warehouse the run read, with what it cost over the window. `workspaceId` is null when the answer did not
   * say; an answer kept before it was stored has none.
   */
  inventory: { id: string; workspaceId?: string | null; name: string; type: string; size: string | null; windowCost: number | null }[]
  /** Queries the findings' evidence counted; null when none did. */
  queryCount: number | null
  /** The warehouse type those queries ran on (`CLASSIC`), when they all ran on one. */
  queriesOn: string | null
  /** The fixes drafted from earlier results, and what this run says became of them. */
  fixes: SavingsFixLine[]
}

/** A run's answer as it is kept between sessions, for seven days. */
export type SavingsKept = { savedAt: number; view: SavingsView }

declare module 'claude-code' {
  interface PluginState {
    'altimate-code': {
      status: Shaped<IntegrationsStatus | null>
      busy: Busy | null
      message: string | null
      isBandHidden: boolean
      /** Offers the person dismissed, by provider: the state, source and account each was found in. */
      dismissed: Record<string, string>
      /** The person's choice of offering newly found integrations in the band; the plugin setting applies until they choose. */
      bandOffer: boolean | null
      /** The provider whose connection details are open in the Integrations pane. */
      detailsOf: ProviderId | null
      /** Whether the Integrations pane shows the full text of its error. */
      errorDetails: boolean
      /** Whether the scans for new integrations have started in this session. */
      scansStarted: boolean
      expanded: Expanded | null
      form: Form | null
      /** Shown inside the open form: the provider's refusal or the fields still missing. */
      formMessage: string | null
      /** Workspaces offered for linking this folder; null when the picker is closed. */
      workspaces: WorkspaceChoice[] | null
      /** Non-secret text typed into the open form, by field name, saved when the form is submitted. */
      typed: Record<string, string>
      /** The model the lineage pane follows; null until Claude reads or edits one, or /lineage names one. */
      lineageFocus: Shaped<LineageFocus | null>
      /** The graph the pane draws, for the followed model's project. */
      lineageGraph: Shaped<LineageGraph | null>
      /** dbt_lineage for the followed model. */
      lineageColumns: Shaped<ColumnLineage | null>
      /** The column the pane's column box is about. */
      lineageColumn: string | null
      lineageReach: Shaped<ColumnReachView | null>
      /** Warehouse lineage from a connected SaaS MCP server's table_lineage; null when none is connected. */
      lineageWarehouse: Shaped<WarehouseView | null>
      /** Whether the upstream and downstream sections show every node. */
      lineageExpanded: { up: boolean; down: boolean }
      /** How the pane draws the graph: boxes and arrows, only its ends, folders, or the text lists. */
      lineageView: 'graph' | 'ends' | 'folders' | 'list'
      /** Whether the person picked the view: until then a graph wider than the pane is drawn as its ends. */
      isLineageViewChosen: boolean
      /** The graph canvas's first visible column; null centres it on the followed model. */
      lineagePan: number | null
      /** The dbt models Claude's last answer names, first named first. */
      lineageAnswer: AnswerModel[]
      /** Why there is no lineage to show, or what the last step reported. */
      lineageMessage: string | null
      /** The shown model's SQL file changed after the manifest was written, said so; null when it didn't. */
      lineageStale: string | null
      /** Why the pane waits undrawn on a narrow terminal, and the width it needs; null when it does not. */
      lineageNarrow: { text: string; floor: number | null } | null
      lineageLoading: boolean
      /** Compile-and-validate's answer for the last model Claude edited. */
      dbtCheck: CheckView | null
      /** The last failed dbt run, test, build, seed, snapshot or retry Claude ran; null once a passing run of the same kind, selection, project and context (or a whole-project build, or a build with the same selection) clears it or it is dismissed. A passing `dbt retry` never clears it, and neither does a run whose output shows no passing summary or cannot be split per command (piped through `tail`, headers cut off). A compound command (`run+test`) is cleared only by the same command again or a whole-project build. */
      dbtFailure: FailureView | null
      /** The environment doctor's answer for the session's dbt project. */
      dbtDoctor: DoctorView | null
      dbtFilesChanged: number
      /** Which panes have their raw dbt output open (Show details), by pane id. */
      dbtDetails: Record<string, boolean>
      /** The dbt command a pane button is running now, so the button says so instead of starting a second one. */
      dbtButtonRunning: string | null
      /** The query the results pane shows. */
      dbtResult: QueryResult | null
      /** Earlier queries and bookmarks, newest first, for the results pane. */
      dbtHistory: SavedQuery[]
      /** A /dbt-show or Re-run in flight: its label. */
      dbtResultBusy: string | null
      /** The end-of-task column impact summary the band shows; null until a task changes a model. */
      lineageTaskSummary: Shaped<TaskSummaryView | null>
      lineagePlanImpact: Shaped<PlanImpactView | null>
      isLineageSummaryHidden: boolean
      /** The status line's parts by owner, `integrations` and each feature's id (the status line section of hooks/integrations.tsx). */
      statusParts: Record<string, string>
      /** hooks/integrations.tsx, feature section: RunsState. */
      runs: Shaped<RunsState | null>
      /** hooks/integrations.tsx, feature section: DeferState. */
      defer: DeferState | null
      /** hooks/integrations.tsx, feature section: the flags /defer and /target added to Claude's last dbt command, until the next prompt; null with none. */
      deferRan: string | null
      /** hooks/integrations.tsx, feature section: ToModelState. */
      toModel: ToModelState | null
      /** hooks/integrations.tsx, feature section: CommentsState. */
      comments: Shaped<CommentsState | null>
      /** hooks/integrations.tsx, feature section: CostState. */
      cost: CostState | null
      /** hooks/integrations.tsx, feature section: HealthState. */
      health: HealthState | null
      /** hooks/integrations.tsx, feature section: SqlGraphState. */
      sqlGraph: Shaped<SqlGraphState | null>
      /** The kept /savings answers, by connection; each lasts seven days or until that connection is checked again. */
      savingsReports: Shaped<Record<string, SavingsKept>>
      /** What /savings is doing now; null when it is idle. */
      // `carryover`: left by a /clear for a check from before it that still reads the warehouse.
      savingsBusy: { label: string; detail: string; carryover?: boolean } | null
      /** Why a platform has no answer to show: the check's refusal and the step that fixes it. */
      // A refusal about no one platform (a connection name that is neither) carries none.
      savingsMessages: { platform: SavingsPlatform | null; text: string; recovery: string }[]
      /** The line above the prompt when the session touches Databricks config; null when there is none. */
      savingsBand: { text: string } | null
      /** The alternative pressed in the pane's what-if row; null when none is. */
      savingsWhatIf: { connection: string | null; workspaceId: string | null; resourceId: string; label: string } | null
      /** altimate-code's connections, in its order; null until they are read. */
      savingsConnections: SavingsConnection[] | null
      /** The compute each dbt run or build in the transcript runs on, by tool call. */
      savingsRows: Record<string, SavingsWarehouseRef>
      /** What the pane's last Share report or Altimate press did. */
      savingsShared: { text: string } | null
      /** Whether the pane shows every finding and its detail (Show all) or only the largest few; each run starts slim. */
      savingsExpanded: boolean
      /** hooks/integrations.tsx, feature section: DocsState. */
      docs: DocsState | null
      /** hooks/integrations.tsx, feature section: CteProfileState. */
      cteProfile: CteProfileState | null
      /** Which column the wide results table starts at, the row picked, and whether that row is shown as a record. */
      dbtResultView: { id: string; col: number; row: number; record: boolean }
      /** Whether the lineage pane lists every column of the shown model. */
      lineageAllColumns: boolean
      /** The walk the pane's up and down keys are making: where it began, the model it cycles around and the neighbours in drawn order. */
      lineageWalk: { origin: string; originName: string; dir: 'up' | 'down'; anchor: string; model: string; siblings: GraphNode[] } | null
      /** The SQL graph pane's scroll position within the selected node's SQL. */
      sqlGraphScroll: { request: number; node: string; from: number; open?: boolean } | null
    }
  }
}

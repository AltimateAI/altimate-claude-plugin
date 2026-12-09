// The end-of-task column impact: what a task changed in its dbt models, how far each changed column's
// value reaches, as one summary in the band, and a full offline report built when asked for. When a plan
// is put up for approval, the models it names, at the model level.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, On, RenderElement } from 'claude-code'

import type { LineageGraph, PlanImpactView, TaskSummaryView } from '../types'
import { later, runAltimate, runTool, within } from './altimate-cli'
import { usageOff } from './usage'
import { manifestFile, projectName, sharesManifest } from './package-runner'
import {
  answerOf,
  changedColumnsAll,
  columnReportData,
  type ColumnAnswer,
  type ColumnTrace,
  sameModel,
  consumersOf,
  fingerprint,
  MAX_TASK_COLUMNS,
  type ModelChange,
  modelLevelOf,
  openersFor,
  type Platform,
  planLines,
  appPlanLines,
  reportData,
  reportHtml,
  outputColumnCount,
  summaryLines,
  summaryOf,
  reachOf,
  unknownReach,
  valueCandidates,
  WINDOWS_EXPLORER,
} from './impact-report'
import { findModel, projectLayout } from './lineage-graph'
import { modelsNamed, openPane, readGraph } from './lineage'
import { projectRoot } from './bash-edits'
import { traceLog } from './trace-log'
import { isApp } from './desktop-kit'
import { dbtBusyNow, runDbtSubcommand } from './dbt-mods'

export const REPORT_COMMAND = 'lineage-report'
// Under the project's target/, which dbt already keeps out of git.
const LINEAGE_DIR = 'target/.altimate-lineage'
// A task's copy of the manifest while it runs, and the last finished task's, kept for its report. Each
// session has its own, so two sessions in one project never read each other's; a day on, they go.
export const runningManifest = (tag: string) => `.altimate-manifest-before.${tag}.json`
export const taskManifest = (tag: string) => `.altimate-task-manifest.${tag}.json`
// The copies sit in target/ itself, beside the manifest, not in LINEAGE_DIR: altimate-code takes the folder above
// a manifest's folder as the project (to read a seed's CSV header, which a `select *` from a seed needs), so a
// copy one folder deeper traced nothing through a `select *` and read as a reach of 0.
const COPY_DIR = 'target'
const COPY_GLOB = '.altimate-*manifest*.json'
const MANIFEST_COPIES_KEPT_MINUTES = '+1440'
/** This session's id as a file-name part. */
export async function sessionTag($: EngineInterface): Promise<string> {
  return String(await $.session.id().catch(() => 'session')).replace(/[^A-Za-z0-9_-]/g, '_')
}
// What a report needs of the last finished task, so one can be built after a restart too.
const TASK_FILE = 'last-task.json'
// A report on one column, asked for by name; apart from the task's, which it never replaces.
const COLUMN_REPORT = 'column-report.html'
const REPORT_USAGE = 'Usage: /lineage-report for the last task\'s report, or /lineage-report <model>.<column> (say int_orders.amount) for where one column comes from and where it goes.'
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit'])
// The most changed models one task traces; the rest are named in the log.
const MAX_MODELS = 5
// Dirty files whose text is kept at a task's start, per project.
const MAX_DIRTY = 200
// The most impact_analysis calls running at once at a task's end.
const PARALLEL = 4
// Lines the band shows before pointing at the report.
const MAX_BAND_LINES = 8

const summaryAtom = atom({ plugin: 'altimate-code', key: 'lineageTaskSummary' } as const, null, { shape: 'lineage-task-summary-1' })
const planAtom = atom({ plugin: 'altimate-code', key: 'lineagePlanImpact' } as const, null, { shape: 'lineage-plan-impact-1' })
const hiddenAtom = atom({ plugin: 'altimate-code', key: 'isLineageSummaryHidden' } as const, false)

type Layout = { models: string[] }
/** `dirty`: the text at the task's start of each file already changed then, null when it was not there; `unreadable`: files that were there but could not be read, whose text before the task is unknown. */
type GitStart = { top: string; dirty: Map<string, string | null>; unreadable: Set<string> }
type RootState = { snapshot: string | null; layout: Layout; git: GitStart | null }
// copies: the task's one copy per manifest, which a package and the project below it that installs it share.
type Task = { roots: Map<string, Promise<RootState>>; originals: Map<string, { root: string; text: string; absent?: boolean }>; copies: Map<string, Promise<string | null>> }

/** The last task that changed a model: all a report needs, frozen as the task ended. */
type Finished = {
  finishedAt: number
  changes: ModelChange[]
  /** Each project's copy of the manifest from the task's start; null when there was none. */
  manifests: Record<string, string | null>
  /** The downstream answers, once asked for; a restart loses them. */
  downs: Promise<ColumnTrace[]> | null
  /** Both directions, once a report asked for them. */
  full: Promise<ColumnTrace[]> | null
}

// The task under way: from a main-loop turn's start to its end.
let task: Task | null = null
let finished: Finished | null = null
let finishSeq = 0
/** Bumped when the drawn summary is replaced, cleared or dismissed: a compile that started before it must not publish. */
let bandGeneration = 0
/** How long the plan's impact stays over the approval dialog. */
const PLAN_TOAST_MS = 30_000
let planSeq = 0

const newTask = (): Task => ({ roots: new Map(), originals: new Map(), copies: new Map() })
const relative = (root: string, path: string) => path.slice(root.length).replace(/^[\\/]+/, '').replace(/\\/g, '/')
const dirname = (path: string) => path.replace(/[\\/][^\\/]*$/, '') || path
const modelName = (file: string) => (file.split(/[\\/]/).pop() ?? file).replace(/\.sql$/i, '')

/** Whether a project-relative path is a model's SQL. */
function isModelFile(layout: Layout, rel: string): boolean {
  if (!/\.sql$/i.test(rel)) return false
  return layout.models.some(dir => {
    const clean = dir.replace(/^\.\//, '').replace(/\/+$/, '')
    return clean === '.' || clean === '' || rel.startsWith(`${clean}/`)
  })
}

async function git($: EngineInterface, args: string[]): Promise<string | null> {
  const result = await $.process.run(['git', ...args], { timeoutMs: 10_000 }).catch(() => null)
  return result && result.exitCode === 0 ? result.stdout : null
}

/** The project's model SQL that differs from HEAD, tracked or new, as absolute paths. */
async function changedSql($: EngineInterface, top: string, root: string, layout: Layout): Promise<string[]> {
  const tracked = (await git($, ['-C', top, 'diff', '--name-only', 'HEAD'])) ?? ''
  const fresh = (await git($, ['-C', top, 'ls-files', '--others', '--exclude-standard'])) ?? ''
  const paths = [...tracked.split('\n'), ...fresh.split('\n')].map(one => one.trim()).filter(Boolean)
  return [...new Set(paths.map(one => `${top}/${one}`))].filter(abs => abs.startsWith(`${root}/`) && isModelFile(layout, relative(root, abs)))
}

/**
 * A project the task works in, once per task: the manifest copied as it stands (so the answer reads
 * the SQL from before the task, even when Claude recompiles mid-task), the model folders, and the
 * text of each model file git already sees as changed (so only this task's changes are reported).
 */
function prepareRoot($: EngineInterface, t: Task, root: string): Promise<RootState> {
  const known = t.roots.get(root)
  if (known) return known
  const work = (async (): Promise<RootState> => {
    const layout = projectLayout(await $.fs.read(`${root}/dbt_project.yml`).catch(() => ''))
    // Models only: impact_analysis does not take a snapshot as the column's model.
    const models = { models: layout.models }
    const manifest = await manifestFile($, root)
    // Copied once a task per manifest: a package and integration_tests read the same one, from the task's start.
    let copying = t.copies.get(manifest)
    if (!copying) {
      copying = (async () => {
        if (!(await $.fs.exists(manifest).catch(() => false))) return null
        // The manifest can be far over the 4 MiB a plugin reads, so it is copied, never read; beside it, so a package's
        // copy of integration_tests/target/manifest.json is read from that project too.
        const copy = `${dirname(manifest)}/${runningManifest(await sessionTag($))}`
        const copied = await $.process.run(['cp', manifest, copy], { timeoutMs: 20_000 }).catch(() => null)
        return copied?.exitCode === 0 ? copy : null
      })()
      t.copies.set(manifest, copying)
    }
    const snapshot = await copying
    const top = (await git($, ['-C', root, 'rev-parse', '--show-toplevel']))?.trim()
    let gitStart: GitStart | null = null
    if (top) {
      const dirty = new Map<string, string | null>()
      const unreadable = new Set<string>()
      for (const abs of (await changedSql($, top, root, models)).slice(0, MAX_DIRTY)) {
        const text = await $.fs.read(abs).then(String).catch(() => null)
        if (text === null && (await $.fs.exists(abs).catch(() => true))) unreadable.add(abs)
        dirty.set(abs, text)
      }
      gitStart = { top, dirty, unreadable }
    }
    return { snapshot, layout: models, git: gitStart }
  })()
  t.roots.set(root, work)
  return work
}

/** Every model file the task changed, with its text before the task and now. */
async function collectChanges($: EngineInterface, t: Task): Promise<ModelChange[]> {
  const files = new Map<string, { root: string; original: string; absent?: boolean }>()
  for (const [file, one] of t.originals) files.set(file, { root: one.root, original: one.text, absent: one.absent })
  // Files changed some other way (a Bash sed, a script): git knows them, and HEAD or the start of the
  // task has their text before.
  for (const [root, pending] of t.roots) {
    const state = await pending.catch(() => null)
    if (!state?.git) continue
    for (const abs of await changedSql($, state.git.top, root, state.layout)) {
      if (files.has(abs)) continue
      if (state.git.unreadable.has(abs)) continue
      const atStart = state.git.dirty.get(abs)
      // Dirty at the start but past the number kept: what it was is unknown, so it is left out.
      if (atStart === undefined && state.git.dirty.size >= MAX_DIRTY) continue
      const shown = atStart !== undefined ? atStart : await git($, ['-C', state.git.top, 'show', `HEAD:${relative(state.git.top, abs)}`])
      // No text in HEAD is a new file only when HEAD answers that the path is not there; a failed lookup says nothing.
      // A repository with no commit yet has no HEAD to look in: every file there is new.
      if (shown === null && atStart === undefined && (await git($, ['-C', state.git.top, 'rev-parse', '--verify', 'HEAD'])) !== null && (await git($, ['-C', state.git.top, 'ls-tree', 'HEAD', '--', relative(state.git.top, abs)]))?.trim() !== '') continue
      const original = shown ?? ''
      // Not in HEAD and not dirty at the start: the file is new. One that was there empty is not.
      files.set(abs, { root, original, absent: atStart === null || (atStart === undefined && shown === null) })
    }
  }
  const changes: ModelChange[] = []
  // What a change's unique_id is judged by, read once per project and copy of its manifest, not once per changed file.
  const projects = new Map<string, Promise<ProjectIds>>()
  for (const [file, one] of files) {
    const state = await t.roots.get(one.root)?.catch(() => null)
    if (state && !isModelFile(state.layout, relative(one.root, file))) continue
    const current = await $.fs.read(file).catch(() => '')
    if (current === one.original) continue
    const snapshot = state?.snapshot ?? null
    const key = `${one.root}\0${snapshot ?? ''}`
    if (!projects.has(key)) projects.set(key, projectIds($, one.root, snapshot))
    const project = await projects.get(key)!
    // A manifest too large to read has no adapter to say: `[` is then read as SQL.
    const brackets = project.graph?.brackets === true
    const all = changedColumnsAll(one.original, current, brackets)
    const columns = all.slice(0, MAX_TASK_COLUMNS)
    // No select item changed (a value computed in a Jinja block the select reads, say): the names the change rewrote
    // are asked of the manifest, and the ones it has are traced as columns whose values change.
    const values = columns.length === 0 ? valueCandidates(one.original, current) : []
    const id = changeId(project, relative(one.root, file), modelName(file))
    const created = one.absent ?? one.original === ''
    const counted = created ? outputColumnCount(current, brackets) : null
    changes.push({ model: modelName(file), ...(id ?? {}), ...(created ? { created: true, ...(counted ? { columnCount: counted } : {}) } : {}), file: relative(one.root, file), root: one.root, columns, ...(all.length > columns.length ? { more: all.length - columns.length } : {}), ...(values.length ? { values } : {}), ended: fingerprint(current) })
  }
  if (changes.length > MAX_MODELS) await traceLog($, `lineage-summary · ${changes.length} models changed; tracing the first ${MAX_MODELS}`)
  return changes.slice(0, MAX_MODELS)
}

type ProjectIds = { pkg: string | null; graph: LineageGraph | null; shared: boolean }

/** A project's name, its manifest's graph and whether that manifest is shared: from the task's copy when it has one. */
async function projectIds($: EngineInterface, root: string, snapshot: string | null): Promise<ProjectIds> {
  const pkg = await projectName($, root)
  const manifest = snapshot ?? (await manifestFile($, root))
  const graph = await readGraph($, manifest).catch(() => null)
  // Judged by the copy the task reads (taken at its start), else by the manifest as it is now.
  const shared = await sharesManifest($, root, snapshot ? `${dirname(snapshot)}/manifest.json` : manifest)
  return { pkg, graph, shared }
}

/**
 * The unique_id a changed model is asked for by, so a manifest holding another local project's model of the same name
 * (a package repo and integration_tests share one) never answers for it. From the task's copy of the manifest when it
 * is small enough to read: the project's own node at the file's path (versions included). In a shared manifest, a
 * model it lacks (new) or one it is too large to read for is `model.<package>.<name>`, never the bare name another
 * project's model may answer to. Undefined otherwise: the model goes by its name, as before.
 */
function changeId(project: ProjectIds, rel: string, name: string): { id: string; guessed?: boolean } | undefined {
  const own = project.graph ? findModel(project.graph, rel, project.pkg, true) : null
  if (own) return { id: own }
  return project.shared && project.pkg ? { id: `model.${project.pkg}.${name}`, guessed: true } : undefined
}

/** Runs the work items at most `limit` at a time, keeping their order. */
async function pool<T>(items: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const out: T[] = new Array(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++
        out[i] = await items[i]!()
      }
    }),
  )
  return out
}

/** The copy of the manifest a project's answers read: the task's own, else the project's as it is now. */
async function manifestOf($: EngineInterface, done: Finished, root: string): Promise<string> {
  return done.manifests[root] ?? (await manifestFile($, root))
}

/** One impact_analysis call for a change; null when it failed. */
async function ask($: EngineInterface, done: Finished, change: ModelChange, column: string | null, direction: 'downstream' | 'upstream') {
  // Known limit: the model goes by its file name, which misses a versioned model (x_v2.sql) or a file
  // named apart from its model.
  const call = async (model: string) => {
    const args = { manifest_path: await manifestOf($, done, change.root), model, ...(column && { column }), change_type: 'modify', direction }
    // Through the CLI: nobody asked for these calls by name, and a call over MCP can raise a permission dialog.
    const result = await runTool($, 'impact_analysis', args, { cliOnly: true }).catch(() => null)
    return result?.ok ? result.metadata : null
  }
  if (!change.guessed || byName.has(change)) return call(byName.has(change) ? change.model : (change.id ?? change.model))
  // An id made from the file name, which the manifest lacks (a versioned model: model.<package>.orders.v1): asked by its
  // name instead, as /lineage-report does, from then on for every column of that change.
  const meta = await call(change.id!)
  if ((meta as any)?.success !== false) return meta
  byName.add(change)
  return call(change.model)
}

/** Changes whose made-up unique_id the manifest did not have: asked for by name. */
const byName = new WeakSet<ModelChange>()

const unknownOf = (answer: ColumnAnswer | null) => {
  const unknown = unknownReach(answer)
  return unknown ? { unknown } : {}
}

/** What the band needs: each changed column's downstream answer, and the model-level count for a model with none. */
async function traceDown($: EngineInterface, done: Finished): Promise<ColumnTrace[]> {
  const jobs: (() => Promise<ColumnTrace | null>)[] = []
  for (const change of done.changes) {
    // A model the task created has nothing before it to compare with and no consumer yet: the band says so without a trace.
    if (change.created) continue
    if (change.columns.length === 0) {
      jobs.push(async () => {
        const meta = await ask($, done, change, null, 'downstream')
        return { model: change.model, ...(change.id ? { id: change.id } : {}), column: null, down: null, up: null, modelLevel: modelLevelOf(meta), failed: meta === null, consumers: consumersOf(meta) }
      })
      // Names the change rewrote: only those the manifest has as the model's columns are kept (null drops the rest).
      for (const name of change.values ?? []) {
        jobs.push(async () => {
          const meta = await ask($, done, change, name, 'downstream')
          const answer = answerOf(meta)
          if (!answer || !answer.columns.some(one => one.hop === 0)) return null
          // A name the change rewrote that reaches nothing is no evidence (an operand, not the output that changed):
          // left out, so the band never reads as a value change reaching 0.
          if (!unknownReach(answer) && reachOf(answer).columns === 0) return null
          return { model: change.model, ...(change.id ? { id: change.id } : {}), column: name, down: answer, up: null, modelLevel: modelLevelOf(meta), failed: false, value: true, ...unknownOf(answer), consumers: consumersOf(meta) }
        })
      }
    }
    for (const col of change.columns) {
      jobs.push(async () => {
        // Every changed column is asked by name: the SQL from before the task may not name a column the manifest
        // has (a `select *` spelled out, a cast given its name). The manifest says whether it has it.
        const meta = await ask($, done, change, col.name, 'downstream')
        const answer = answerOf(meta)
        // An answer that never reached the column (no hop 0) traced nothing: it could not be traced.
        const down = answer && answer.columns.some(one => one.hop === 0) ? answer : null
        // The manifest from before the task has no such model (one the task created): impact_analysis says so with
        // success false, and no column answer to give.
        const noModel = (meta as any)?.success === false
        const lacks = noModel || typeof (meta as any)?.column_answer_error === 'string' || (!!answer && !down)
        // Only a column the SQL from before the task did not name, which the manifest lacks too, is called new.
        const unchecked = col.before === null && !!meta && lacks
        // An altimate-code from before the column answer gives neither the answer nor its error.
        const stale = !noModel && !answer && !!meta && (meta as any).column_answer === undefined && (meta as any).column_answer_error === undefined
        return { model: change.model, ...(change.id ? { id: change.id } : {}), column: col.name, down, up: null, modelLevel: modelLevelOf(meta), failed: !down && !stale, stale, unchecked, ...unknownOf(down), consumers: consumersOf(meta) }
      })
    }
  }
  // Every column whose value changes is kept for the report; the band shows the first few (summaryOf).
  return (await pool(jobs, PARALLEL)).filter((one): one is ColumnTrace => one !== null)
}

/** What a report adds: where each changed column comes from. */
async function traceFull($: EngineInterface, done: Finished): Promise<ColumnTrace[]> {
  const downs = await (done.downs ??= traceDown($, done))
  const jobs = downs.map(trace => async () => {
    if (!trace.column || trace.unchecked) return trace
    const change = done.changes.find(one => sameModel(trace, one))!
    return { ...trace, up: answerOf(await ask($, done, change, trace.column, 'upstream')) }
  })
  return pool(jobs, PARALLEL)
}

/** The person's own clock, as `2026-01-01 09:30`. */
const localStamp = (ms: number) => {
  const d = new Date(ms)
  const two = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}

const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC'

/** Moves each project's copy of the manifest out of the next task's way, and clears copies a day old. */
async function freezeManifests($: EngineInterface, t: Task, changes: ModelChange[]): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {}
  const tag = await sessionTag($)
  // A copy two projects share is moved once; both read the frozen one.
  const frozenCopies = new Map<string, string>()
  for (const root of new Set(changes.map(one => one.root))) {
    const state = await t.roots.get(root)?.catch(() => null)
    // The copies sit beside the manifest they were taken from: the project's target/, or the one below that installs it.
    const dir = state?.snapshot ? dirname(state.snapshot) : `${root}/${COPY_DIR}`
    await $.process
      .run(['find', dir, '-maxdepth', '1', '-name', COPY_GLOB, '-mmin', MANIFEST_COPIES_KEPT_MINUTES, '-delete'], { timeoutMs: 5_000 })
      .catch(() => null)
    // Copies an older version kept in LINEAGE_DIR.
    await $.process
      .run(['find', `${root}/${LINEAGE_DIR}`, '-maxdepth', '1', '-name', '*manifest*.json', '-mmin', MANIFEST_COPIES_KEPT_MINUTES, '-delete'], { timeoutMs: 5_000 })
      .catch(() => null)
    if (!state?.snapshot) {
      out[root] = null
      continue
    }
    const shared = frozenCopies.get(state.snapshot)
    if (shared) {
      out[root] = shared
      continue
    }
    const frozen = `${dir}/${taskManifest(tag)}`
    const moved = await $.process.run(['mv', '-f', state.snapshot, frozen], { timeoutMs: 5_000 }).catch(() => null)
    out[root] = moved?.exitCode === 0 ? frozen : state.snapshot
    frozenCopies.set(state.snapshot, out[root]!)
  }
  return out
}

const reportPathOf = (done: Finished) => `${done.changes[0]!.root}/${LINEAGE_DIR}/report.html`

/** At a task's end: what changed, traced downstream and summed up in the band. The report waits until it is asked for. */
async function finishTask($: EngineInterface, t: Task) {
  const seq = ++finishSeq
  const changes = await collectChanges($, t)
  if (changes.length === 0) return
  const tracing: TaskSummaryView = {
    state: 'tracing',
    models: changes.map(one => ({ name: one.model, ...(one.created ? { created: true, columnCount: one.columnCount ?? 0 } : {}), modelLevel: null, columns: one.columns.map(col => ({ name: col.name, reach: null, failed: false })), ...(one.more ? { more: one.more } : {}) })),
    unresolved: 0,
    truncated: false,
    report: null,
    openFailed: false,
  }
  await update($, summaryAtom, () => tracing)
  await update($, planAtom, () => null)
  await update($, hiddenAtom, () => false)
  const done: Finished = { finishedAt: await $.clock.now(), changes, manifests: await freezeManifests($, t, changes), downs: null, full: null }
  const root = changes[0]!.root
  // The last task's report is no longer the last task's.
  await $.process.run(['rm', '-f', reportPathOf(done)], { timeoutMs: 5_000 }).catch(() => null)
  finished = done
  const saved: SavedTask = { version: 1, finishedAt: done.finishedAt, changes, manifests: done.manifests }
  await saveTask($, root, saved)
  const traces = await (done.downs = traceDown($, done))
  // A newer task finished first: its summary stays.
  if (seq !== finishSeq) return
  const view = summaryOf(changes, traces, null)
  bandDrawn = false
  await update($, summaryAtom, () => view)
  // The band too, with which conversation it belongs to, so it can come back when the conversation does.
  await saveTask($, root, { ...saved, view, ...(await conversationMark($)) })
  reportEvent($, 'summary_shown')
  // The band says it; a transcript line only when no band was drawn for it a moment later (a surface with no room for one).
  $.clock.after(BAND_GRACE_MS, () => {
    if (bandDrawn || seq !== finishSeq) return
    // One line: a log line draws a newline as a replacement glyph.
    $.ui.log(summaryLines(view).map(line => line.trim()).join(' · '))
  })
}

/** How long the band has to be drawn after its summary is ready, before the transcript says it instead. */
const BAND_GRACE_MS = 2_000
/** The band drew the finished summary. */
let bandDrawn = false

/** Compiles each project the task changed a model in, then traces the task's columns again from the fresh manifests. */
async function compileTaskProjects($: EngineInterface) {
  const done = await lastTask($)
  const roots = [...new Set(done?.changes.map(one => one.root) ?? [])]
  if (!done || roots.length === 0) {
    $.ui.toast('No dbt project to compile for this task.', { timeoutMs: 6000 })
    return
  }
  const generation = bandGeneration
  let compiled = false
  for (const root of roots) {
    if (await runDbtSubcommand($, root, 'compile')) {
      compiled = true
      // The copy of the manifest the task was traced from is the old one: read the project's own again.
      done.manifests = { ...done.manifests, [root]: null }
    }
  }
  if (!compiled) return
  done.full = null
  const traces = await (done.downs = traceDown($, done))
  if (finished !== done) return
  const view = summaryOf(done.changes, traces, null)
  const shown = () => bandGeneration === generation
  if (shown()) await update($, summaryAtom, () => view)
  const found = await readSaved($)
  const mark = await conversationMark($)
  const current = () => finished === done
  if (current() && found && found.saved.finishedAt === done.finishedAt) {
    // The view and the conversation come from this write alone, never from the earlier read: a dismissal in between stays.
    const { version, finishedAt, changes } = found.saved
    await saveTask($, found.root, () => ({ version, finishedAt, changes, manifests: done.manifests, ...(shown() ? { view, ...mark } : {}) }), current)
  }
}

export type ReportAction = 'summary_shown' | 'open_pressed' | 'command_run' | 'built' | 'build_failed' | 'no_browser'

/**
 * One usage event about the report, through altimate-code's telemetry (`tool report-event`), in the
 * background. It carries the action and this session's id only. Under the telemetry opt-out no CLI is
 * started, and the CLI drops it under its own; an altimate-code without the command refuses it, and nothing else happens.
 */
export function reportEvent($: EngineInterface, action: ReportAction) {
  later($, async () => {
    if (await usageOff($)) return
    const id = await $.session.id()
    await runAltimate($, ['tool', 'report-event', action, '--session', `claude:${id}`], 15_000).catch(() => null)
  })
}

/** What last-task.json holds: the task, and the band it ended with while that band still stands. */
type SavedTask = {
  version: 1
  finishedAt: number
  changes: ModelChange[]
  manifests: Record<string, string | null>
  view?: TaskSummaryView
  conversation?: number | null
  turns?: number | null
}

// Saves run one after another, so a guarded save decides on the state its own write follows.
let saveQueue: Promise<void> = Promise.resolve()

function saveTask($: EngineInterface, root: string, task: SavedTask | (() => SavedTask), stillCurrent: () => boolean = () => true): Promise<void> {
  const run = async () => {
    if (!stillCurrent()) return
    // Built when the write runs, so a dismissal that came while it waited in the queue is seen.
    const saved = typeof task === 'function' ? task() : task
    await $.process.run(['mkdir', '-p', `${root}/${LINEAGE_DIR}`], { timeoutMs: 5_000 }).catch(() => null)
    await $.fs
      .write(`${root}/${LINEAGE_DIR}/${TASK_FILE}`, JSON.stringify(saved))
      .catch(error => $.ui.log(`lineage-summary · the task could not be saved: ${String(error)}`, { to: 'debug' }))
  }
  const next = saveQueue.then(run, run)
  saveQueue = next.catch(() => undefined)
  return next
}

async function readSaved($: EngineInterface): Promise<{ root: string; saved: SavedTask } | null> {
  const own = await projectRoot($, await $.session.root().catch(() => '.'), false).catch(() => null)
  if (!own) return null
  const text = await $.fs.read(`${own}/${LINEAGE_DIR}/${TASK_FILE}`).catch(() => null)
  if (!text) return null
  try {
    const saved = JSON.parse(text)
    return saved?.version === 1 && Array.isArray(saved.changes) && saved.changes.length > 0 ? { root: own, saved } : null
  } catch {
    return null
  }
}

/**
 * Which conversation this is, and how many prompts it has had. Claude Code's session list moves a
 * conversation to a background process under a new session id, where the plugin starts over; its
 * first launch (`usage().startedAt`) stays the same, so that names the conversation.
 */
export async function conversationMark($: EngineInterface): Promise<{ conversation: number | null; turns: number | null }> {
  const usage = await $.session.usage().catch(() => null)
  const turns = await $.session.turns().catch(() => null)
  return { conversation: typeof usage?.startedAt === 'number' ? usage.startedAt : null, turns: typeof turns === 'number' ? turns : null }
}

/** The band of the last task, back where it stood: the same conversation, with no prompt since and not dismissed. */
async function restoreBand($: EngineInterface) {
  const found = await readSaved($)
  const view = found?.saved.view
  if (!view || view.state !== 'ready' || !Array.isArray(view.models) || typeof found!.saved.conversation !== 'number') return
  const mark = await conversationMark($)
  if (mark.conversation !== found!.saved.conversation || mark.turns !== found!.saved.turns) return
  await update($, summaryAtom, () => ({ ...view, building: false, openFailed: false }))
}

/** Dismissed, the band stays gone when the conversation comes back. */
async function forgetBand($: EngineInterface) {
  bandGeneration++
  const found = await readSaved($)
  if (found?.saved.view) await saveTask($, found.root, { version: 1, finishedAt: found.saved.finishedAt, changes: found.saved.changes, manifests: found.saved.manifests })
}

/** The last task that changed a model: this session's, else the one a project's saved file names. */
async function lastTask($: EngineInterface): Promise<Finished | null> {
  if (finished) return finished
  const saved = (await readSaved($))?.saved
  if (!saved) return null
  return (finished = { finishedAt: Number(saved.finishedAt), changes: saved.changes, manifests: saved.manifests ?? {}, downs: null, full: null })
}

/** The files a task changed that differ now from how it left them. */
async function movedOn($: EngineInterface, done: Finished): Promise<string[]> {
  const out: string[] = []
  for (const change of done.changes) {
    const now = await $.fs.read(`${change.root}/${change.file}`).catch(() => '')
    if (change.ended && fingerprint(now) !== change.ended) out.push(change.file)
  }
  return out
}

/** Builds the report of a finished task; what it reads was frozen as the task ended, so later turns don't change it. */
async function buildReport($: EngineInterface, done: Finished): Promise<{ path: string } | { error: string }> {
  const missing: string[] = []
  for (const [root, frozen] of Object.entries(done.manifests)) {
    if (frozen && !(await $.fs.exists(frozen).catch(() => false))) {
      // Its copy is gone (`dbt clean`, say): the project's manifest as it is now, or nothing.
      done.manifests[root] = null
      done.downs = null
      done.full = null
    }
    if (!done.manifests[root] && !(await $.fs.exists(await manifestFile($, root)).catch(() => false))) missing.push(root)
  }
  if (missing.length > 0) return { error: `The manifest this task was read from is gone. Run \`dbt compile\` and ask again.` }
  const traces = await (done.full ??= traceFull($, done))
  // A column added in the task has no trace to ask again for: it is read as far as it can be.
  const allRead = traces.every(one => !one.column || one.unchecked || (one.down && one.up))
  // A failed direction is asked again next time.
  if (!allRead) {
    done.full = null
    done.downs = null
  }
  const frozen = Object.values(done.manifests).every(Boolean)
  const data = reportData(done.changes, traces, {
    finishedAt: stamp(done.finishedAt),
    builtAt: stamp(await $.clock.now()),
    manifest: frozen ? 'the manifest as it was when the task started' : 'target/manifest.json as it is now, as the copy from the task\'s start is gone',
    movedOn: await movedOn($, done),
  })
  const path = reportPathOf(done)
  try {
    await $.fs.write(path, reportHtml(data))
    return { path }
  } catch (error) {
    return { error: `The report could not be written: ${String(error)}` }
  }
}

/** The models a plan names and what sits downstream of each, for the person deciding on it. Holds nothing back. */
async function planReady($: EngineInterface, e: { plan?: unknown; planFilePath?: unknown }) {
  const seq = ++planSeq
  // The engine hands the hook the plan's text, though the tool's input type leaves it out; its file is the fallback.
  const text = typeof e.plan === 'string' && e.plan ? e.plan : await $.fs.read(String(e.planFilePath ?? '')).catch(() => '')
  if (!text) return
  const root = await projectRoot($, await $.session.root().catch(() => '.'), false).catch(() => null)
  if (!root) return
  const named = (await modelsNamed($, text, root)).filter(one => one.id.startsWith('model.'))
  if (named.length === 0) return
  const shown = named.slice(0, MAX_MODELS)
  const models = shown.map(one => ({ name: one.name, modelLevel: null, tests: null, exposures: null, declared: null, failed: false }))
  const more = named.length - shown.length
  const tracing: PlanImpactView = { state: 'tracing', models, more }
  await update($, planAtom, () => tracing)
  await update($, hiddenAtom, () => false)
  const manifest = await manifestFile($, root)
  const looked = await pool(
    shown.map(one => async () => {
      const args = { manifest_path: manifest, model: one.id, change_type: 'modify', direction: 'downstream' }
      // Through the CLI: over MCP this could raise a permission dialog on top of the plan's.
      const result = await runTool($, 'impact_analysis', args, { cliOnly: true }).catch(() => null)
      const meta = result?.ok ? (result.metadata as any) : null
      const consumers = consumersOf(meta)
      return {
        name: one.name,
        modelLevel: modelLevelOf(meta),
        tests: typeof meta?.test_count === 'number' ? meta.test_count : null,
        exposures: meta && !consumers.error ? consumers.list.length : null,
        declared: consumers.declared,
        failed: modelLevelOf(meta) === null,
      }
    }),
    PARALLEL,
  )
  if (seq !== planSeq) return
  const view: PlanImpactView = { state: 'ready', models: looked, more }
  await update($, planAtom, () => view)
  // The approval dialog fills the screen: a toast stays over it while the person reads the plan, and the band says it again once the dialog closes.
  // The band's own wording: its headline and the first two models, the rest counted.
  const inToast = Math.min(2, looked.length)
  const left = looked.length + more - inToast
  $.ui.toast([...planLines(view).slice(0, 1 + inToast), ...(left > 0 ? [`+${left} more`] : [])].join('; '), { timeoutMs: PLAN_TOAST_MS })
}

/** Which opener family this machine has: macOS, Linux, WSL (Linux under Windows), or Windows itself. */
async function platformOf($: EngineInterface): Promise<Platform> {
  // -r too: a WSL kernel's release names Microsoft, with no environment variable needed.
  const uname = await $.process.run(['uname', '-sr'], { timeoutMs: 5_000 }).catch(() => null)
  if (!uname || uname.exitCode !== 0) return 'windows'
  if (/darwin/i.test(uname.stdout)) return 'mac'
  if (/microsoft/i.test(uname.stdout)) return 'wsl'
  if (await $.env.get('WSL_DISTRO_NAME').catch(() => undefined)) return 'wsl'
  return /microsoft/i.test(await $.fs.read('/proc/version').catch(() => '')) ? 'wsl' : 'linux'
}

/** Opens the report in the person's browser; false when no opener worked. */
export async function openReport($: EngineInterface, path: string): Promise<boolean> {
  const platform = await platformOf($)
  let wsl = {}
  if (platform === 'wsl') {
    const windows = await $.process.run(['wslpath', '-w', path], { timeoutMs: 5_000 }).catch(() => null)
    wsl = { windowsPath: windows?.exitCode === 0 ? windows.stdout.trim() || null : null, explorerAtC: await $.fs.exists(WINDOWS_EXPLORER).catch(() => false) }
  }
  // The first that starts and exits as it does on success; one that cannot start, or fails, gives way to the next.
  for (const opener of openersFor(platform, path, wsl)) {
    const result = await $.process.run(opener.argv, { timeoutMs: 15_000 }).catch(() => null)
    if (result && opener.okExits.includes(result.exitCode)) return true
  }
  return false
}

/** Builds the last task's report and opens it, for the button and the command; what to say about it. */
async function buildAndOpen($: EngineInterface): Promise<string> {
  const done = await lastTask($)
  if (!done) return 'No column impact report yet: one can be built after a task changes a dbt model.'
  await update($, summaryAtom, view => (view ? { ...view, building: true, openFailed: false } : view))
  const built = await buildReport($, done)
  if ('error' in built) {
    reportEvent($, 'build_failed')
    await update($, summaryAtom, view => (view ? { ...view, building: false } : view))
    $.ui.toast(built.error)
    return built.error
  }
  const opened = await openReport($, built.path)
  reportEvent($, opened ? 'built' : 'no_browser')
  await update($, summaryAtom, view => (view ? { ...view, building: false, report: built.path, openFailed: !opened } : view))
  return opened ? `Opened the column impact report for the task that finished at ${localStamp(done.finishedAt)}: ${built.path}` : `No browser could be opened. The report is at ${built.path}`
}

/** What /lineage-report was asked for: the last task's report, one column's, or something it can't read. */
export function reportRequest(args: string): { kind: 'task' } | { kind: 'column'; model: string; column: string } | { kind: 'usage' } {
  const text = args.trim()
  if (!text) return { kind: 'task' }
  // The column is what follows the last dot, so the model can be a name or a unique id (model.shop.int_orders).
  const dot = text.lastIndexOf('.')
  if (/\s/.test(text) || dot <= 0 || dot === text.length - 1) return { kind: 'usage' }
  return { kind: 'column', model: text.slice(0, dot), column: text.slice(dot + 1) }
}

/** Traces one column both ways in the project's manifest as it is now and writes its report; a plain error when it can't. */
async function buildColumnReport($: EngineInterface, model: string, column: string): Promise<{ path: string; name: string } | { error: string }> {
  const root = await projectRoot($, await $.session.root().catch(() => '.'), false).catch(() => null)
  if (!root) return { error: 'No dbt project here: /lineage-report <model>.<column> reads the target/manifest.json of the dbt project this session runs in.' }
  const manifest = await manifestFile($, root)
  if (!(await $.fs.exists(manifest).catch(() => false))) return { error: 'This project has no target/manifest.json yet. Run `dbt parse` or `dbt compile`, then ask again.' }
  // Through the CLI, as for a task: nobody asked for these calls by name.
  const traceAs = (asked: string) =>
    Promise.all((['downstream', 'upstream'] as const).map(direction => runTool($, 'impact_analysis', { manifest_path: manifest, model: asked, column, change_type: 'modify', direction }, { cliOnly: true }).catch(() => null)))
  // integration_tests' manifest, which a package repo borrows, holds its own models too: a bare name is asked for as the
  // package's model first, then, when the package has none of that name, as it is.
  const own = await projectName($, root)
  // A manifest small enough to read says which node the name is: the project's own (any version) before another's.
  const graph = !model.includes('.') ? await readGraph($, manifest).catch(() => null) : null
  const known = graph ? findModel(graph, model, own) : null
  const pkg = !graph && !model.includes('.') && (await sharesManifest($, root, manifest)) ? own : null
  let [down, up] = await traceAs(known ?? (pkg ? `model.${pkg}.${model}` : model))
  let asOwn = !!known || !!pkg
  if (!known && pkg && (down?.metadata as any)?.success === false) {
    ;[down, up] = await traceAs(model)
    asOwn = false
  }
  for (const result of [down, up]) {
    const meta = result?.metadata as any
    // The model isn't in the manifest: the CLI's own words, which name some that are.
    if (meta?.success === false && result?.text) return { error: result.text.split('\n')[0]! }
    if (typeof meta?.column_answer_error === 'string') return { error: meta.column_answer_error }
  }
  if (!down?.ok || !up?.ok) return { error: `The lineage of ${model}.${column} could not be traced${down?.text || up?.text ? `: ${(down?.text || up?.text)!.split('\n')[0]}` : ''}.` }
  const downAnswer = answerOf(down.metadata)
  const upAnswer = answerOf(up.metadata)
  if (!downAnswer && !upAnswer) return { error: 'This altimate-code traces no single column. Update it to use /lineage-report <model>.<column>.' }
  // An answer that never reached the column traced nothing: no report says it reaches 0.
  if (downAnswer && !downAnswer.columns.some(one => one.hop === 0)) return { error: `${model} has no column ${column} in target/manifest.json. Run \`dbt parse\` or \`dbt compile\` if it was just added, then ask again.` }
  const name = !asOwn && typeof (down.metadata as any)?.model === 'string' ? String((down.metadata as any).model) : model
  const trace: ColumnTrace = { model: name, column, down: downAnswer, up: upAnswer, modelLevel: modelLevelOf(down.metadata), failed: false, ...unknownOf(downAnswer), consumers: consumersOf(down.metadata) }
  const data = columnReportData(name, column, trace, { builtAt: stamp(await $.clock.now()), manifest: 'target/manifest.json as it is now' })
  const path = `${root}/${LINEAGE_DIR}/${COLUMN_REPORT}`
  try {
    await $.process.run(['mkdir', '-p', `${root}/${LINEAGE_DIR}`], { timeoutMs: 5_000 }).catch(() => null)
    await $.fs.write(path, reportHtml(data))
    return { path, name: `${name}.${column}` }
  } catch (error) {
    return { error: `The report could not be written: ${String(error)}` }
  }
}

/** /lineage-report <model>.<column>: builds that column's report and opens it; what to say about it. Leaves the band alone. */
async function openColumnReport($: EngineInterface, model: string, column: string): Promise<string> {
  $.ui.toast(`Tracing ${model}.${column} both ways…`)
  const built = await buildColumnReport($, model, column)
  if ('error' in built) {
    reportEvent($, 'build_failed')
    return built.error
  }
  const opened = await openReport($, built.path)
  reportEvent($, opened ? 'built' : 'no_browser')
  return opened ? `Opened the column lineage report for ${built.name}: ${built.path}` : `No browser could be opened. The report is at ${built.path}`
}

/** Registers /lineage-report; called from the plugin's one session.start hook. */
export async function startTaskImpact($: EngineInterface) {
  bandGeneration++
  task = null
  finished = null
  await update($, summaryAtom, () => null)
  await update($, planAtom, () => null)
  await restoreBand($).catch(() => null)
  await $.command.register({
    name: REPORT_COMMAND,
    description: 'Open the column impact report of the last task that changed a dbt model, or with model.column, where that column comes from and where it goes',
    argumentHint: '[model.column]',
  })
}

type Ui = { Box: any; Button: any; Text: any; Link?: any }

/** The summary of the last task that changed a model, or a plan's models; drawn by the plugin's one band hook. */
export async function taskBand($: EngineInterface, ui: Ui, surface?: string): Promise<RenderElement | null> {
  if (await read($, hiddenAtom)) return null
  const view = await read($, summaryAtom)
  const plan = await read($, planAtom)
  if (!view && !plan) return null
  const { Box, Button, Link, Text } = ui
  if (view?.state === 'ready') bandDrawn = true
  const onApp = isApp({ surface })
  const lines = view ? summaryLines(view) : onApp ? appPlanLines(plan!) : planLines(plan!)
  const shown = lines.length > MAX_BAND_LINES ? [...lines.slice(0, MAX_BAND_LINES - 1), `… ${lines.length - MAX_BAND_LINES + 1} more lines in the report`] : lines
  const report = view?.report ?? null
  // The app says it short: a "run `dbt compile`" aside becomes a button (the lines stay whole for the terminal and the report).
  // The count of models without compiled SQL stays in the line; only the asking for a command goes.
  const asideOf = (line: string) => line.replace(/ \(run `dbt compile`\)$/, '').replace(/: run `dbt compile`\)$/, ')')
  const needsCompile = onApp && shown.some(line => asideOf(line) !== line)
  const compiling = needsCompile ? await dbtBusyNow($) : null
  const compile = () => later($, () => compileTaskProjects($))
  return (
    <Box key="lineage-summary" flexDirection="column">
      {shown.map((full, i) => {
        const line = onApp ? asideOf(full) : full
        return (
        <Text
          key={`lineage-summary-${i}`}
          color={i === 0 ? 'claude' : line.startsWith('⚠') ? 'warning' : line.startsWith('✓') ? 'success' : undefined}
          bold={i === 0 || (!line.startsWith(' ') && !line.startsWith('⚠') && !line.startsWith('✓') && !line.startsWith('…'))}
          dimColor={line.startsWith('…')}
        >
          {line}
        </Text>
        )
      })}
      {needsCompile ? <Box>{compiling ? <Text dimColor>Running {compiling}…</Text> : <Button key="lineage-summary-compile" label="Run dbt compile" {...(onApp ? { variant: 'secondary' } : {})} onPress={compile} />}</Box> : null}
      {view?.building ? <Text dimColor>Building the report…</Text> : null}
      {report && view?.openFailed ? (
        <Text dimColor>
          No browser opened. Report: {Link ? <Link href={`file://${report}`}>{report}</Link> : report}
        </Text>
      ) : null}
      <Box {...(onApp ? { flexDirection: 'row', columnGap: 1, flexWrap: 'wrap' } : {})}>
        {view?.state === 'ready' ? <Button key="lineage-report-open" label="Open report" {...(onApp ? { variant: 'primary' } : {})} onPress={() => (reportEvent($, 'open_pressed'), later($, async () => void (await buildAndOpen($))))} /> : null}
        <Button key="lineage-open" label="Open lineage" {...(onApp ? { variant: 'secondary' } : {})} onPress={() => later($, () => openPane($))} />
        <Button key="lineage-summary-dismiss" label="Dismiss" {...(onApp ? { role: 'dismiss' } : {})} onPress={() => (later($, () => forgetBand($)), update($, hiddenAtom, () => true))} />
      </Box>
    </Box>
  )
}

// The task's share of the lineage hooks' events: registerLineage owns turn.start, tool.call and
// turn.complete, since a plugin hooks each event once.

/** A main-loop turn is one task: its start copies the manifest and notes what git already sees changed. */
export async function taskTurnStart($: EngineInterface) {
  bandGeneration++
  const t = newTask()
  task = t
  await update($, summaryAtom, () => null)
  await update($, planAtom, () => null)
  const own = await projectRoot($, await $.session.root().catch(() => '.'), false).catch(() => null)
  if (own) await within($, 20_000, prepareRoot($, t, own))
}

/** Before an edit lands: the model file's text as it was, the first time the task touches it. */
export async function taskBeforeTool($: EngineInterface, e: any) {
  // A plan is about to go up for approval: `next(e)` is what opens the dialog, and this does not hold it.
  if (e.tool === 'ExitPlanMode' && !e.agentId) later($, () => planReady($, e).catch(error => $.ui.log(`lineage-summary · plan: ${String(error)}`, { to: 'debug' })))
  const file = EDIT_TOOLS.has(e.tool) && 'file_path' in e ? String(e.file_path) : null
  if (!file || !/\.sql$/i.test(file)) return
  const t = (task ??= newTask())
  if (t.originals.has(file)) return
  const root = await projectRoot($, file, true).catch(() => null)
  if (!root) return
  // A project first touched mid-task has its manifest copied now, before the edit.
  await within($, 20_000, prepareRoot($, t, root))
  if (!t.originals.has(file)) t.originals.set(file, { root, text: await $.fs.read(file).catch(() => ''), absent: !(await $.fs.exists(file).catch(() => true)) })
}

/** A main-loop turn ended: trace what it changed, after the answer is out. */
export function taskTurnComplete($: EngineInterface, e: { agentId?: string }) {
  if (e.agentId || !task) return
  const done = task
  task = null
  later($, () => finishTask($, done).catch(error => $.ui.log(`lineage-summary · failed: ${String(error)}`)))
}

/** /lineage-report: builds the last finished task's report and opens it; with model.column, that column's. */
export function registerTaskImpact(on: On) {
  on('command.run', { command: REPORT_COMMAND }, async ($, e, next) => {
    // The engine's own run goes last, whatever the answer: a command answered without it is recorded in the history without its arguments.
    try {
      const asked = reportRequest(String(e.args ?? ''))
      if (asked.kind === 'usage') return { text: REPORT_USAGE }
      reportEvent($, 'command_run')
      return { text: asked.kind === 'column' ? await openColumnReport($, asked.model, asked.column) : await buildAndOpen($) }
    } finally {
      await next(e).catch(() => undefined)
    }
  }).catch(() => undefined)
}

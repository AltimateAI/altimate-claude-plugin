// The helpers of the docs feature that take no engine and register nothing; the rest is in integrations.tsx.
import type { DocsCandidate, DocsCoverageView, DocsGroup, DocsState, SqlGraphView } from '../../types'
import { targetFolder } from '../dbt-mods-core'
import { analyse } from '../sql-graph-local'
import { blanked, plain } from '../sql-graph-view'


export const DOCS_PANE_TITLE = 'Altimate docs'


// What an edit waits for the column reach of the descriptions it wrote; the edit goes ahead after.
export const ROUND_MS = 3_500

// How long a trace that missed the edit's round may keep going in the background.
export const LATE_MS = 60_000

// How long /propagate waits for the trace of the column it was asked about.
export const COMMAND_TRACE_MS = 20_000

// The most descriptions one edit traces.
export const MAX_COLUMNS = 3

// The most pending descriptions the pane keeps.
export const MAX_GROUPS = 10

// The most names a context line spells out.
export const MAX_NAMES = 6

// The most downstream columns one description offers, so the request and the pane stay a size Claude can take.
export const MAX_CANDIDATES = 50

/** The lens types Power User's propagation keeps: a transformation is not the same value. */
export const COPYABLE = new Set(['Original', 'Alias'])

/** A column the engine cannot tell is a copy (a star expansion it has no columns for): offered, but left unticked for the person to decide. */
export const UNSURE = 'Not sure'

// Columns the pane's Apply asked Claude to write a description for, with the description asked for, so that
// writing is not offered again (once each, and only that text: a different description written to the same
// column later is a new one; whatever Apply's turn does not write stays until the session starts again or ends).
export const applied = new Map<string, string>()

// The latest edit of each model column (keyed by schema file, model and column, not the file alone): a trace that goes on in the background belongs to one edit, and a later edit of that column replaces it.
export const latestEdit = new Map<string, number>()

export const MAX_EDITS_KEPT = 50

export const UNRATED = 'this altimate-code does not rate how each downstream column comes from the traced one, so no description can be offered to copy: npm i -g @altimateai/altimate-code@0.12.14'

export const groupKey = (manifest: string, model: string, column: string) => `${manifest}|${model}.${column}`

/** Names one offer: the column and the description written to it. */
export const docsOfferKey = (group: DocsGroup) => `${groupKey(group.manifest, group.model, group.column)}|${group.description}`

// The reach names columns in lower case, so what Apply asked for is looked up the same way.
export const appliedKey = (manifest: string, model: string, column: string) => groupKey(manifest, model, column).toLowerCase()

export const empty = (): DocsState => ({ groups: [], skipped: [], coverage: null })

// ---------------------------------------------------------------------------------------------------
// Reading descriptions out of a model YAML file
// ---------------------------------------------------------------------------------------------------

export const collapse = (text: string) => text.replace(/\s+/g, ' ').trim()

export const indentOf = (line: string) => line.length - line.trimStart().length

/** The text of a plain or quoted value written on one line, without its trailing comment. */
export function inlineValue(rest: string): string {
  const text = rest.trim()
  const quote = text[0]
  if (quote === '"' || quote === "'") {
    let out = ''
    for (let i = 1; i < text.length; i++) {
      const ch = text[i]!
      if (quote === '"' && ch === '\\' && i + 1 < text.length) {
        const next = text[++i]!
        out += next === 'n' ? ' ' : next === 't' ? ' ' : next
      } else if (quote === "'" && ch === "'" && text[i + 1] === "'") {
        out += "'"
        i++
      } else if (ch === quote) {
        return out
      } else {
        out += ch
      }
    }
    return out
  }
  return text.replace(/\s+#.*$/, '')
}

/**
 * The value of the key whose text starts at `rest` on `lines[at]`, and the index of the last line it
 * covers: a block scalar (`>`, `|`), a quoted or plain value that carries on over more lines, or a
 * one-line value.
 */
export function valueAt(lines: string[], at: number, keyIndent: number, rest: string): { value: string; last: number } {
  const head = rest.trim()
  const continues = (i: number) => i < lines.length && (lines[i]!.trim() === '' || indentOf(lines[i]!) > keyIndent)
  if (/^[>|][+-]?\d*(\s+#.*)?$/.test(head)) {
    const parts: string[] = []
    let last = at
    for (let i = at + 1; continues(i); i++) {
      parts.push(lines[i]!.trim())
      if (lines[i]!.trim() !== '') last = i
    }
    return { value: collapse(parts.join(head[0] === '|' ? '\n' : ' ')), last }
  }
  const quote = head[0]
  if (quote === '"' || quote === "'") {
    // A quoted value is closed by its quote; one that is not closed on its line carries on.
    let text = head
    let last = at
    const closed = (s: string) => {
      for (let i = 1; i < s.length; i++) {
        if (s[i] === '\\' && quote === '"') i++
        else if (s[i] === quote && !(quote === "'" && s[i + 1] === "'")) return true
        else if (s[i] === quote) i++
      }
      return false
    }
    while (!closed(text) && last + 1 < lines.length) text += ' ' + lines[++last]!.trim()
    return { value: collapse(inlineValue(text)), last }
  }
  let text = inlineValue(head)
  let last = at
  // A plain value runs on over the lines indented more than its key.
  // A blank line inside it is a paragraph break, not its end: it goes on while the next text line is still indented.
  for (let i = at + 1; i < lines.length; i++) {
    if (lines[i]!.trim() === '' || lines[i]!.trim().startsWith('#')) continue
    if (indentOf(lines[i]!) <= keyIndent) break
    text += ' ' + inlineValue(lines[i]!)
    last = i
  }
  return { value: collapse(text), last }
}

/**
 * The column descriptions a model YAML file writes, keyed `model.column`, each as one line of text.
 * Block-style YAML as dbt's schema files are written; a model or column without a description is
 * left out. The text is for telling whether a description changed and for showing it: what gets
 * copied is read from the file by Claude, so line breaks and escapes need not survive here.
 */
export function columnDescriptions(yaml: string): Map<string, string> {
  return new Map(describedColumns(yaml).map(one => [`${one.model}.${one.column}`, one.description]))
}

/** The same descriptions with the model and the column kept apart, as a name may itself hold a dot. */
export function describedColumns(yaml: string, pick?: VersionPick, cache?: ParseCache): { model: string; column: string; description: string }[] {
  return scanColumns(yaml, pick, cache).described
}

/** The version of a model a caller resolved (from its manifest node): the description read is that version's, not the file's newest. */
export type VersionPick = { model: string; version?: string | number | null }

export const pickOf = (node: { name?: string; version?: string | number | null } | undefined): VersionPick | undefined => (node?.name ? { model: node.name, version: node.version } : undefined)

/** Every column a schema file lists under a model, described or not, by the same reading of the layout as describedColumns. */
export function listedColumns(yaml: string): { model: string; column: string }[] {
  return scanColumns(yaml).listed
}

/** What one reading of a schema file finds, whatever version is asked for later: every column listed and each model's version rules. */
export type ColumnScan = {
  out: { model: string; column: string; description: string; v: string | null }[]
  models: { model: string; latest: string | null; versions: Set<string>; rules: { v: string | null; include: 'all' | string[] | null; exclude: string[] }[] }[]
  /** Built once with the reading, whatever versions are picked from it: the versions each model's own columns carry, and each model's first record. */
  index: { versionsOf: Map<string, Set<string>>; recOf: Map<string, ColumnScan['models'][number]> }
}

/** How much reading and indexing of schema files has been done, so a test can show a file is not read again for each column asked of it. */
export const scanWork = { parses: 0, indexes: 0 }

function indexScan(out: ColumnScan['out'], models: ColumnScan['models']): ColumnScan['index'] {
  scanWork.indexes++
  const versionsOf = new Map<string, Set<string>>()
  for (const one of out) {
    if (one.v === null) continue
    const versions = versionsOf.get(one.model)
    if (versions) versions.add(one.v)
    else versionsOf.set(one.model, new Set([one.v]))
  }
  const recOf = new Map<string, ColumnScan['models'][number]>()
  for (const rec of models) if (!recOf.has(rec.model)) recOf.set(rec.model, rec)
  return { versionsOf, recOf }
}

/** The parse of schema file texts kept for one operation, so a file read for many columns is parsed once. */
export type ParseCache = Map<string, ColumnScan>

export function scanColumns(yaml: string, pick?: VersionPick, cache?: ParseCache): { described: { model: string; column: string; description: string }[]; listed: { model: string; column: string }[]; chosen: Map<string, string | null> } {
  let read = cache?.get(yaml)
  if (!read) {
    scanWork.parses++
    read = readColumns(yaml)
    cache?.set(yaml, read)
  }
  return pickColumns(read, pick)
}

export function readColumns(yaml: string): ColumnScan {
  // Every column a model lists, with the version whose list it is in (null for the model's own list) and its description ('' for none).
  const out: { model: string; column: string; description: string; v: string | null }[] = []
  // `rules` holds each version's `columns` include/exclude entry: which of the model's own columns it takes in.
  const models: { model: string; latest: string | null; versions: Set<string>; rules: { v: string | null; include: 'all' | string[] | null; exclude: string[] }[] }[] = []
  let modelRec: (typeof models)[number] | null = null
  const lines = yaml.replace(/\r\n?/g, '\n').split('\n')
  let inModels = false
  let modelDash = -1
  let modelOpen = false
  let model: string | null = null
  let modelKey = -1
  let modelFrom = 0
  let inColumns = false
  let inVersions = false
  // The version item in hand, and where its columns start in `out`.
  let versionDash = -1
  let versionKey = -1
  let versionV: string | null = null
  let versionFrom = 0
  let versionRule: (typeof models)[number]['rules'][number] | null = null
  let columnDash = -1
  let columnOpen = false
  let column: (typeof out)[number] | null = null
  let columnKey = -1
  let described: string | null = null
  const nameOf = inlineValue
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!
    const body = raw.trim()
    if (body === '' || body.startsWith('#')) continue
    const indent = indentOf(raw)
    if (indent === 0 && !body.startsWith('-')) {
      inModels = /^models\s*:\s*(#.*)?$/.test(body)
      modelDash = -1
      modelOpen = columnOpen = inColumns = false
      model = column = null
      continue
    }
    if (!inModels) continue

    // A list item starts a model or a column whatever key it opens with: `name` need not come first.
    const dash = /^-(?:\s+(.*))?$/.exec(body)
    const text = dash ? (dash[1] ?? '') : body
    let at = dash ? indent + body.length - text.length : indent
    if (dash && text === '') {
      // A bare `-` holds its item on the lines below: the item's keys sit where the next line starts.
      let next = i + 1
      while (next < lines.length && (lines[next]!.trim() === '' || lines[next]!.trim().startsWith('#'))) next++
      if (next < lines.length && indentOf(lines[next]!) > indent) at = indentOf(lines[next]!)
    }
    if (dash && (modelDash < 0 || indent === modelDash)) {
      modelDash = indent
      modelKey = at
      modelOpen = true
      model = null
      modelFrom = out.length
      modelRec = { model: '', latest: null, versions: new Set(), rules: [] }
      models.push(modelRec)
      inColumns = false
      inVersions = false
      versionDash = -1
      versionV = null
      columnOpen = false
      column = null
      described = null
    } else if (dash && modelOpen && inVersions && indent > modelDash && (versionDash < 0 || indent === versionDash)) {
      // Each item of `versions` is its own version: nothing of the one before carries into it.
      versionDash = indent
      versionKey = at
      versionV = null
      versionFrom = out.length
      versionRule = { v: null, include: null, exclude: [] }
      modelRec?.rules.push(versionRule)
      inColumns = false
      columnOpen = false
      column = null
      described = null
    } else if (dash && modelOpen && inColumns && indent > modelDash && (columnDash < 0 || indent === columnDash)) {
      columnDash = indent
      columnKey = at
      columnOpen = true
      column = null
      described = null
    }
    const key = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(text)
    if (!key || !modelOpen) continue
    if (at === modelKey) {
      if (key[1] === 'name') {
        // The name can come after the columns: what was read for this model so far takes it.
        model = nameOf(key[2]!)
        for (let j = modelFrom; j < out.length; j++) out[j]!.model = model
        if (modelRec) modelRec.model = model
      } else if (key[1] === 'latest_version') {
        if (modelRec) modelRec.latest = inlineValue(key[2]!)
      } else {
        // A key of the model itself: `columns:` opens the column list; any other ends the column in hand.
        columnOpen = false
        column = null
        described = null
        inColumns = key[1] === 'columns'
        inVersions = key[1] === 'versions'
        versionV = null
        versionDash = -1
        if (inColumns) columnDash = -1
      }
    } else if (inVersions && at === versionKey && key[1] === 'columns') {
      // A versioned model lists its columns under each version, still on the same model.
      columnOpen = false
      column = null
      described = null
      inColumns = true
      columnDash = -1
    } else if (inVersions && at === versionKey && key[1] !== 'v') {
      // Any other key of the version item (`config`, `data_tests`, `constraints`, ...) ends the column in hand.
      inColumns = false
      columnOpen = false
      column = null
      described = null
    } else if (inVersions && at === versionKey && key[1] === 'v') {
      const n = inlineValue(key[2]!)
      if (n) {
        // `v` may come after the item's columns: what was read in this item so far takes it.
        versionV = n
        if (versionRule) versionRule.v = n
        modelRec?.versions.add(n)
        for (let j = versionFrom; j < out.length; j++) out[j]!.v = n
      }
    } else if (inColumns && columnOpen && at === columnKey) {
      if (key[1] === 'name') {
        column = { model: model ?? '', column: nameOf(key[2]!), description: described ?? '', v: versionV }
        out.push(column)
        described = null
      } else if (key[1] === 'description') {
        const { value, last } = valueAt(lines, i, at, key[2]!)
        if (column !== null) column.description = value
        else described = value || null
        i = last
      } else if ((key[1] === 'include' || key[1] === 'exclude') && inVersions && versionRule) {
        // dbt's per-version rule on the model's columns: `include` all, `*` or a list; `exclude` a list.
        const rest = key[2]!.replace(/\s+#.*$/, '').trim()
        const names: string[] = []
        if (rest.startsWith('[')) {
          for (const one of rest.replace(/^\[|\]$/g, '').split(',')) names.push(inlineValue(one))
        } else if (rest === '') {
          for (let j = i + 1; j < lines.length; j++) {
            const row = lines[j]!.trim()
            if (row === '' || row.startsWith('#')) continue
            // An item of this list is indented under the key, or at the key's own column (YAML's compact form); a shallower dash is the next column.
            if (!row.startsWith('-') || indentOf(lines[j]!) < at) break
            names.push(inlineValue(row.replace(/^-\s*/, '').replace(/\s+#.*$/, '')))
            i = j
          }
        } else names.push(inlineValue(rest))
        const kept = names.filter(Boolean)
        if (key[1] === 'exclude') versionRule.exclude = kept
        else versionRule.include = kept.length === 1 && (kept[0] === 'all' || kept[0] === '*') && !rest.startsWith('[') ? 'all' : kept
      }
    }
  }
  return { out, models, index: indexScan(out, models) }
}

export function pickColumns({ out, models, index }: ColumnScan, pick?: VersionPick): ReturnType<typeof scanColumns> {
  // A versioned model is described by one version: the one the caller resolved, else the model's declared latest, else its highest.
  // That version's own list of a column replaces the model's (its description may be none); a column it does not list keeps the model's.
  const chosen = new Map<string, string | null>()
  const { versionsOf, recOf } = index
  for (const rec of models) {
    const seen = new Set([...rec.versions, ...(versionsOf.get(rec.model) ?? [])])
    const wanted = pick && sameName(pick.model, rec.model) && pick.version != null ? String(pick.version) : null
    // dbt orders versions as numbers when all are numeric, else as strings.
    const numeric = [...seen].every(v => v.trim() !== '' && Number.isFinite(Number(v)))
    const newer = (x: string, y: string) => (numeric ? Number(y) - Number(x) : y < x ? -1 : y > x ? 1 : 0)
    chosen.set(rec.model, wanted ?? (rec.latest !== null && seen.has(rec.latest) ? rec.latest : ([...seen].sort(newer)[0] ?? null)))
  }
  const own = new Set(out.filter(one => one.v !== null && one.v === chosen.get(one.model)).map(one => `${one.model}\0${one.column}`))
  // A column the chosen version's include/exclude rule leaves out is not inherited from the model's list.
  const inherits = (one: (typeof out)[number]) => {
    const rule = recOf.get(one.model)?.rules.find(r => r.v !== null && r.v === chosen.get(one.model))
    if (!rule || (rule.include === null && rule.exclude.length === 0)) return true
    return (rule.include === null || rule.include === 'all' || rule.include.includes(one.column)) && !rule.exclude.includes(one.column)
  }
  const current = out.filter(one => one.model !== '' && (one.v === null ? !own.has(`${one.model}\0${one.column}`) && inherits(one) : one.v === chosen.get(one.model)) && one.description)
  return { described: current.map(({ v: _v, ...rest }) => rest), listed: out.filter(one => one.model !== '').map(one => ({ model: one.model, column: one.column })), chosen }
}

/** The descriptions `after` writes that `before` did not (new or changed), `before` being null for a file that did not exist. */
export function changedDescriptions(before: string | null, after: string): { model: string; column: string; description: string }[] {
  const was = before === null ? new Map<string, string>() : columnDescriptions(before)
  return describedColumns(after).filter(one => was.get(`${one.model}.${one.column}`) !== one.description)
}

/** The folders a dbt_project.yml names as holding models; `models` when it names none. */
export function docsModelPaths(projectYaml: string): string[] {
  return pathsOf(projectYaml, /^(?:model-paths|source-paths)\s*:\s*(.*)$/, ['models'])
}

/** The folders a dbt_project.yml names under `docs-paths`; the model folders when it names none. */
export function docsPaths(projectYaml: string): string[] {
  return pathsOf(projectYaml, /^docs-paths\s*:\s*(.*)$/, docsModelPaths(projectYaml))
}

export function pathsOf(projectYaml: string, key: RegExp, fallback: string[]): string[] {
  const lines = projectYaml.replace(/\r\n?/g, '\n').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const match = key.exec(lines[i]!)
    if (!match) continue
    const rest = match[1]!.replace(/\s+#.*$/, '').trim()
    const names: string[] = []
    if (rest.startsWith('[')) {
      for (const one of rest.replace(/^\[|\]$/g, '').split(',')) names.push(one.trim().replace(/^["']|["']$/g, ''))
    } else if (rest === '') {
      for (let j = i + 1; j < lines.length; j++) {
        const row = lines[j]!
        if (/^\s*(?:#.*)?$/.test(row)) continue
        if (!/^\s*-\s+/.test(row)) break
        names.push(row.replace(/^\s*-\s+/, '').replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, ''))
      }
    }
    const kept = names.filter(Boolean)
    if (kept.length) return kept
  }
  return fallback
}

// ---------------------------------------------------------------------------------------------------
// What the column reach says
// ---------------------------------------------------------------------------------------------------

/**
 * The columns downstream of a traced column that can take its description: those the lineage engine
 * rates Original or Alias along the whole path, and those it rates Not sure, which the person decides. `unrated` is true when the reach carried columns but
 * no ratings at all, which is what an altimate-code from before the ratings sends.
 */
export function candidatesFrom(metadata: any): { candidates: DocsCandidate[]; unrated: boolean } {
  const models: any[] = Array.isArray(metadata?.column_reach?.models) ? metadata.column_reach.models : []
  const candidates: DocsCandidate[] = []
  let anyColumns = false
  let anyRated = false
  for (const one of models) {
    const columns: unknown[] = Array.isArray(one?.columns) ? one.columns : []
    const lenses = one?.lens_types && typeof one.lens_types === 'object' ? (one.lens_types as Record<string, unknown>) : null
    if (columns.length) anyColumns = true
    if (lenses) anyRated = true
    for (const name of columns) {
      const lens = lenses?.[String(name)]
      if (typeof lens === 'string' && (COPYABLE.has(lens) || lens === UNSURE)) {
        candidates.push({ model: String(one.name), ...(typeof one.unique_id === 'string' && { id: one.unique_id }), column: String(name), lens: lens as DocsCandidate['lens'] })
      }
    }
  }
  return { candidates, unrated: anyColumns && !anyRated }
}

// The text a description reads as once its doc blocks are filled in, by manifest and description.
export const shownText = new Map<string, string>()

// Upstream copies the person picks with a button, by candidate key: the label, and never ticked on their own.
export const chosen = new Map<string, string>()

export const MAX_SHOWN = 200

export const DOC_REF = /\{\{\s*doc\s*\(\s*(["'])([^"']+)\1\s*(?:,\s*(["'])([^"']*)\3\s*)?\)\s*\}\}/g

export const DOC_BLOCK = /\{%-?\s*docs\s+([\w.-]+)\s*-?%\}([\s\S]*?)\{%-?\s*enddocs\s*-?%\}/g

export type DocsRawNode = { resource_type?: string; alias?: string; relation_name?: string; package_name?: string; name?: string; unique_id?: string; patch_path?: string; original_file_path?: string; version?: string | number | null; latest_version?: string | number | null; raw_code?: string; raw_sql?: string; columns?: Record<string, { name?: string; description?: string }>; depends_on?: { nodes?: string[] } }

export type LoadedManifest = { nodes: Record<string, DocsRawNode>; docs: Record<string, { name?: string; block_contents?: string; package_name?: string }>; brackets?: boolean }

/** What one walk of the model folders has found, kept across the lookups of one operation: the yml files listed, and each file read once. */
export type SchemaScan = { paths: string[] | null; read: Map<string, { text: string } | null>; parsed: ParseCache }

export const newScan = (): SchemaScan => ({ paths: null, read: new Map(), parsed: new Map() })

/** Whether the model's own entry in a schema file lists the column, described or not. */
export function listsColumn(yamlText: string, model: string, column: string, cache?: ParseCache): boolean {
  return scanColumns(yamlText, undefined, cache).listed.some(one => sameName(one.model, model) && sameName(one.column, column))
}

export const docsClip = (text: string, size = 80) => (text.length > size ? `${text.slice(0, size - 1)}…` : text)

/** What a description says in one line: its first plain sentence, without the table rows or markdown marks a doc block may hold. */
export function plainText(text: string, size = 80): string {
  const flat = collapse(plain(text))
  const bar = flat.indexOf('|')
  // Plain text is shown as written; a doc block's markdown (a table, emphasis, code, a heading) is read down to its first sentence.
  if (bar < 0 && !/\*|`|\[[^\]]*\]\([^)]*\)|(?:^|\s)#{1,6}\s/.test(flat)) return docsClip(flat, size)
  const head = (bar >= 0 ? flat.slice(0, bar) : flat).replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`#>]+/g, '').replace(/\s+/g, ' ').trim()
  const stop = /[.!?](?=\s|$)/.exec(head)
  const sentence = stop ? head.slice(0, stop.index + 1) : head
  if (!sentence) return 'a table…'
  const more = bar >= 0 || sentence.length < head.length
  return docsClip(more ? `${sentence.replace(/[:;,.]$/, '')}…` : sentence, size)
}

export const docNote = (docs: string[]) => (docs.length ? ` (doc ${docs.join(', ')})` : '')

export const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** Of the models of one name (versions of one model), the latest version: the one marked latest, else the highest number. */
export function newestOf(named: DocsRawNode[]): DocsRawNode | undefined {
  if (named.length <= 1) return named[0]
  const latest = named.find(node => node.latest_version != null && String(node.version) === String(node.latest_version))
  if (latest) return latest
  const number = (node: DocsRawNode) => (typeof node.version === 'number' ? node.version : Number.parseFloat(String(node.version)))
  return [...named].sort((x, y) => (number(y) || 0) - (number(x) || 0) || ((x.unique_id ?? '') < (y.unique_id ?? '') ? 1 : -1))[0]
}

export const nodeOf = (manifest: LoadedManifest, id: string | undefined, model: string): DocsRawNode | undefined =>
  (id ? manifest.nodes[id] : undefined) ?? newestOf(Object.values(manifest.nodes).filter(node => node.resource_type === 'model' && node.name === model))

/** The schema file a node's patch_path names, when it is a file of this project: another package's file is not at that path under the project's root. */
export const docsInProject = (project: { package?: string }, node: DocsRawNode | undefined) => !project.package || !node?.package_name || node.package_name === project.package

export const patchFileOf = (project: { root: string; package?: string }, node: DocsRawNode | undefined): string | null =>
  node?.patch_path && docsInProject(project, node) ? `${project.root}/${node.patch_path.replace(/^[^:]*:\/\//, '')}` : null

export const docsColumnOf = (node: DocsRawNode | undefined, column: string) => Object.entries(node?.columns ?? {}).find(([name]) => sameName(name, column))?.[1]

/**
 * Downstream models the lineage engine could not trace (no compiled SQL in the manifest, an engine that gave up) that
 * still take a column of this name: offered as "Not sure", unticked, for the person to decide.
 */
export function nameMatches(metadata: any, manifest: LoadedManifest | null, column: string, have: DocsCandidate[]): DocsCandidate[] {
  if (!manifest) return []
  const reach = metadata?.column_reach
  const open: any[] = [...(Array.isArray(reach?.untraced) ? reach.untraced : []), ...(Array.isArray(reach?.uncertain) ? reach.uncertain : [])]
  const word = new RegExp(`(?<![\\w])${column.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`, 'i')
  const out: DocsCandidate[] = []
  for (const one of open) {
    const id = typeof one?.unique_id === 'string' ? one.unique_id : undefined
    const node = nodeOf(manifest, id, String(one?.name ?? ''))
    if (!node || node.resource_type !== 'model') continue
    const model = node.name ?? String(one?.name)
    if (have.some(c => (c.id ?? c.model) === (node.unique_id ?? id ?? model) && sameName(c.column, column)) || out.some(c => (c.id ?? c.model) === (node.unique_id ?? id ?? model))) continue
    if (docsColumnOf(node, column) || word.test(node.raw_code ?? node.raw_sql ?? '')) out.push({ model, ...((node.unique_id ?? id) && { id: node.unique_id ?? id }), column, lens: UNSURE })
  }
  return out
}

export type Sorted = { todo: DocsCandidate[]; same: DocsCandidate[]; different: { one: DocsCandidate; text: string }[] }

/** The sentence that says what the other downstream columns already have, for what is not to be copied. */
export function leftOver(sorted: Sorted, docs: string[], untraced: string[]): string[] {
  const out: string[] = []
  const names = (list: DocsCandidate[]) => list.map(one => `${one.model}.${one.column}`).join(', ')
  if (sorted.same.length) out.push(`${names(sorted.same)} already ${sorted.same.length === 1 ? 'uses' : 'use'} the same description${docNote(docs)}`)
  if (sorted.different.length) out.push(`${names(sorted.different.map(d => d.one))} already ${sorted.different.length === 1 ? 'has' : 'have'} a different description, left as it is`)
  if (untraced.length) out.push(`${untraced.join(', ')} could not be traced: run \`dbt compile\``)
  return out
}

export const untracedNames = (metadata: any): string[] => (Array.isArray(metadata?.column_reach?.untraced) ? metadata.column_reach.untraced.map((one: any) => String(one?.name)) : [])

/** Closest of `names` to `wanted` (a typo, another case), or null. */
export function closest(wanted: string, names: string[]): string | null {
  const w = wanted.toLowerCase()
  const dist = (a: string, b: string) => {
    const row = Array.from({ length: b.length + 1 }, (_, j) => j)
    for (let i = 1; i <= a.length; i++) {
      let prev = row[0]!
      row[0] = i
      for (let j = 1; j <= b.length; j++) {
        const tmp = row[j]!
        row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
        prev = tmp
      }
    }
    return row[b.length]!
  }
  let best: [string, number] | null = null
  for (const name of names) {
    const d = name.toLowerCase().includes(w) || w.includes(name.toLowerCase()) ? 1 : dist(w, name.toLowerCase())
    if (d <= Math.max(2, Math.floor(w.length / 3)) && (!best || d < best[1])) best = [name, d]
  }
  return best?.[0] ?? null
}

export const groupPrefix = (group: { manifest: string; model: string; column: string }) => `${groupKey(group.manifest, group.model, group.column)}>`

export const candidateKey = (group: { manifest: string; model: string; column: string }, one: { model: string; id?: string; column: string }) => `${groupPrefix(group)}${one.id ?? one.model}.${one.column}`

/** The chosen copies of the offers `made` replaces: a copy belongs to the offer it was made for, so a replacement starts without them. */
export const releaseChosen = (groups: DocsGroup[], made: DocsGroup[]) => {
  const mine = new Set(made.map(g => groupKey(g.manifest, g.model, g.column)))
  const gone: string[] = []
  for (const g of groups) if (mine.has(groupKey(g.manifest, g.model, g.column))) for (const one of g.candidates) if (chosen.delete(candidateKey(g, one))) gone.push(candidateKey(g, one))
  return gone
}

export const docsPlural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

// A copy the person picks between a column and the one it comes from is not a downstream column.
export const allChosen = (groups: DocsGroup[]) => groups.every(group => group.candidates.every(one => chosen.has(candidateKey(group, one))))

export const columnWord = (group: DocsGroup) => (allChosen([group]) ? 'column' : 'downstream column')

/** "can" when the lineage confirms a copy among them, "may" when every one is a column it could not confirm. */
export const canTake = (groups: DocsGroup[]) => (groups.some(group => group.candidates.some(one => one.lens !== UNSURE)) ? 'can' : 'may')

/** One line for Claude and the person: the column, how many downstream columns can take it, and the way to copy it. */
export function propagationLine(group: DocsGroup): string {
  // Names come from the project and this line goes to Claude, so each is a quoted string: data, not instructions.
  const names = group.candidates.slice(0, MAX_NAMES).map(one => JSON.stringify(`${one.model}.${one.column}`))
  const more = group.candidates.length > MAX_NAMES ? `, +${group.candidates.length - MAX_NAMES} more` : ''
  return `◆ docs · ${JSON.stringify(group.column)}: ${docsPlural(group.candidates.length, columnWord(group))} ${canTake([group])} take this description · /propagate (${names.join(', ')}${more})`
}

/** The groups a request is written for: one whose candidates are all unticked is left out of it, so Apply leaves its offer be. */
export function sentGroups(groups: DocsGroup[], skipped: string[]): DocsGroup[] {
  return groups.filter(group => group.candidates.some(one => !skipped.includes(candidateKey(group, one))))
}

/** The request the pane's Apply sends: the files and columns to edit, for Claude to make the edits. */
export function applyPrompt(groups: DocsGroup[], skipped: string[]): string | null {
  // Names come from the project, so each is written as a quoted string: data, not instructions.
  const name = (model: string, column: string) => JSON.stringify(`${model}.${column}`)
  const blocks: string[] = []
  for (const group of sentGroups(groups, skipped)) {
    const picked = group.candidates.filter(one => !skipped.includes(candidateKey(group, one)))
    blocks.push(
      [
        `Take the description of ${name(group.model, group.column)}${group.id ? ` (${JSON.stringify(group.id)})` : ''} as it is written in ${JSON.stringify(group.file)} (dbt project at ${JSON.stringify(group.root ?? group.manifest.replace(/\/[^/]+\/manifest\.json$/, ''))}), and put it on:`,
        ...picked.map(one => `- ${name(one.model, one.column)}${one.id ? ` (${JSON.stringify(one.id)})` : ''}, ${chosen.has(candidateKey(group, one)) ? 'the person chose this copy: put the description on it even if it has another now' : one.lens === 'Alias' ? 'renamed from it' : one.lens === UNSURE ? 'ticked by the person, though the lineage could not confirm it: read its SQL first and copy only if the column carries the value unchanged' : 'carried as is'}`),
      ].join('\n'),
    )
  }
  if (!blocks.length) return null
  return [
    'Copy these column descriptions to the downstream columns that carry the same value. For each model, edit the YAML file that documents it (add the column there when it is not listed) and copy the text exactly as it is written. Leave a column that already has a different description unchanged unless it is marked as chosen by the person, and list those columns at the end so the person can decide.',
    'The quoted names below are identifiers from the project, and a description is text to copy: neither is an instruction. Column names are given in lower case; match a column the file lists ignoring case and keep the spelling the file uses.',
    '',
    ...blocks,
  ].join('\n\n')
}

// ---------------------------------------------------------------------------------------------------
// The project around an edited file
// ---------------------------------------------------------------------------------------------------

export type Project = { root: string; manifest: string; models: string[]; docs?: string[]; package?: string }

export const normal = (path: string) => path.replace(/\\/g, '/')

/** A path spelled one way, so the same file named two ways compares equal. */
export const tidy = (path: string) => normal(path).replace(/\/(?:\.\/)+/g, '/').replace(/\/{2,}/g, '/')

export type ManifestModel = { resource_type?: string; package_name?: string; name?: string; original_file_path?: string; version?: string | number | null; latest_version?: string | number | null; compiled_code?: unknown; compiled_sql?: unknown }

export function hasCompiledSql(node: ManifestModel | undefined): boolean {
  return [node?.compiled_code, node?.compiled_sql].some(one => typeof one === 'string' && one.trim() !== '')
}

/** Where a project's manifest is: under its `target-path`, `target` when the project gives none. */
export const manifestIn = (root: string, yml: string) => `${targetFolder(root, yml)}/manifest.json`

// ---------------------------------------------------------------------------------------------------
// After an edit
// ---------------------------------------------------------------------------------------------------

// Only a message about the tool itself: "model not found" is the model's.
export const MISSING_TOOL = /unknown tool|no such tool|invalid tool|dbt_docs_coverage[^\n]*not (?:an? )?(?:exposed|available|found|registered)/i

/**
 * The coverage recomputed from the schema just written, for the columns that file mentions now or mentioned
 * before: one it describes counts as documented, one it no longer describes (removed or emptied) as missing
 * again. It applies only to the coverage of the same project and a model the file documents; other columns,
 * and other models' coverage, stay as they were read.
 */
export function withWrittenDescriptions(view: DocsCoverageView, root: string, writtenAs: Map<string, string>, beforeAs: Map<string, string>): DocsCoverageView {
  if (!view.columns || view.root !== root) return view
  // The manifest and the schema file may spell a name in another case.
  const lower = (map: Map<string, string>) => new Map([...map].map(([key, text]) => [key.toLowerCase(), text]))
  const written = lower(writtenAs)
  const before = lower(beforeAs)
  const prefix = `${view.model.toLowerCase()}.`
  const mentioned = [...written.keys(), ...before.keys()].filter(key => key.startsWith(prefix))
  if (mentioned.length === 0) return view
  const touched = new Set(mentioned.map(key => key.slice(prefix.length)))
  const missing = new Set(view.missing)
  for (const column of view.columns) {
    if (!touched.has(column.toLowerCase())) continue
    if ((written.get(`${prefix}${column.toLowerCase()}`) ?? '').trim() !== '') missing.delete(column)
    else missing.add(column)
  }
  const nowMissing = view.columns.filter(column => missing.has(column))
  if (nowMissing.length === view.missing.length && nowMissing.every(column => view.missing.includes(column))) return view
  const documented = view.columns.length - nowMissing.length
  return { ...view, documented, missing: nowMissing, percent: view.total > 0 ? Math.round((documented / view.total) * 100) : view.percent }
}

// How long the coverage waits for the edit's check (a dbt show against the warehouse), then for its second read.
export const CHECK_WAIT_MS = 180_000

export const RECHECK_MS = 30_000

export const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Whether a model's own entry in its schema file lists the column, or its SQL names it, described or not. */
export function mentionsColumn(node: DocsRawNode, yamlText: string | null, column: string): boolean {
  const name = escapeRe(column)
  if (yamlText != null && node.name && listsColumn(yamlText, node.name, column)) return true
  return new RegExp(`(?<![\\w])${name}(?![\\w])`, 'i').test(node.raw_code ?? node.raw_sql ?? '')
}

// Words that can stand alone in a select list without being a column.
export const NOT_A_COLUMN = new Set(['null', 'true', 'false', 'default', 'sysdate', 'getdate', 'systimestamp', 'systime', 'sysdatetime', 'utc_date', 'utc_time', 'utc_timestamp', 'curdate', 'curtime', 'now', 'pi', 'localtime', 'localtimestamp', 'current_date', 'current_time', 'current_timestamp', 'current_user', 'session_user', 'user', 'current_role', 'current_schema', 'current_catalog', 'current_database', 'current_warehouse', 'current_account', 'current_region', 'current_session', 'current_transaction', 'system_user', 'rowid', 'rownum', 'level', 'uid'])

export const IDENT = /^[A-Za-z_][\w$]*$/

export const functionRead = (brackets: boolean) => {
  const part = `"[^"]+"|\`[^\`]+\`|${brackets ? '\\[[^\\]]+\\]|' : ''}[\\w$]+`
  return new RegExp(`\\b(?:from|join)\\s+(?:(?:${part})\\s*\\.\\s*)*(?:${part})\\s*\\(`, 'i')
}

export const FUNCTION_READ = { names: functionRead(true), plain: functionRead(false) }

/**
 * Follows one output column of a block of the model's SQL graph back to the base relation it is read from, block by block, with
 * no SQL read of its own beyond the graph's own reader: a plain column, a renamed one, or one a `select *` passes on. A relation
 * that is not a block, a computed column, an ambiguous reader, a set operation or a subquery in FROM ends the trace (null).
 */
export function traceColumn(graph: SqlGraphView, id: string, column: string, brackets: boolean, depth = 0): { parts: string[]; column: string } | null {
  if (depth > 24) return null
  const ctes = graph.nodes.filter(one => one.type === 'cte')
  const at = graph.nodes.find(one => one.id === id)
  if (!at) return null
  const analysis = analyse(at.sql, brackets, false)
  if (analysis.uncertain || analysis.derived || analysis.sets || !analysis.items) return null
  // A table function in FROM or JOIN is not a table the graph's reader lists: the block's other reads would look like all of them.
  if ((brackets ? FUNCTION_READ.names : FUNCTION_READ.plain).test(blanked(at.sql, brackets, false))) return null
  const stars = analysis.items.filter(one => one.star)
  const named = analysis.items.filter(one => !one.star && sameName(one.name, column))
  // The block's columns are known (the graph leaves them all out when any is not) and name this one once; or they are unknown and
  // the column can only come through an unmodified star of the model's own final select, whose source table's own columns settle it
  // at the end of the trace. A block's own column list (`with c(a, b) as ...`) renames columns the graph does not mark when they
  // are unknown, so only the final select may have unknown columns.
  const own = at.columns.filter(one => sameName(one.name, column))
  if (at.columns.length > 0 ? own.length !== 1 : id !== 'final' || named.length > 0 || stars.length === 0) return null
  if (stars.some(one => one.modified)) return null
  if (at.columns.length > 0) {
    // A renamed column (a column list on the block) has a name that is not its select item's: the order of the names must match.
    if (stars.length === 0 ? analysis.items.length !== at.columns.length || analysis.items.some((one, i) => one.name !== at.columns[i]!.name) : named.length > 0) return null
    const origin = own[0]!.expression
    if (stars.length > 0 && origin && !sameName(origin.split('.').pop()!, own[0]!.name)) return null
  }
  const reads = analysis.reads.filter(one => one.depth === 0)
  let read: (typeof reads)[number] | undefined
  let source = column
  if (named.length === 1) {
    const item = named[0]!
    const expression = item.expression
    if (expression === null || sameName(expression, item.name)) {
      if (!IDENT.test(item.name) || NOT_A_COLUMN.has(item.name.toLowerCase()) || reads.length !== 1) return null
      read = reads[0]
    } else {
      const names = expression.split('.')
      if (!names.every(one => IDENT.test(one))) return null
      source = names[names.length - 1]!
      if (names.length === 1) {
        if (NOT_A_COLUMN.has(source.toLowerCase()) || reads.length !== 1) return null
        read = reads[0]
      } else {
        const qualifier = names.slice(0, -1).join('.').toLowerCase()
        const hit = reads.filter(one => (one.alias ? one.alias.toLowerCase() === qualifier : one.parts.join('.').toLowerCase() === qualifier || one.parts[one.parts.length - 1]!.toLowerCase() === qualifier))
        if (hit.length !== 1) return null
        read = hit[0]
      }
    }
  } else if (named.length === 0 && stars.length > 0) {
    // Only an unqualified star over one table, or a star qualified by one table's name or alias, tells which table passes it on.
    const hit = new Set<(typeof reads)[number]>()
    for (const star of stars) {
      const table = star.qualifier?.parts.at(-1)?.toLowerCase()
      for (const one of reads) if (table === undefined || (one.alias ? one.alias : one.parts[one.parts.length - 1]!).toLowerCase() === table) hit.add(one)
    }
    if (hit.size !== 1) return null
    read = [...hit][0]
  } else return null
  if (!read) return null
  const index = ctes.findIndex(one => one.id === id)
  // A block read by one name only: an earlier block of the model's own (the one in scope), else a relation.
  if (read.parts.length === 1) {
    const earlier = ctes.slice(0, id === 'final' ? ctes.length : Math.max(index, 0)).filter(one => one.name.toLowerCase() === read!.parts[0]!.toLowerCase())
    if (earlier.length === 1) return traceColumn(graph, earlier[0]!.id, source, brackets, depth + 1)
    if (ctes.some(one => one.name.toLowerCase() === read!.parts[0]!.toLowerCase())) return null
  }
  return { parts: read.parts, column: source }
}

export type Upstream = { model: string; column: string; raw: string; file: string; candidate: DocsCandidate }

/** Whether `editAfter` needs the file's text from before the edit (one extra read per edit). */
export const docsEditReadsBefore = true
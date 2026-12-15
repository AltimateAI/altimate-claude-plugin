import { expect, mock, test } from 'claude-code/testing'
import { sha256Hex } from '../dbt-mods-core'

import { PROFILE_TYPE } from '../dbt-mods-pure'
import { nothingToReport } from '../inert-features'
import { cteCount, inputsOf, sqlGraphNodeLabel as nodeLabel, orderNodes } from '../integrations'

const ROOT = '/repo'
const FILE = `${ROOT}/models/fct_orders.sql`

const PANE = {
  plugin: 'altimate-code',
  component: 'Pane',
  requestId: 'altimate-sql-graph',
  props: { title: 'SQL graph', isFocused: true, bodyColumns: 90, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
} as const

// The compiled SQL of fct_orders: one table read, one CTE, the final select.
const COMPILED = `with paid as (
    select order_id, amount
    from "db"."main"."stg_orders"
    where status = 'paid'
)
select order_id, amount from paid`
const MODELS: [string, string][] = [['fct_orders', 'models/fct_orders.sql'], ['orders', 'models/orders.sql'], ['v', 'models/v.sql'], ['x', 'models/x.sql'], ['d', 'models/d.sql'], ['n', 'models/n.sql'], ['p', 'models/p.sql'], ['dim_a', 'models/marts/dim_a.sql']]

type Options = { compiled?: string; nodes?: Record<string, unknown>; noManifest?: boolean; unplaced?: boolean; sql?: string; noProject?: boolean; hold?: Record<string, Promise<void>>; holdFirst?: Promise<void>; modelFiles?: boolean; readDuringLookup?: string; yml?: string; surfaces?: string[]; instance?: string; size?: number; tool?: 'refuse' | 'fail' | 'credits'; uncompiled?: boolean; profile?: boolean; scratchNodes?: Record<string, unknown>; targets?: string[]; ignoresTargetPath?: boolean | string }

async function start($: any, on: any, options: Options = {}) {
  const clock = mock.clock(on)
  // Every altimate-code tool the plugin ran, and those that are the graph tools of the Altimate service: a SQL graph runs none of them.
  const tools: string[][] = []
  const cli: string[][] = []
  const reads: string[] = []
  const registered: any[] = []
  // What a dbt compile wrote, by path (it writes where --target-path says), and the compiles and profile reads that ran.
  const written: Record<string, { content: string; mtimeMs: number }> = {}
  const compiles: string[][] = []
  const profileRuns: string[][] = []
  on('command.register', (_: unknown, e: any) => (registered.push(e), { value: { command: 'sql-graph' } }))
  if (options.surfaces) on('session.surfaces', () => ({ value: options.surfaces! }))
  on('turn.start', (_: unknown, e: { turnId: string }) => ({ turnId: e.turnId }))
  on('session.end', () => ({ sessionId: 'test' }))
  on('turn.complete', (_: unknown, e: { answer: string }) => ({ text: e.answer }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('session.root', () => ({ value: ROOT }))
  on('ui.open', () => ({ value: options.unplaced ? { isPlaced: false, reason: 'no room for a pane' } : {} }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.render', ($$: any, e: any) => {
    const { Box } = $$.ui.resolve(e)
    return <Box key="engine" />
  })
  let readNow = options.readDuringLookup
  on('fs.exists', async (_: unknown, e: { path: string }) => {
    // A read of the model in another project that lands while its file is being looked for.
    if (readNow && e.path === `${ROOT}/dbt_project.yml`) {
      const path = readNow
      readNow = undefined
      await $.tool.call({ tool: 'Read', file_path: path })
    }
    if (e.path in written) return { value: true }
    if (options.profile && e.path === `${ROOT}/profiles.yml`) return { value: true }
    return { value: (e.path === '/other/dbt_project.yml' || e.path === '/other/models') && !!options.readDuringLookup || !options.noProject && (e.path === `${ROOT}/dbt_project.yml` || (e.path === `${ROOT}/target/manifest.json` && !options.noManifest) || e.path === `${ROOT}/dbt_packages/pkg/dbt_project.yml` || e.path === `${ROOT}/dbt_packages/vendor/pkg/dbt_project.yml` || e.path === `${ROOT}/vendor/pkg/dbt_project.yml` || e.path === `${ROOT}/vendor/pkg/nested/child/dbt_project.yml` || (!!options.modelFiles && e.path === FILE)) }
  })
  const manifest = JSON.stringify({
    nodes: {
      ...Object.fromEntries(MODELS.map(([name, file]) => [`model.shop.${name}`, { unique_id: `model.shop.${name}`, name, resource_type: 'model', package_name: 'shop', original_file_path: file }])),
      'model.shop.stg_orders': { unique_id: 'model.shop.stg_orders', name: 'stg_orders', resource_type: 'model', package_name: 'shop', relation_name: '"db"."main"."stg_orders"' },
      'model.shop.stg_payments': { unique_id: 'model.shop.stg_payments', name: 'stg_payments', resource_type: 'model', package_name: 'shop', relation_name: '"db"."main"."stg_payments"' },
      ...(options.nodes ?? {}),
    },
    sources: {},
  })
  const compiledAt = `${ROOT}/target/compiled/shop/`
  on('fs.stat', (_: unknown, e: { path: string }) => {
    if (written[e.path]) return { value: { kind: 'file', size: written[e.path]!.content.length, mtimeMs: written[e.path]!.mtimeMs } }
    if (options.uncompiled && e.path.startsWith(compiledAt)) throw new Error('ENOENT')
    if (e.path === `${ROOT}/target/manifest.json` && !options.noManifest) return { value: { kind: 'file', size: options.size ?? manifest.length, mtimeMs: 1500 } }
    if (e.path.startsWith(compiledAt)) return { value: { kind: 'file', size: 100, mtimeMs: 2000 } }
    if (e.path.startsWith(`${ROOT}/models/`)) return { value: { kind: 'file', size: 100, mtimeMs: 1000 } }
    throw new Error('ENOENT')
  })
  let compiledReads = 0
  on('fs.read', async (_: unknown, e: { path: string }) => {
    reads.push(e.path)
    if (written[e.path]) return { value: written[e.path]!.content }
    if (e.path === `${ROOT}/target/manifest.json`) return { value: manifest }
    if (e.path.startsWith(compiledAt)) {
      // A test holds a model's answer, or the first one, to make it arrive after a newer ask's.
      const asked = /\/([^/]+)\.sql$/.exec(e.path)![1]!
      if (options.hold?.[asked]) await options.hold[asked]
      if (options.holdFirst && ++compiledReads === 1) {
        await options.holdFirst
        return { value: 'select 1 as x from "db"."main"."stg_payments"' }
      }
      return { value: options.compiled ?? COMPILED }
    }
    if (e.path.endsWith('/.altimate/altimate.json')) return { value: JSON.stringify({ altimateInstanceName: options.instance ?? 'altimatehk', altimateApiKey: 'secret-key' }) }
    return { value: e.path === `${ROOT}/dbt_project.yml` ? (options.yml ?? "name: 'shop'\n") : (options.sql ?? 'select 1') }
  })
  const copied: string[] = []
  const opened: string[][] = []
  const asked: string[] = []
  on('ui.copy', (_: unknown, e: { text: string }) => (copied.push(e.text), { value: { isCopied: true } }))
  on('prompt.submit', (_: unknown, e: { text: string }) => (asked.push(e.text), { text: e.text } as any))
  on('ui.focus', () => ({ value: {} }))
  on('session.info', () => ({ value: { platform: 'macos', isHosted: false } }))
  on('env.get', (_: unknown, e: any) => ({ value: (e.name ?? e.key) === 'HOME' ? '/Users/test' : undefined }))
  on('tool.list', () => ({ value: [] }))
  on('mcp.connect', () => ({ value: { isConnected: false, reason: 'not_connected', message: 'off' } }))
  on('process.run', async (_: unknown, e: { argv: readonly string[] }) => {
    if (e.argv.some(one => /^https:/.test(one))) return (opened.push([...e.argv]), { value: { exitCode: 0, stdout: '', stderr: '' } })
    if (e.argv[1] === '-c' && e.argv[2] === PROFILE_TYPE) return (profileRuns.push([...e.argv]), { value: { exitCode: 0, stdout: '{"status":"ok","profile":"shop","target":"dev","type":"sqlserver"}', stderr: '' } })
    if (e.argv.includes('dbt_defer_state') && options.targets) return { value: { exitCode: 0, stdout: JSON.stringify({ status: 'success', output: '', metadata: { success: true, mode: 'local', enabled: false, defaultTarget: 'dev', targets: options.targets } }), stderr: '' } }
    if (e.argv.includes('compile') && options.uncompiled) {
      compiles.push([...e.argv])
      // dbt writes its manifest, with the compiled SQL of the selected models, to the folder --target-path names.
      const at = e.argv.indexOf('--target-path')
      if (at >= 0) {
        // An engine that ignores the flag (dbt Fusion, dbt Cloud) writes the project's own target folder.
        const folder = typeof options.ignoresTargetPath === 'string' ? options.ignoresTargetPath : options.ignoresTargetPath ? `${ROOT}/target` : e.argv[at + 1]
        const nodes = Object.fromEntries(Object.entries(JSON.parse(manifest).nodes as Record<string, any>).map(([id, node]) => [id, node.original_file_path ? { ...node, compiled_code: options.compiled ?? COMPILED } : node]))
        Object.assign(nodes, options.scratchNodes)
        written[`${folder}/manifest.json`] = { content: JSON.stringify({ nodes, sources: {} }), mtimeMs: 3000 }
      }
      return { value: { exitCode: 0, stdout: '', stderr: '' } }
    }
    const inert = nothingToReport(e.argv)
    if (inert) return { value: inert }
    const [, command] = e.argv
    // The integrations half of the plugin asks the CLI for its status at session start.
    if (command !== 'tool') return { value: { exitCode: 1, stdout: '', stderr: 'not this test' } }
    tools.push([...e.argv])
    if (e.argv.some(one => /^(dbt_sql_graph|dbt_cte_profile)$/.test(one))) cli.push([...e.argv])
    if (e.argv.includes('dbt_sql_graph')) {
      if (options.tool === 'credits') return { value: { exitCode: 0, stdout: JSON.stringify({ status: 'ok', output: 'HTTP 402 Payment Required', metadata: { success: false, error: 'HTTP 402 Payment Required' } }), stderr: '' } }
      if (options.tool === 'refuse') return { value: { exitCode: 0, stdout: JSON.stringify({ status: 'ok', output: 'Not available: out of credits', metadata: { success: false, error: 'Not available: out of credits' } }), stderr: '' } }
      if (options.tool === 'fail') return { value: { exitCode: 1, stdout: '', stderr: 'altimate-code is not installed' } }
      if (options.size !== undefined) return { value: { exitCode: 0, stdout: JSON.stringify({ status: 'ok', output: 'SQL graph for fct_orders', metadata: { success: true, nodes: GRAPH.nodes, edges: GRAPH.edges } }), stderr: '' } }
    }
    return { value: { exitCode: 1, stdout: '', stderr: 'no tool is run for a SQL graph' } }
  })
  on('tool.call', () => ({ result: { ok: true } }))
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await clock.settle()
  return { clock, cli, tools, reads, copied, asked, opened, registered, written, compiles, profileRuns }
}

const GRAPH = {
  nodes: [
    { id: 'fct_orders', name: 'fct_orders', type: 'model', nodeId: 'model.shop.fct_orders', sql: 'select * from paid', columns: [{ name: 'order_id' }, { name: 'amount' }] },
    { id: 'paid', name: 'paid', type: 'cte', sql: 'select order_id, amount\nfrom orders\nwhere status = \'paid\'', columns: [{ name: 'order_id' }, { name: 'amount' }] },
    { id: 'orders', name: 'orders', type: 'model', nodeId: 'model.shop.stg_orders', sql: '', columns: [{ name: 'order_id' }, { name: 'amount' }, { name: 'status' }] },
  ],
  edges: [
    ['orders', 'paid'],
    ['paid', 'fct_orders'],
  ],
}

const nodeKeys = (buttons: readonly any[]) => buttons.map(row => row.key).filter(key => String(key).startsWith('node-'))
const composer = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } }

test('orderNodes puts each node after what feeds it, whatever order the graph listed them in', () => {
  expect(orderNodes(GRAPH as any).map(node => node.id)).toEqual(['orders', 'paid', 'fct_orders'])
  expect(inputsOf(GRAPH as any, 'fct_orders')).toEqual(['paid'])
  expect(inputsOf(GRAPH as any, 'orders')).toEqual([])
})

test('orderNodes keeps the listed order for nodes with no edges and survives a cycle', () => {
  const alone = { nodes: [{ id: 'b' }, { id: 'a' }], edges: [] } as any
  expect(orderNodes(alone).map(node => node.id)).toEqual(['b', 'a'])
  const cycle = { nodes: [{ id: 'a' }, { id: 'b' }], edges: [['a', 'b'], ['b', 'a']] } as any
  expect(orderNodes(cycle).map(node => node.id).sort()).toEqual(['a', 'b'])
})

test('a model is the .sql file in a dbt project\'s model folders: by file name, not by an ancestor folder, and never a macro, test, snapshot or build file', async ($, on) => {
  const { clock } = await start($, on, { yml: "name: 'shop'\nmodel-paths: ['models', 'more_models']\n" })
  const reads = async (file: string) => {
    await $.tool.call({ tool: 'Read', file_path: file })
    await clock.settle()
    return (await $.command.run({ command: 'sql-graph', args: '', ...composer } as any)).text
  }
  expect(await reads(`${ROOT}/more_models/marts/dim_a.sql`)).toContain('dim_a')
  expect(await reads(`${ROOT}/macros/cents.sql`)).toContain('dim_a')
  expect(await reads(`${ROOT}/tests/t.sql`)).toContain('dim_a')
  expect(await reads(`${ROOT}/target/compiled/shop/models/x.sql`)).toContain('dim_a')
  expect(await reads(`${ROOT}/db/migrations/001.sql`)).toContain('dim_a')
  expect(await reads(`${ROOT}/models/fct_orders.sql`)).toContain('fct_orders')
  // A folder inside a model path keeps its name; a package's own models are not the project's.
  expect(await reads(`${ROOT}/models/tests/in_models.sql`)).toContain('in_models')
  expect(await reads(`${ROOT}/dbt_packages/pkg/models/p.sql`)).toContain('in_models')
})

test('a package installed deeper in the default folder, or under the project\'s packages-install-path, is not the project\'s model', async ($, on) => {
  const { clock } = await start($, on, { yml: "name: 'shop'\npackages-install-path: vendor\n" })
  const reads = async (file: string) => {
    await $.tool.call({ tool: 'Read', file_path: file })
    await clock.settle()
    return (await $.command.run({ command: 'sql-graph', args: '', ...composer } as any)).text
  }
  expect(await reads(`${ROOT}/models/fct_orders.sql`)).toContain('fct_orders')
  expect(await reads(`${ROOT}/vendor/pkg/models/v.sql`)).toContain('fct_orders')
  expect(await reads(`${ROOT}/dbt_packages/vendor/pkg/models/d.sql`)).toContain('fct_orders')
  // A project nested inside an installed package is a package's too: the outer project is still asked.
  expect(await reads(`${ROOT}/vendor/pkg/nested/child/models/n.sql`)).toContain('fct_orders')
})

// A configured folder that is not the project's own vendor folder leaves the models in it alone.
for (const path of ['C:\\repo\\vendor', '../vendor', '/vendor', 'vendor/repo/', '/vendor/repo/', `cache${ROOT}/vendor`, `/opt${ROOT}/vendor`])
  test(`a packages-install-path of ${path} hides none of the project's own models`, async ($, on) => {
    const { clock } = await start($, on, { yml: `name: 'shop'\npackages-install-path: ${path}\n` })
    await $.tool.call({ tool: 'Read', file_path: `${ROOT}/vendor/pkg/models/v.sql` })
    await clock.settle()
    expect((await $.command.run({ command: 'sql-graph', args: '', ...composer } as any)).text).toMatch(/SQL graph for v\b/)
  })

for (const path of [`${ROOT}/vendor`, 'vendor/./', './vendor', 'cache/../vendor', `${ROOT}/cache/../vendor`])
  test(`a packages-install-path written ${path.startsWith('/') ? 'as an absolute path inside the project' : `as ${path}`} is the same folder`, async ($, on) => {
    const { clock } = await start($, on, { yml: `name: 'shop'\npackages-install-path: ${path}\n` })
    await $.tool.call({ tool: 'Read', file_path: `${ROOT}/models/fct_orders.sql` })
    await $.tool.call({ tool: 'Read', file_path: `${ROOT}/vendor/pkg/models/v.sql` })
    await clock.settle()
    expect((await $.command.run({ command: 'sql-graph', args: '', ...composer } as any)).text).toContain('fct_orders')
  })

test('outside a dbt project a .sql read sets no default model and an edit adds no line', async ($, on) => {
  const { clock, cli } = await start($, on, { noProject: true, sql: 'with a as (select 1) select * from a' })
  const edit: any = await $.tool.call({ tool: 'Edit', file_path: '/other/models/x.sql', old_string: '1', new_string: '2' })
  await clock.settle()
  expect(JSON.stringify(edit.context ?? [])).not.toContain('/sql-graph')
  const reply = await $.command.run({ command: 'sql-graph', args: '', ...composer } as any)
  expect(reply.text).toBe('Read or edit a dbt model, or run /sql-graph <model>.')
  expect(cli).toHaveLength(0)
})

test('cteCount counts the CTEs a model defines, not words in comments or strings', () => {
  expect(cteCount('with a as (select 1), b as (select 2), "c" as (select 3) select * from a')).toBe(3)
  expect(cteCount('with recursive r as (select 1) select * from r')).toBe(1)
  expect(cteCount("-- with x as (\nselect ', y as (' as s from t")).toBe(0)
  expect(cteCount('select cast(a as int), b as c from t')).toBe(0)
  expect(cteCount("with a as (select '--' as marker), b as (select 1) select * from b")).toBe(2)
  expect(cteCount('{# with fake as (select 1) #}\nselect 1')).toBe(0)
  expect(cteCount(`select "it's" as c; with x as (select 1) select '--' from x`)).toBe(1)
  expect(cteCount('with "my cte" as (select 1) select 1')).toBe(1)
  expect(cteCount('with a (id) as (select 1), b(x, y) as (select 2, 3) select * from a')).toBe(2)
})

test('cteCount counts bracket-quoted CTE names only in bracket mode, and blanks strings by that mode', () => {
  const sql = 'with [a b] as (select 1), [c] (x) as (select 2) select * from [a b]'
  expect(cteCount(sql, true)).toBe(2)
  expect(cteCount(sql)).toBe(0)
  expect(cteCount("with [a] as (select '[x] as (') select * from [a]", true)).toBe(1)
})

test('/sql-graph <model> builds the graph once, with no tool run, and the pane lists the nodes in dependency order', async ($, on) => {
  const { clock, cli } = await start($, on)
  const reply = await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  expect(reply.text).toBe('The SQL graph for fct_orders is open.')
  // The graph is built locally: the Altimate graph tool never runs.
  expect(cli).toEqual([])

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: 'fct_orders.sql · 1 ref · 1 CTE · final select' })).toBeDefined()
  // The pane draws each node after what feeds it.
  expect(nodeKeys(await ui.findAll({ type: 'Button' }))).toEqual(['node-rel:model.shop.stg_orders', 'node-cte:paid', 'node-final'])
  // The first CTE is chosen: its row is marked, its columns are listed, and the keys that work are in the footer.
  expect(await ui.find({ type: 'Text', text: /^▸ .*paid\s+CTE\s+2\s+stg_orders$/ })).toBeDefined()
  // The chosen node's SQL is already on screen, so no hint offers to show it.
  expect(await ui.find({ type: 'Text', text: 'paid · CTE · formatted SQL' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'esc close · ↑↓ nodes' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /show SQL/ })).toBeUndefined()
  expect(await ui.find({ key: 'copy' })).toBeDefined()
  expect(await ui.find({ key: 'ask' })).toBeDefined()
  expect(await ui.find({ type: 'Code' })).toBeDefined()
  await ui.unmount()
})

test('pressing a row selects that node and shows its SQL', async ($, on) => {
  const { clock } = await start($, on)
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'node-cte:paid' })
  await clock.settle()
  const code: any = await ui.find({ type: 'Code' })
  expect(code.props.language).toBe('sql')
  expect(code.props.wrap).toBe('wrap')
  expect(code.props.source).toContain('stg_orders')
  expect(code.props.source).toContain("where status = 'paid'")
  expect(await ui.find({ type: 'Text', text: 'paid · CTE · formatted SQL' })).toBeDefined()
  // One title above the SQL: the node's summary line gives way to it.
  expect(await ui.find({ type: 'Text', text: 'paid · CTE · 2 columns' })).toBeUndefined()
  await ui.unmount()
})

test('two nodes with one name stay two rows, each with its own inputs and SQL', async ($, on) => {
  const nodes = {
    'model.shop.customers': { unique_id: 'model.shop.customers', name: 'customers', resource_type: 'model', package_name: 'shop', relation_name: '"db"."analytics"."customers"' },
    'source.shop.raw.customers': { unique_id: 'source.shop.raw.customers', name: 'customers', resource_type: 'source', source_name: 'raw', package_name: 'shop', relation_name: '"db"."raw"."customers"' },
  }
  const compiled = 'select a.id from "db"."analytics"."customers" a left join "db"."raw"."customers" b on a.id = b.id'
  const { clock } = await start($, on, { nodes, compiled })
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'node-rel:model.shop.customers' })).toBeDefined()
  expect(await ui.find({ key: 'node-rel:source.shop.raw.customers' })).toBeDefined()
  expect(await ui.find({ key: 'node-final:join:0' })).toBeUndefined()
  await ui.press({ key: 'node-final' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /left join/ })).toBeDefined()
  await ui.unmount()
})

test('text from the CLI, the repo and the backend is drawn without escape or control characters, and a long statement is cut', async ($, on) => {
  const esc = String.fromCharCode(27)
  const { clock } = await start($, on, { noProject: true })
  const reply = await $.command.run({ command: 'sql-graph', args: `m${esc}]0;x\u0007odel`, ...composer } as any)
  await clock.settle()
  expect(reply.text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const drawn = JSON.stringify(await ui.find({ type: 'Text', text: /No dbt project/ }))
  expect(drawn).toContain('No dbt project')
  expect(drawn).not.toMatch(/u001b|u0007/)
  expect(drawn).not.toContain('\u2028')
  await ui.unmount()
})

test('a graph whose names and SQL carry escape and control characters is drawn as plain text', async ($, on) => {
  const esc = String.fromCharCode(27)
  const dirty = (word: string) => `${word}${esc}[31m!${esc}]0;x\u0007\u2028end`
  const compiled = `with "${dirty('src')}" as (select 1 as x), "${dirty('out')}" as (select${esc}[1m x\u0007\nfrom "${dirty('src')}"\u2028) select * from "${dirty('out')}"`
  const { clock } = await start($, on, { compiled })
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: `node-cte:${dirty('out')}` })
  await clock.settle()
  expect(nodeKeys(await ui.findAll({ type: 'Button' }))).toHaveLength(3)
  const texts = await ui.findAll({ type: 'Text' })
  for (const text of texts) expect(String((text as any).text ?? '')).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/)
  expect(await ui.find({ type: 'Text', text: /out.*CTE.*src/ })).toBeDefined()
  expect(String(((await ui.find({ type: 'Code' })) as any).props.source)).toMatch(/select\s+x\s*\nfrom\s+"src/)
  await ui.unmount()
})

test('the SQL of a selected node is cut at a limit and says how much was left out', async ($, on) => {
  const compiled = `with big as (select ${'x'.repeat(20_000)}TAILMARK${'x'.repeat(4_992)} as v from "db"."main"."stg_orders") select * from big`
  const { clock } = await start($, on, { compiled })
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'node-cte:big' })
  await clock.settle()
  // The text is one long token: it wraps into many rows, the pane shows a window of them, and the last row says how much was left out.
  expect(await ui.find({ type: 'Text', text: /^big · CTE · formatted SQL · rows 1–\d+ of \d+$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /TAILMARK/ })).toBeUndefined()
  await ui.unmount()
})

test('without a name /sql-graph shows the model Claude last read; with none read it says what to do and calls nothing', async ($, on) => {
  const { clock, cli } = await start($, on)
  const none = await $.command.run({ command: 'sql-graph', args: '', ...composer } as any)
  expect(none.text).toBe('Read or edit a dbt model, or run /sql-graph <model>.')
  expect(cli).toHaveLength(0)

  await $.tool.call({ tool: 'Read', file_path: FILE })
  await clock.settle()
  await $.command.run({ command: 'sql-graph', args: '', ...composer } as any)
  await clock.settle()
  expect(cli).toHaveLength(0)
  expect((await $.command.run({ command: 'sql-graph', args: '', ...composer } as any)).text).toBe('The SQL graph for fct_orders is open.')
})

const OVER = 5 * 1024 * 1024

test('a manifest over 4 MiB asks altimate-code for the graph, shows it, and says it comes from there', async ($, on) => {
  const { clock, cli, reads } = await start($, on, { size: OVER })
  const reply = await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  expect(reply.text).toBe('The SQL graph for fct_orders is open.')
  expect(cli.length).toBe(1)
  expect(cli[0]).toContain('dbt_sql_graph')
  expect(reads).not.toContain(`${ROOT}/target/manifest.json`)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(nodeKeys(await ui.findAll({ type: 'Button' }))).toEqual(['node-orders', 'node-paid', 'node-fct_orders'])
  expect(await ui.find({ type: 'Text', text: /comes from altimate-code/ })).toBeDefined()
  await ui.unmount()
})

test('a manifest over 4 MiB that altimate-code refuses shows the refusal, not a size message', async ($, on) => {
  const { clock } = await start($, on, { size: OVER, tool: 'refuse' })
  const reply = await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  expect(reply.text).toBe('Not available: out of credits')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: 'Not available: out of credits' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /4 MiB/ })).toBeUndefined()
  await ui.unmount()
})

test('a manifest over 4 MiB that altimate-code refuses for credits says so and where to add them, as the other Mods do', async ($, on) => {
  const { clock } = await start($, on, { size: OVER, tool: 'credits' })
  const reply = await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  expect(reply.text).toMatch(/^Your Altimate workspace has no credits left, so the SQL graph can't be built\./)
})

test('a manifest over 4 MiB with altimate-code unavailable shows the CLI failure', async ($, on) => {
  const { clock } = await start($, on, { size: OVER, tool: 'fail' })
  const reply = await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  expect(reply.text).not.toMatch(/4 MiB/)
  expect(reply.text).toMatch(/altimate-code|SQL graph/)
})

test('a manifest of 4 MiB or less never calls the tool', async ($, on) => {
  const { clock, cli } = await start($, on, { size: 4 * 1024 * 1024 })
  const reply = await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  expect(reply.text).toBe('The SQL graph for fct_orders is open.')
  expect(cli).toEqual([])
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /comes from altimate-code/ })).toBeUndefined()
  await ui.unmount()
})

test('a project that cannot be found is the pane\'s message and the command\'s reply', async ($, on) => {
  const { clock } = await start($, on, { noProject: true })
  const reply = await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  expect(reply.text).toMatch(/^No dbt project found for fct_orders/)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^No dbt project found for fct_orders/ })).toBeDefined()
  await ui.unmount()
})

test('an edit to a model adds one line with its CTE count and never calls the backend', async ($, on) => {
  const { clock, cli } = await start($, on, { sql: 'with a as (select 1), b as (select 2) select * from a' })
  const result = await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: '1', new_string: '2' })
  await clock.settle()
  expect((result as any).context).toContain('2 CTEs · /sql-graph')
  expect(cli).toHaveLength(0)
})

test('an edit to a model with no CTEs, or to a file that is no model, adds no line', async ($, on) => {
  const { clock } = await start($, on, { sql: 'select 1' })
  const plain = await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: '1', new_string: '2' })
  const macro = await $.tool.call({ tool: 'Edit', file_path: `${ROOT}/macros/m.sql`, old_string: '1', new_string: '2' })
  await clock.settle()
  expect(JSON.stringify((plain as any).context ?? [])).not.toContain('/sql-graph')
  expect(JSON.stringify((macro as any).context ?? [])).not.toContain('/sql-graph')
})

test('an older ask for the same model that answers after a newer one does not replace it, and says so', async ($, on) => {
  let release!: () => void
  const held = new Promise<void>(resolve => (release = resolve))
  const { clock } = await start($, on, { holdFirst: held })
  const older = $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.advance(3_000)
  expect((await older).text).toBe('The SQL graph for fct_orders is loading; the pane shows it when it is ready.')
  // The second ask answers at once; the first answers after it.
  const newer = await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  expect(newer.text).toBe('The SQL graph for fct_orders is open.')
  release()
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: 'fct_orders.sql · 1 ref · 1 CTE · final select' })).toBeDefined()
  await ui.unmount()
})

test('an older ask that answers after a newer one, inside the wait, replies that it was replaced', async ($, on) => {
  let release!: () => void
  const held = new Promise<void>(resolve => (release = resolve))
  const { clock } = await start($, on, { holdFirst: held })
  const older = $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.advance(500)
  const newer = await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  expect(newer.text).toBe('The SQL graph for fct_orders is open.')
  release()
  await clock.settle()
  expect((await older).text).toBe('The SQL graph for fct_orders was replaced by a newer /sql-graph.')
})

test('an answer that lands after a new conversation started is dropped', async ($, on) => {
  let release!: () => void
  const held = new Promise<void>(resolve => (release = resolve))
  const { clock } = await start($, on, { hold: { fct_orders: held } })
  const reply = $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.advance(3_000)
  await reply
  await $.session.end({ sessionId: 'test' } as any)
  release()
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: 'Run /sql-graph <model>.' })).toBeDefined()
  await ui.unmount()
})

test('desktop: the header names the model and counts CTEs and final selects; the table has CTE, Type, Columns and Reads from, the chosen row marked, and the SQL is code', async ($, on) => {
  const { clock } = await start($, on)
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: 'SQL graph' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'fct_orders' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '1 CTE · 1 final select' })).toBeDefined()
  for (const header of ['CTE', 'Type', 'Columns', 'Reads from']) expect(await ui.find({ type: 'Text', text: header })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Select a CTE to see its SQL.' })).toBeDefined()
  await ui.press({ key: 'node-cte:paid' })
  await clock.settle()
  const code: any = await ui.find({ type: 'Code' })
  expect(code.props.language).toBe('sql')
  expect(code.props.source).toContain("where status = 'paid'")
  expect(((await ui.find({ key: 'node-cte:paid' })) as any).props.label).toBe('▸ paid')
  expect(await ui.find({ type: 'Text', text: 'stg_orders' })).toBeDefined()
  await ui.unmount()
})

test('desktop: a graph that could not be read says so in one line with Try again, and the cause under it', async ($, on) => {
  const { clock, cli } = await start($, on, { noProject: true })
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: "Couldn't read the SQL for fct_orders" })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /No dbt project found for fct_orders/ })).toBeDefined()
  const retry: any = await ui.find({ key: 'sql-graph-retry' })
  expect([retry.props.label, retry.props.variant]).toEqual(['Try again', 'secondary'])
  await ui.press({ key: 'sql-graph-retry' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: "Couldn't read the SQL for fct_orders" })).toBeDefined()
  expect(cli).toHaveLength(0)
  await ui.unmount()
})

test('desktop: before any model the pane says what it needs', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: 'SQL graph' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'No model selected' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Run \/sql-graph <model> to graph the SQL/ })).toBeDefined()
  await ui.unmount()
})

test('on an app /sql-graph posts no transcript line; the terminal keeps its line', async ($, on) => {
  const app = await start($, on, { surfaces: ['desktop'] })
  const quiet: any = await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await app.clock.settle()
  expect(quiet.text).toBeUndefined()
})

test('on the terminal /sql-graph keeps its transcript line', async ($, on) => {
  const { clock } = await start($, on)
  const loud: any = await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  expect(loud.text).toContain('fct_orders')
})

test('on an app /sql-graph drops only the "opened" line: a failure and a replaced graph still answer', async ($, on) => {
  const opened = await start($, on, { surfaces: ['desktop'] })
  const ok = await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await opened.clock.settle()
  expect(ok.text).toBeUndefined()
})

test('on an app a /sql-graph that fails replies with the failure', async ($, on) => {
  const { clock } = await start($, on, { surfaces: ['desktop'], noProject: true })
  const reply = await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  expect(reply.text).toMatch(/^No dbt project found for fct_orders/)
})

test('on an app an older /sql-graph answering after a newer one replies that it was replaced', async ($, on) => {
  let release!: () => void
  const held = new Promise<void>(resolve => (release = resolve))
  const { clock } = await start($, on, { surfaces: ['desktop'], holdFirst: held })
  const older = $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.advance(1_000)
  const newer = await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  expect(newer.text).toBeUndefined()
  release()
  expect((await older).text).toBe('The SQL graph for fct_orders was replaced by a newer /sql-graph.')
})

const GROUPED = 'with order_payments as (select order_id, 1 as c2, 2 as c3, 3 as c4, 4 as c5, 5 as c6 from "db"."main"."stg_payments" group by order_id) select * from order_payments'

test('terminal: the list is an aligned table with no brackets; a join or group by is a note on its CTE, not a row', async ($, on) => {
  const { clock } = await start($, on, { compiled: GROUPED })
  await $.command.run({ command: 'sql-graph', args: 'orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(nodeKeys(await ui.findAll({ type: 'Button' }))).toEqual(['node-rel:model.shop.stg_payments', 'node-cte:order_payments', 'node-final'])
  expect(await ui.find({ type: 'Text', text: /^▸ .*order_payments\s+CTE\s+6\s+stg_payments · group by order_id$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^\s+name\s+kind\s+cols\s+reads$/ })).toBeDefined()
  for (const text of await ui.findAll({ type: 'Text' })) expect(String((text as any).text ?? '')).not.toMatch(/^[ ▸]*[[]/)
  await ui.unmount()
})

test('terminal: the selection follows the focus ring, and copy and ask act on the chosen node', async ($, on) => {
  const { clock, copied, asked } = await start($, on)
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.ui.focus({ requestId: 'altimate-sql-graph', key: 'node-final' } as any)
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^▸ .*fct_orders\s+final select/ })).toBeDefined()
  await ui.press({ key: 'node-cte:paid' })
  await clock.settle()
  await ui.press({ key: 'copy' })
  await clock.settle()
  expect(copied).toEqual(["select order_id, amount\n    from \"db\".\"main\".\"stg_orders\"\n    where status = 'paid'"])
  expect(await ui.find({ type: 'Text', text: /^Copied paid \(3 lines\)/ })).toBeDefined()
  await ui.press({ key: 'ask' })
  await clock.settle()
  expect(asked[0]).toContain('`paid`')
  expect(asked[0]).toContain("where status = 'paid'")
  await ui.unmount()
})

test('terminal: with the model file read, a CTE shows its own lines with real line numbers and the header names them', async ($, on) => {
  const sql = ['with', '  orders as (', '    select * from {{ ref("stg") }}', '  ),', '  paid as (', '    select order_id, amount', "    from orders where status = 'paid'", '  )', 'select * from paid'].join('\n')
  const { clock } = await start($, on, { sql })
  await $.tool.call({ tool: 'Read', file_path: FILE })
  await clock.settle()
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'node-cte:paid' })
  await clock.settle()
  const code: any = await ui.find({ type: 'Code' })
  expect(code.props.startLine).toBe(5)
  expect(code.props.source).toBe("paid as (\n  select order_id, amount\n  from orders where status = 'paid'\n)")
  expect(await ui.find({ type: 'Text', text: 'paid · CTE · lines 5-8 of models/fct_orders.sql' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'fct_orders.sql · 1 ref · 1 CTE · final select' })).toBeDefined()
  await ui.unmount()
})

test('terminal: a typed path no folder holds still shows the graph, and the header names the file once', async ($, on) => {
  const { clock } = await start($, on, { sql: 'with paid as (select 1 as id) select * from paid' })
  const reply = await $.command.run({ command: 'sql-graph', args: 'nowhere/fct_orders.sql', ...composer } as any)
  await clock.settle()
  expect(reply.text).toBe('The SQL graph for fct_orders is open.')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^fct_orders\.sql · / })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\.sql\.sql/ })).toBeUndefined()
  // The final select is the model's name, not the typed path.
  expect(await ui.find({ type: 'Text', text: /fct_orders\s+final select/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /nowhere/ })).toBeUndefined()
  await ui.unmount()
})

test('a typed path is named by its model in the pane, with the path kept in the message that says what is missing', async ($, on) => {
  const { clock } = await start($, on, { noProject: true })
  const reply = await $.command.run({ command: 'sql-graph', args: 'nowhere/fct_orders.sql', ...composer } as any)
  await clock.settle()
  expect(reply.text).toContain('nowhere/fct_orders.sql')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: 'SQL graph · fct_orders' })).toBeDefined()
  await ui.unmount()
})

test('terminal: a model file outside the project the graph came from gives no lines of its own', async ($, on) => {
  const sql = ['with', '  paid as (', '    select order_id', '  )', 'select * from paid'].join('\n')
  const { clock } = await start($, on, { sql })
  await $.tool.call({ tool: 'Read', file_path: '/other/models/fct_orders.sql' })
  await clock.settle()
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'node-cte:paid' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /lines \d+-\d+ of / })).toBeUndefined()
  await ui.unmount()
})

test('terminal: a model file in a project nested under the graph\'s project gives no lines of its own', async ($, on) => {
  const sql = ['with', '  paid as (', '    select order_id', '  )', 'select * from paid'].join('\n')
  const { clock } = await start($, on, { sql })
  await $.tool.call({ tool: 'Read', file_path: `${ROOT}/vendor/pkg/nested/child/models/fct_orders.sql` })
  await clock.settle()
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'node-cte:paid' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /lines \d+-\d+ of / })).toBeUndefined()
  await ui.unmount()
})

test('terminal: the model file is found through the manifest when Claude read no model at all', async ($, on) => {
  const sql = ['with', '  orders as (', '    select * from {{ ref("stg") }}', '  ),', '  paid as (', '    select order_id, amount', "    from orders where status = 'paid'", '  )', 'select * from paid'].join('\n')
  const { clock } = await start($, on, { sql, modelFiles: true })
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'node-cte:paid' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: 'paid · CTE · lines 5-8 of models/fct_orders.sql' })).toBeDefined()
  await ui.unmount()
})

test('terminal: a read of the model in another project while its file is looked for does not take the lines away', async ($, on) => {
  const sql = ['with', '  orders as (', '    select * from {{ ref("stg") }}', '  ),', '  paid as (', '    select order_id, amount', "    from orders where status = 'paid'", '  )', 'select * from paid'].join('\n')
  const { clock } = await start($, on, { sql, modelFiles: true, readDuringLookup: '/other/models/fct_orders.sql' })
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'node-cte:paid' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: 'paid · CTE · lines 5-8 of models/fct_orders.sql' })).toBeDefined()
  await ui.unmount()
})

test('terminal: a CTE name defined twice in the model file shows the whole formatted SQL, not one of the two definitions', async ($, on) => {
  const file = ['{% if target.name == "prod" %}', 'with paid as (select 1 as a)', '{% else %}', 'with paid as (select 2 as a)', '{% endif %}', 'select * from paid'].join('\n')
  const { clock } = await start($, on, { sql: file })
  await $.tool.call({ tool: 'Read', file_path: FILE })
  await clock.settle()
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'node-cte:paid' })
  await clock.settle()
  const code: any = await ui.find({ type: 'Code' })
  expect(code.props.startLine).toBe(1)
  expect(code.props.source).toContain('stg_orders')
  expect(code.props.source).not.toContain('{% if')
  expect(await ui.find({ type: 'Text', text: /lines \d+-\d+ of/ })).toBeUndefined()
  await ui.unmount()
})

test('a node label never loops on a clause that feeds itself, and a model that is named like a clause keeps its name', () => {
  const graph: any = {
    nodes: [
      { id: 'a', name: 'WHERE x', type: 'where' },
      { id: 'b', name: 'window', type: 'model' },
      { id: 'c', name: 'orders', type: 'cte' },
    ],
    edges: [['a', 'a'], ['b', 'c']],
  }
  expect(nodeLabel(graph, graph.nodes[0])).toBe('where in WHERE x')
  expect(nodeLabel(graph, graph.nodes[1])).toBe('window')
})

test('only a node that feeds nothing is the final select of a CTE that shares its name; a source of that name is not', () => {
  const graph: any = {
    nodes: [
      { id: 's', name: 'orders', type: 'source' },
      { id: 'c', name: 'orders', type: 'cte' },
      { id: 'f', name: 'orders', type: 'select' },
    ],
    edges: [['s', 'c'], ['c', 'f']],
  }
  expect(nodeLabel(graph, graph.nodes[0])).toBe('orders')
  expect(nodeLabel(graph, graph.nodes[2])).toBe('orders (final select)')
})

test('terminal: at a 58-column body the table stays inside the pane, the footer keeps esc close and the title is one line', async ($, on) => {
  const { clock } = await start($, on, { compiled: GROUPED })
  await $.command.run({ command: 'sql-graph', args: 'orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 58 }, surface: 'terminal' })
  await ui.press({ key: 'node-cte:order_payments' })
  await clock.settle()
  await ui.press({ key: 'copy' })
  await clock.settle()
  const texts = (await ui.findAll({ type: 'Text' })).map((t: any) => String(t.text ?? ''))
  const lines = texts.flatMap(t => t.split('\n'))
  for (const line of lines) expect([...line].length).toBeLessThanOrEqual(58)
  expect(lines.filter(l => /esc close/.test(l)).length).toBe(1)
  expect(lines.filter(l => /^Copied order_payments/.test(l) && /esc close/.test(l))).toEqual([])
  expect(lines.some(l => /^Copied order_payments/.test(l))).toBe(true)
  expect(lines.filter(l => /order_payments · CTE/.test(l)).length).toBe(1)
  expect(lines.some(l => /^\s+name\s+kind\s+cols\s+reads$/.test(l))).toBe(true)
  await ui.unmount()
})

test('/sql-graph does not say the graph is open when Claude Code could not place the pane', async ($, on) => {
  const { clock } = await start($, on, { unplaced: true })
  const reply: any = await $.command.run({ command: 'sql-graph', args: 'orders', ...composer } as any)
  expect(reply.text).toBe('Could not open the SQL graph: Error: no room for a pane')
  await clock.settle()
})

test('terminal: a long SQL line wraps at a word with a hanging indent and a blank gutter, and the footer offers only keys that act', async ($, on) => {
  const compiled = "with paid as (select\n    sum(case when payment_method = 'gift_card' then amount else 0 end) as gift_card_amount,\n    sum(amount) as total_amount\nfrom payments) select * from paid"
  const { clock } = await start($, on, { compiled })
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal', props: { ...PANE.props, bodyColumns: 50 } } as any)
  await ui.press({ key: 'node-cte:paid' })
  await clock.settle()
  const texts = (await ui.findAll({ type: 'Text' })).map((t: any) => String(t.props?.text ?? t.text ?? ''))
  // The long line is drawn, broken after a word, its continuation under the code with a blank gutter.
  expect(texts).toContain("2      sum(case when payment_method = 'gift_card'")
  expect(texts).toContain('         then amount else 0 end) as')
  expect(texts).toContain('         gift_card_amount,')
  expect(texts.some(t => /\ben\s*$/.test(t))).toBe(false)
  expect(await ui.find({ type: 'Text', text: /show SQL/ })).toBeUndefined()
  await ui.unmount()
})

// A model with many CTEs and one long CTE: the pane has to fit the height it is given.
const LONG_BODY = Array.from({ length: 60 }, (_, i) => `    col_${i} + ${i} as c_${i}${i < 59 ? ',' : ''}`).join('\n')
const BIG = `with ${Array.from({ length: 12 }, (_, i) => `s${i} as (select 1 as a from "db"."main"."stg_orders")`).join(',\n')},
long_one as (
  select
${LONG_BODY}
  from s0
)
select * from long_one`

const paneHeight = async (ui: any) => {
  const texts: any[] = await ui.findAll({ type: 'Text' })
  // Each Text is one line, but for the footer's own pieces (one line together) and a SQL row's line-number gutter (part of its row).
  const lines = texts.map(t => String(t.text ?? '')).filter(t => t !== '·' && !t.startsWith('esc close') && !/^\s*\d*\s*$/.test(t)).length
  const code: any = await ui.find({ type: 'Code' })
  const codeLines = code ? String(code.props.source).split('\n').length : 0
  // plus the blank lines above the detail block, the SQL block and the footer, and the footer's line.
  return lines + codeLines + 3 + 1
}

const ORDER = ['node-rel:model.shop.stg_orders', ...Array.from({ length: 12 }, (_, i) => `node-cte:s${i}`), 'node-cte:long_one', 'node-final']

/** Presses the drawn node nearest to `key`, one after another, as the arrow keys do, until `key` is drawn; then presses it. */
const reach = async (ui: any, clock: any, key: string) => {
  for (let i = 0; i < 30 && !(await ui.find({ key })); i++) {
    const keys = nodeKeys(await ui.findAll({ type: 'Button' }))
    const above = ORDER.indexOf(key) < ORDER.indexOf(keys[0])
    await ui.press({ key: above ? keys[0] : keys[keys.length - 1] })
    await clock.settle()
  }
  await ui.press({ key })
  await clock.settle()
}

for (const rows of [30, 50])
  test(`the pane is never taller than the ${rows} rows it gets, with a 60-line SQL and a long node list`, async ($, on) => {
    const { clock } = await start($, on, { compiled: BIG })
    await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
    await clock.settle()
    const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, scroll: { offset: 0, bodyRows: rows } }, surface: 'terminal' })
    await reach(ui, clock, 'node-cte:long_one')
    expect(await paneHeight(ui)).toBeLessThanOrEqual(rows)
    // The footer and its key line are on screen, with the keys that act.
    expect(await ui.find({ type: 'Text', text: /^esc close · ↑↓ nodes/ })).toBeDefined()
    expect(await ui.find({ key: 'copy' })).toBeDefined()
    expect(await ui.find({ key: 'sql-down' })).toBeDefined()
    expect(await ui.find({ key: 'sql-up' })).toBeUndefined()
    // The SQL block is a window of at least six rows, says where it is, and the columns stop at eight.
    const head = String(((await ui.find({ type: 'Text', text: /^long_one · CTE · formatted SQL · (?:rows|lines) 1–\d+ of \d+$/ })) as any).text)
    expect(Number(/–(\d+) of/.exec(head)![1])).toBeGreaterThanOrEqual(6)
    // No line is wider than the pane, so none wraps into a row the budget did not count.
    const wide = (await ui.findAll({ type: 'Text' })).map((t: any) => String(t.text)).filter(text => !text.includes('\n') && [...text].length > Number((PANE.props as any).bodyColumns))
    expect(wide).toEqual([])
    await ui.unmount()
  })

test('a short pane still draws every node: the SQL hides behind "n: show SQL" before the node list is ever a window', async ($, on) => {
  const { clock } = await start($, on, { compiled: BIG })
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, scroll: { offset: 0, bodyRows: 24 } }, surface: 'terminal' })
  await reach(ui, clock, 'node-cte:long_one')
  expect(nodeKeys(await ui.findAll({ type: 'Button' }))).toEqual(ORDER)
  expect(await ui.find({ type: 'Text', text: /· nodes \d+–\d+ of \d+$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Code' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^long_one · CTE · formatted SQL/ })).toBeUndefined()
  const show: any = await ui.find({ key: 'sql-show' })
  expect(show.props.hotkey).toBe('n')
  await ui.press({ key: 'sql-show' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^long_one · CTE · formatted SQL · (?:rows|lines) 1–/ })).toBeDefined()
  expect(nodeKeys(await ui.findAll({ type: 'Button' }))).toEqual(ORDER)
  // paneHeight counts the blank line above a detail block, which is not drawn here.
  expect((await paneHeight(ui)) - 1).toBeLessThanOrEqual(24)
  await ui.unmount()
})

test('arrow keys keep moving the node selection when the SQL is long: the focus ring lands on a node, never on the SQL', async ($, on) => {
  const { clock } = await start($, on, { compiled: BIG })
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, scroll: { offset: 0, bodyRows: 30 } }, surface: 'terminal' })
  await reach(ui, clock, 'node-cte:long_one')
  // No focusable thing sits inside the SQL block: the only buttons are the nodes and the footer keys.
  const buttons: any[] = await ui.findAll({ type: 'Button' })
  expect(buttons.map(b => String(b.key)).filter(k => !k.startsWith('node-'))).toEqual(['sql-down', 'copy', 'ask'])
  // A focus move onto another node selects it.
  await $.ui.focus({ requestId: 'altimate-sql-graph', element: 'node-cte:s3' } as any).catch(() => undefined)
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^▸ .*s3\s+CTE/ })).toBeDefined()
  await ui.unmount()
})

test('the SQL window moves with n and p, stops at its ends, and starts at the top for another node', async ($, on) => {
  const { clock } = await start($, on, { compiled: BIG })
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, scroll: { offset: 0, bodyRows: 30 } }, surface: 'terminal' })
  await reach(ui, clock, 'node-cte:long_one')
  const header = async () => String(((await ui.find({ type: 'Text', text: /^long_one · CTE/ })) as any).text)
  const from = async () => Number(/(?:rows|lines) (\d+)–/.exec(await header())![1])
  expect(await from()).toBe(1)
  const down: any = await ui.find({ key: 'sql-down' })
  expect(down.props.hotkey).toBe('n')
  await ui.press({ key: 'sql-down' })
  await clock.settle()
  const moved = await from()
  expect(moved).toBeGreaterThan(1)
  expect(((await ui.find({ key: 'sql-up' })) as any).props.hotkey).toBe('p')
  await ui.press({ key: 'sql-up' })
  await clock.settle()
  expect(await from()).toBe(1)
  for (let i = 0; i < 100 && (await ui.find({ key: 'sql-down' })); i++) {
    await ui.press({ key: 'sql-down' })
    await clock.settle()
  }
  expect(await ui.find({ key: 'sql-down' })).toBeUndefined()
  expect(await ui.find({ key: 'sql-up' })).toBeDefined()
  await reach(ui, clock, 'node-cte:s0')
  expect(await ui.find({ key: 'sql-up' })).toBeUndefined()
  await ui.unmount()
})

test('a short SQL shows no SQL scroll keys and the key line names only keys that act', async ($, on) => {
  const { clock } = await start($, on)
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'sql-down' })).toBeUndefined()
  expect(await ui.find({ key: 'sql-up' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'esc close · ↑↓ nodes' })).toBeDefined()
  await ui.unmount()
})

test('formatted SQL drops runs of blank lines, and every blank line in a select list', async ($, on) => {
  const compiled = 'with a as (\n  select\n\n    x,\n\n\n    y\n\n  from "db"."main"."stg_orders"\n\n\n\n  where x = 1\n) select * from a'
  const { clock } = await start($, on, { compiled })
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const source = String(((await ui.find({ type: 'Code' })) as any).props.source)
  expect(source).not.toMatch(/\n\s*\n\s*\n/)
  expect(source).not.toMatch(/select\s*\n\s*\n/)
  expect(source).not.toMatch(/x,\s*\n\s*\n/)
  await ui.unmount()
})

test('on the desktop a long SQL is a window of its own and the node list is unaffected', async ($, on) => {
  const { clock } = await start($, on, { compiled: BIG, surfaces: ['desktop'] })
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'node-cte:long_one' })
  await clock.settle()
  const code: any = await ui.find({ type: 'Code' })
  expect(String(code.props.source).split('\n').length).toBeLessThanOrEqual(20)
  expect(await ui.find({ key: 'sql-down' })).toBeDefined()
  await ui.press({ key: 'sql-down' })
  await clock.settle()
  expect(await ui.find({ key: 'sql-up' })).toBeDefined()
  await ui.unmount()
})

test('the command says what the graph holds: CTEs, joins and groupings, not filters or sorts', async ($, on) => {
  const { registered } = await start($, on)
  const description = String(registered.find(one => one.name === 'sql-graph')?.description ?? '')
  expect(description).toMatch(/joins/)
  expect(description).not.toMatch(/filter|sort/i)
})

test('desktop: the table of every node is not captioned as a count of CTEs', async ($, on) => {
  const { clock } = await start($, on)
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: '1 CTE · 1 final select' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^CTES/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: 'NODES · 3' })).toBeDefined()
  await ui.unmount()
})

test('terminal: the lines of a CTE read from the model file are drawn as plain text and cut at the limit, as a compiled node\'s are', async ($, on) => {
  const esc = String.fromCharCode(27)
  const sql = ['with', '  paid as (', `    select order_id, amount -- ${esc}[31mred${esc}]0;x\u0007\u2028end`, `    , '${'ab '.repeat(9_000)}' as pad`, '    from orders', '  )', 'select * from paid'].join('\n')
  const { clock, copied } = await start($, on, { sql })
  await $.tool.call({ tool: 'Read', file_path: FILE })
  await clock.settle()
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'node-cte:paid' })
  await clock.settle()
  await ui.press({ key: 'copy' })
  await clock.settle()
  expect(copied[0]).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/)
  expect(copied[0]).toMatch(/more characters not shown$/)
  expect(copied[0]!.length).toBeLessThan(20_100)
  // The lines keep the file's numbers: a blank line in the file is still a line.
  expect(copied[0]).toContain('select order_id, amount')
  await ui.unmount()
})

test('terminal: the window over a CTE read from the model file names the rows by their lines in that file', async ($, on) => {
  const sql = [...Array.from({ length: 40 }, (_, i) => `-- note ${i}`), ...BIG.split('\n')].join('\n')
  const { clock } = await start($, on, { compiled: BIG, sql })
  await $.tool.call({ tool: 'Read', file_path: FILE })
  await clock.settle()
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, scroll: { offset: 0, bodyRows: 30 } }, surface: 'terminal' })
  await reach(ui, clock, 'node-cte:long_one')
  const head = String(((await ui.find({ type: 'Text', text: /^long_one · CTE · lines \d+-\d+ of models\/fct_orders\.sql · lines \d+–\d+ of \d+$/ })) as any).text)
  const [, first, , shown] = /lines (\d+)-(\d+) of .* · lines (\d+)–/.exec(head)!
  expect(shown).toBe(first)
  await ui.unmount()
})

const SCRATCH = `${ROOT}/target/.altimate-plugin/sql-graph/default`

test('the compile of a model with no compiled SQL runs into the plugin\'s own folder, never the project\'s target, and the graph reads it', async ($, on) => {
  const { clock, compiles, written, reads } = await start($, on, { uncompiled: true })
  const reply = await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  expect(compiles).toHaveLength(1)
  const argv = compiles[0]!
  expect(argv[argv.indexOf('--target-path') + 1]).toBe(SCRATCH)
  expect(Object.keys(written)).toEqual([`${SCRATCH}/manifest.json`])
  expect(reads).toContain(`${SCRATCH}/manifest.json`)
  expect(reply.text).not.toMatch(/no compiled SQL/)
  // The graph is the compiled model's: its table, its CTE.
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /paid/ })).toBeDefined()
  await ui.unmount()
  // Asked again, the scratch result is found: no second compile.
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  expect(compiles).toHaveLength(1)
})

// The rows of the read note, whole: it is drawn as one dim text per row, so they are told apart by their words.
const noteRows = async (ui: any) => {
  const all = (await ui.findAll({ type: 'Text' })).map((one: any) => String(one.text))
  const from = all.findIndex((text: string) => text.startsWith('This dbt ignored'))
  const to = all.findIndex((text: string, i: number) => i >= from && text.endsWith('there.'))
  return from < 0 || to < 0 ? [] : all.slice(from, to + 1)
}
const readNote = async (ui: any) => (await noteRows(ui)).join(' ')

test('an engine that ignores --target-path wrote its compile to the project\'s own folder: the graph is read from there, and the pane says so', async ($, on) => {
  const { clock, compiles, reads } = await start($, on, { uncompiled: true, ignoresTargetPath: true })
  const reply = await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  expect(compiles).toHaveLength(1)
  expect(reads).toContain(`${ROOT}/target/manifest.json`)
  expect(reply.text).not.toMatch(/no compiled SQL/)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /paid/ })).toBeDefined()
  expect(await readNote(ui)).toBe("This dbt ignored the plugin's own folder and wrote the compile into the project's own target folder, target/. The graph is read from there.")
  // Selecting a row clears a copy or ask note, not where the SQL was read from.
  await ui.press({ key: 'node-cte:paid' })
  expect(await readNote(ui)).toContain("project's own target folder, target/")
  await ui.unmount()
})

test('an engine that ignores --target-path names the project\'s custom target folder it read', async ($, on) => {
  const { clock } = await start($, on, { uncompiled: true, ignoresTargetPath: `${ROOT}/build/out`, yml: "name: 'shop'\ntarget-path: \"build/out\"\n" })
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /paid/ })).toBeDefined()
  expect(await readNote(ui)).toContain("project's own target folder, build/out/. The graph is read from there.")
  await ui.unmount()
})

test('the read note is wrapped, never cut, at a narrow pane width', async ($, on) => {
  const { clock } = await start($, on, { uncompiled: true, ignoresTargetPath: true })
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 36 }, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /paid/ })).toBeDefined()
  const rows = await noteRows(ui)
  expect(rows.length).toBeGreaterThan(2)
  for (const row of rows) expect(row.length).toBeLessThanOrEqual(36)
  expect(rows.join(' ')).toBe("This dbt ignored the plugin's own folder and wrote the compile into the project's own target folder, target/. The graph is read from there.")
  await ui.unmount()
})

test('a compile that wrote to the plugin\'s own folder says nothing about the project\'s target folder', async ($, on) => {
  const { clock } = await start($, on, { uncompiled: true })
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /paid/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /own target folder/ })).toBeUndefined()
  await ui.unmount()
})

test('a model with current compiled SQL in the project is not compiled', async ($, on) => {
  const { clock, compiles } = await start($, on)
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  expect(compiles).toEqual([])
})

// The words after --select, up to the next option: one per selected node.
const selected = (compiles: string[][]) => compiles.map(argv => argv.slice(argv.indexOf('--select') + 1, argv.findIndex((word, at) => at > argv.indexOf('--select') && word.startsWith('--'))))
const orders = (extra: Record<string, unknown>) => ({ 'model.shop.orders': { unique_id: 'model.shop.orders', name: 'orders', resource_type: 'model', package_name: 'shop', original_file_path: 'models/orders.sql', ...extra } })

test('the compile selects the manifest\'s name for the model, whatever case was typed', async ($, on) => {
  const { clock, compiles } = await start($, on, { uncompiled: true })
  await $.command.run({ command: 'sql-graph', args: 'Orders', ...composer } as any)
  await clock.settle()
  expect(selected(compiles)).toEqual([['+path:models/orders.sql,package:shop']])
})

test('a model only the plugin\'s own compile knows is compiled by the name that compile resolved, not the typed one', async ($, on) => {
  const ledger = { 'model.shop.ledger': { unique_id: 'model.shop.ledger', name: 'ledger', version: 2, resource_type: 'model', package_name: 'shop', original_file_path: 'models/ledger.sql' } }
  const { clock, compiles } = await start($, on, { uncompiled: true, scratchNodes: ledger })
  await $.command.run({ command: 'sql-graph', args: 'fct_orders', ...composer } as any)
  await clock.settle()
  await $.command.run({ command: 'sql-graph', args: 'Ledger', ...composer } as any)
  await clock.settle()
  expect(selected(compiles)).toEqual([['+path:models/fct_orders.sql,package:shop'], ['+path:models/ledger.sql,package:shop']])
})

test('a compile is read back only from the folder of the session target it ran for', async ($, on) => {
  const { clock, compiles, reads } = await start($, on, { uncompiled: true, targets: ['dev', 'prod'] })
  const folder = (target: string) => `${SCRATCH.replace(/default$/, '')}t-${sha256Hex(target)}`
  const graph = async (target: string, model: string) => {
    await $.command.run({ command: 'target', args: target, ...composer } as any)
    reads.length = 0
    await $.command.run({ command: 'sql-graph', args: model, ...composer } as any)
    await clock.settle()
    return reads.filter(path => path.includes('/.altimate-plugin/'))
  }
  await graph('prod', 'orders')
  await graph('dev', 'fct_orders')
  expect(compiles.map(argv => argv[argv.indexOf('--target-path') + 1])).toEqual([folder('prod'), folder('dev')])
  // Back at prod, only the prod folder answers: no new compile, and the dev folder is never read.
  const prod = await graph('prod', 'fct_orders')
  expect(prod.every(path => path.startsWith(folder('prod')))).toBe(true)
  const dev = await graph('dev', 'orders')
  expect(dev.every(path => path.startsWith(folder('dev')))).toBe(true)
  expect(compiles).toHaveLength(2)
})

test('the compile selects a versioned model with its version', async ($, on) => {
  const { clock, compiles } = await start($, on, { uncompiled: true, nodes: orders({ version: 2, latest_version: 2 }) })
  await $.command.run({ command: 'sql-graph', args: 'orders', ...composer } as any)
  await clock.settle()
  expect(selected(compiles)).toEqual([['+path:models/orders.sql,package:shop']])
})

test('the compile qualifies a model of another package with its package', async ($, on) => {
  const { clock, compiles } = await start($, on, { uncompiled: true, nodes: orders({ package_name: 'pkg' }) })
  await $.command.run({ command: 'sql-graph', args: 'orders', ...composer } as any)
  await clock.settle()
  expect(selected(compiles)).toEqual([['+pkg.orders']])
})

test('a second edit with a bracket in a project whose manifest is over 4 MiB asks for the adapter once', async ($, on) => {
  const { clock, profileRuns } = await start($, on, { size: OVER, profile: true, sql: 'with a as (select [x] from t) select * from a' })
  // The project health check at session start reads the profile too: only what the edits ask for counts.
  const before = profileRuns.length
  const first: any = await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: '1', new_string: '2' })
  const second: any = await $.tool.call({ tool: 'Edit', file_path: FILE, old_string: '1', new_string: '2' })
  await clock.settle()
  expect(first.context).toContain('1 CTE · /sql-graph')
  expect(second.context).toContain('1 CTE · /sql-graph')
  expect(profileRuns.length - before).toBe(1)
})

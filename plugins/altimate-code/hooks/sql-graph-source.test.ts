import { expect, test } from 'claude-code/testing'

import { localGraph } from './sql-graph-source'

type Entry = { content: string; mtimeMs: number; size?: number }

const model = (name: string, extra: Record<string, unknown> = {}) => ({ unique_id: `model.shop.${name}`, name, resource_type: 'model', package_name: 'shop', original_file_path: `models/${name}.sql`, relation_name: `"db"."main"."${name}"`, ...extra })

/**
 * An engine over a project at /p whose files are `files`. `listed` is every folder read, `read` every file read, and `compiles`
 * counts the dbt compiles the graph started: a compile begins by taking the engine's state, which this engine refuses.
 * Any other part of the engine is refused too, but is no compile.
 */
function project(files: Record<string, Entry>, sessionRoot = '/p') {
  const listed: string[] = []
  const read: string[] = []
  const compiles = { count: 0 }
  const dirs = new Set(Object.keys(files).flatMap(path => path.split('/').slice(1, -1).map((_, i, all) => `/${all.slice(0, i + 1).join('/')}`)))
  const fs = {
    exists: async (path: string) => path in files || dirs.has(path),
    stat: async (path: string) => {
      const entry = files[path]
      if (!entry) throw new Error('ENOENT')
      return { kind: 'file', size: entry.size ?? entry.content.length, mtimeMs: entry.mtimeMs }
    },
    read: async (path: string) => {
      read.push(path)
      const entry = files[path]
      if (!entry) throw new Error('ENOENT')
      if ((entry.size ?? 0) > 4 * 1024 * 1024) throw new Error('file is larger than 4 MiB')
      return entry.content
    },
    list: async (path: string) => {
      listed.push(path)
      const below = Object.keys(files).filter(one => one.startsWith(`${path}/`)).map(one => one.slice(path.length + 1))
      return [...new Set(below.map(one => one.split('/')[0]!))].map(name => ({ name, kind: below.includes(name) ? 'file' : 'dir' }))
    },
  }
  const session = { root: async () => sessionRoot, cwd: async () => sessionRoot }
  const $ = new Proxy({ fs, session }, {
    get(target, name) {
      if (name in target) return (target as any)[name]
      if (name === 'state') compiles.count++
      throw new Error('no engine here')
    },
  }) as any
  return { $, listed, read, compiles }
}

const YML = { content: "name: 'shop'\n", mtimeMs: 100 }
// The parsed manifest is kept by its path and time, so each test's manifest is a little newer than the last.
let written = 1500
const manifest = (nodes: Record<string, unknown>, extra: Partial<Entry> = {}): Entry => ({ content: JSON.stringify({ nodes, sources: {} }), mtimeMs: ++written, ...extra })

test('a manifest over the 4 MiB the engine can read is said so, and costs no dbt compile', async () => {
  const { $, compiles } = project({
    '/p/dbt_project.yml': YML,
    '/p/target/manifest.json': manifest({ 'model.shop.orders': model('orders') }, { size: 5 * 1024 * 1024 }),
    '/p/models/orders.sql': { content: 'select 1', mtimeMs: 1000 },
  })
  const result = await localGraph($, 'orders', null)
  expect(result).toEqual({ tooLarge: true, message: expect.stringContaining('4 MiB') })
  expect(compiles.count).toBe(0)
})

const CHILD_SQL = 'with e as (select * from "db"."main"."eph") select * from e'
const files = (ephemeral: number): Record<string, Entry> => ({
  '/p/dbt_project.yml': YML,
  '/p/target/manifest.json': manifest({
    'model.shop.child': model('child', { depends_on: { nodes: ['model.shop.eph'] } }),
    'model.shop.eph': model('eph', { config: { materialized: 'ephemeral' }, depends_on: { nodes: [] } }),
  }),
  '/p/target/compiled/shop/models/child.sql': { content: CHILD_SQL, mtimeMs: 2000 },
  '/p/models/child.sql': { content: 'select * from {{ ref("eph") }}', mtimeMs: 1000 },
  '/p/models/eph.sql': { content: 'select 1 as id', mtimeMs: ephemeral },
})

test('an ephemeral model edited after the compile makes the compiled SQL of the model that reads it stale', async () => {
  const { $, compiles } = project(files(3000))
  const result = await localGraph($, 'child', null)
  expect('message' in result).toBe(true)
  expect(compiles.count).toBeGreaterThan(0)
})

test('an ephemeral model older than the compile leaves the compiled SQL in use, with no compile', async () => {
  const { $, compiles } = project(files(1000))
  const result = await localGraph($, 'child', null)
  expect('graph' in result).toBe(true)
  expect(compiles.count).toBe(0)
})

test('the macro folder is walked once for a graph, however many tables the model reads', async () => {
  const tables = ['t1', 't2', 't3']
  const nodes = { 'model.shop.m': model('m'), ...Object.fromEntries(tables.map(name => [`model.shop.${name}`, model(name)])) }
  const entries: Record<string, Entry> = {
    '/p/dbt_project.yml': YML,
    '/p/target/manifest.json': manifest(nodes),
    '/p/target/compiled/shop/models/m.sql': { content: `with a as (select * from "db"."main"."t1"), b as (select * from "db"."main"."t2"), c as (select * from "db"."main"."t3") select * from a`, mtimeMs: 2000 },
    '/p/models/m.sql': { content: 'select 1', mtimeMs: 1000 },
    '/p/macros/helper.sql': { content: '{% macro x() %}{% endmacro %}', mtimeMs: 1200 },
  }
  for (const name of tables) {
    entries[`/p/target/compiled/shop/models/${name}.sql`] = { content: 'select id from "db"."main"."seed"', mtimeMs: 2000 }
    entries[`/p/models/${name}.sql`] = { content: 'select 1', mtimeMs: 1000 }
  }
  const { $, listed } = project(entries)
  const result = await localGraph($, 'm', null)
  expect(result).toEqual({ graph: expect.anything(), root: '/p', brackets: false })
  expect(listed.filter(path => path === '/p/macros')).toEqual(['/p/macros'])
})

test('with compile off a stale model is said so and dbt is never run; by default it is run', async () => {
  const off = project(files(3000))
  const result = await localGraph(off.$, 'child', null, { compile: false })
  expect(result).toEqual({ message: expect.stringContaining('run dbt compile') })
  expect(off.compiles.count).toBe(0)
  const on = project(files(3000))
  await localGraph(on.$, 'child', null)
  expect(on.compiles.count).toBeGreaterThan(0)
})

test('a model that needs a compile says why it has none: not run, or dbt did not finish', async () => {
  const off = project(files(3000))
  expect(await localGraph(off.$, 'child', null, { compile: false })).toEqual({ message: expect.stringMatching(/dbt compile was not run here: run dbt compile, then \/sql-graph child\.$/) })
  expect(off.compiles.count).toBe(0)
  // The engine of this test refuses the compile it is asked for.
  const on = project(files(3000))
  const result = await localGraph(on.$, 'child', null)
  expect(result).toEqual({ message: expect.stringContaining('dbt compile did not finish (it failed, or another dbt command was running)') })
  expect(on.compiles.count).toBe(1)
})

test('a compile is counted only when one is started: any other use of the engine is no compile', async () => {
  const { $, compiles } = project(files(1000))
  expect(() => ($ as any).ui).toThrow('no engine here')
  expect(compiles.count).toBe(0)
  expect('graph' in (await localGraph($, 'child', null))).toBe(true)
  expect(compiles.count).toBe(0)
})

test('the project file and the manifest index are read once for a graph, however many tables the model reads', async () => {
  const build = async (count: number) => {
    const tables = Array.from({ length: count }, (_, i) => `t${i}`)
    const nodes = { 'model.shop.m': model('m'), ...Object.fromEntries(tables.map(name => [`model.shop.${name}`, model(name)])) }
    const entries: Record<string, Entry> = {
      '/p/dbt_project.yml': YML,
      '/p/target/manifest.json': manifest(nodes),
      '/p/target/compiled/shop/models/m.sql': { content: `with ${tables.map(name => `${name}_c as (select * from "db"."main"."${name}")`).join(', ')} select * from ${tables[0]}_c`, mtimeMs: 2000 },
      '/p/models/m.sql': { content: 'select 1', mtimeMs: 1000 },
    }
    for (const name of tables) {
      entries[`/p/target/compiled/shop/models/${name}.sql`] = { content: 'select id from "db"."main"."seed"', mtimeMs: 2000 }
      entries[`/p/models/${name}.sql`] = { content: 'select 1', mtimeMs: 1000 }
    }
    const { $, read } = project(entries)
    expect('graph' in (await localGraph($, 'm', null))).toBe(true)
    return read.filter(path => path === '/p/dbt_project.yml').length
  }
  expect(await build(8)).toBe(await build(2))
})

test('the manifest is the one in the folder target-path names, read as the rest of the plugin reads it', async () => {
  const entries = (yml: string, folder: string): Record<string, Entry> => ({
    '/p/dbt_project.yml': { content: yml, mtimeMs: 100 },
    [`/p/${folder}/manifest.json`]: manifest({ 'model.shop.child': model('child', { depends_on: { nodes: [] } }) }),
    [`/p/${folder}/compiled/shop/models/child.sql`]: { content: 'with a as (select 1 as id) select * from a', mtimeMs: 2000 },
    '/p/models/child.sql': { content: 'select 1', mtimeMs: 1000 },
  })
  const found = async (yml: string, folder: string) => 'graph' in (await localGraph(project(entries(yml, folder)).$, 'child', null, { compile: false }))
  expect(await found("name: 'shop'\ntarget-path: \"build\" # where dbt writes\n", 'build')).toBe(true)
  expect(await found("name: 'shop'\ntarget-path: build\r\n", 'build')).toBe(true)
  // A Jinja value is dbt's to render: the usual folder stands in.
  expect(await found("name: 'shop'\ntarget-path: \"{{ env_var('T', 'build') }}\"\n", 'target')).toBe(true)
  expect(await found("name: 'shop'\ntarget-path: \"{{ env_var('T', 'build') }}\"\n", 'build')).toBe(false)
})

test('a name matches a table the warehouse reads quoted or short: Snowflake, Oracle, Redshift and the names a model writes in short', async () => {
  const bound = async (read: string, adapter: string, relation: string) => {
    const nodes = { 'model.shop.orders': model('orders', { relation_name: relation }), 'model.shop.child': model('child', { depends_on: { nodes: [] } }) }
    const { $ } = project({
      '/p/dbt_project.yml': YML,
      '/p/target/manifest.json': { content: JSON.stringify({ metadata: { adapter_type: adapter }, nodes, sources: {} }), mtimeMs: ++written },
      '/p/target/compiled/shop/models/child.sql': { content: `select * from ${read}`, mtimeMs: 2000 },
      '/p/models/child.sql': { content: 'select 1', mtimeMs: 1000 },
      '/p/models/orders.sql': { content: 'select 1', mtimeMs: 1000 },
    })
    const result = await localGraph($, 'child', '/p/models/child.sql')
    return ('graph' in result ? result.graph.nodes : []).some(node => node.nodeId === 'model.shop.orders')
  }
  // Snowflake, a table the manifest quotes in lower case: only the same quoted name reads it.
  const quoted = '"analytics"."public"."orders"'
  expect(await bound(quoted, 'snowflake', quoted)).toBe(true)
  expect(await bound('analytics.public.orders', 'snowflake', quoted)).toBe(false)
  expect(await bound('"ANALYTICS"."PUBLIC"."ORDERS"', 'snowflake', quoted)).toBe(false)
  // Oracle raises an unquoted name to upper case and keeps a quoted one exact, as Snowflake does.
  expect(await bound('"ANALYTICS"."PUBLIC"."ORDERS"', 'oracle', 'analytics.public.orders')).toBe(true)
  expect(await bound('analytics.public.Orders', 'oracle', 'analytics.public.orders')).toBe(true)
  expect(await bound('"analytics"."public"."orders"', 'oracle', 'analytics.public.orders')).toBe(false)
  // Redshift folds every name to lower case, a quoted one too: any case is the same table.
  expect(await bound('"ANALYTICS"."PUBLIC"."ORDERS"', 'redshift', 'analytics.public.orders')).toBe(true)
  expect(await bound('"analytics"."public"."orders"', 'redshift', '"ANALYTICS"."PUBLIC"."ORDERS"')).toBe(true)
  // The short forms a model writes (schema.table, table), under a fold.
  expect(await bound('"public"."orders"', 'snowflake', quoted)).toBe(true)
  expect(await bound('orders', 'postgres', '"db"."main"."orders"')).toBe(true)
  expect(await bound('main.Orders', 'postgres', '"db"."main"."orders"')).toBe(true)
  expect(await bound('"main"."Orders"', 'postgres', '"db"."main"."orders"')).toBe(false)
  expect(await bound('"Orders"', 'postgres', '"db"."main"."orders"')).toBe(false)
})

test('an installed package\'s ephemeral model edited after the compile makes the compiled SQL stale, by the file in dbt_packages', async () => {
  const entries = (edited: number): Record<string, Entry> => ({
    '/p/dbt_project.yml': YML,
    '/p/target/manifest.json': manifest({
      'model.shop.child': model('child', { depends_on: { nodes: ['model.pkg.eph'] } }),
      'model.pkg.eph': { ...model('eph', { config: { materialized: 'ephemeral' }, depends_on: { nodes: [] } }), unique_id: 'model.pkg.eph', package_name: 'pkg' },
    }),
    '/p/target/compiled/shop/models/child.sql': { content: CHILD_SQL, mtimeMs: 2000 },
    '/p/models/child.sql': { content: 'select * from {{ ref("eph") }}', mtimeMs: 1000 },
    '/p/dbt_packages/pkg/models/eph.sql': { content: 'select 1 as id', mtimeMs: edited },
  })
  const stale = project(entries(3000))
  expect('message' in (await localGraph(stale.$, 'child', null))).toBe(true)
  expect(stale.compiles.count).toBeGreaterThan(0)
  const fresh = project(entries(1000))
  expect('graph' in (await localGraph(fresh.$, 'child', null))).toBe(true)
  expect(fresh.compiles.count).toBe(0)
})

test('versions that share one file give the graph of the declared latest version, whatever the manifest order', async () => {
  const versions = (order: number[]) => Object.fromEntries(order.map(v => [`model.shop.orders.v${v}`, model('orders', { unique_id: `model.shop.orders.v${v}`, version: v, latest_version: 2, original_file_path: 'models/orders.sql', compiled_code: `select ${v} as v` })]))
  for (const order of [[1, 2], [2, 1]]) {
    const { $ } = project({
      '/p/dbt_project.yml': YML,
      '/p/target/manifest.json': manifest(versions(order)),
      '/p/models/orders.sql': { content: 'select 1', mtimeMs: 1000 },
    })
    const result = await localGraph($, 'orders', '/p/models/orders.sql')
    expect('graph' in result && result.graph.nodes.map(node => node.nodeId)).toContain('model.shop.orders.v2')
  }
})

test('a model typed in another case, or as the path of its file, is found in the manifest with no compile', async () => {
  const { $, compiles } = project({
    '/p/dbt_project.yml': YML,
    '/p/target/manifest.json': manifest({ 'model.shop.orders': model('orders', { compiled_code: 'select 1 as id' }) }),
    '/p/models/orders.sql': { content: 'select 1', mtimeMs: 1000 },
  })
  expect('graph' in (await localGraph($, 'Orders', null))).toBe(true)
  expect('graph' in (await localGraph($, 'models/orders.sql', null))).toBe(true)
  expect(compiles.count).toBe(0)
})

test('the manifest\'s adapter decides how [ is read: a quoted name on SQL Server, an array or a subscript elsewhere', async () => {
  const sql = 'select [from phantom] as c, d as e from [actual]'
  const run = async (adapter: string | null) => {
    const content = JSON.stringify({ ...(adapter ? { metadata: { adapter_type: adapter } } : {}), nodes: { 'model.shop.orders': model('orders', { compiled_code: sql }) }, sources: {} })
    const { $ } = project({ '/p/dbt_project.yml': YML, '/p/target/manifest.json': { content, mtimeMs: ++written }, '/p/models/orders.sql': { content: 'select 1', mtimeMs: 1000 } })
    return localGraph($, 'orders', null)
  }
  const sqlserver = await run('sqlserver')
  expect('graph' in sqlserver && sqlserver.brackets).toBe(true)
  expect('graph' in sqlserver && sqlserver.graph.nodes.filter(node => node.type !== 'cte').map(node => node.name)).toEqual(expect.arrayContaining(['actual']))
  expect('graph' in sqlserver && sqlserver.graph.nodes.some(node => node.name === 'phantom')).toBe(false)
  for (const adapter of ['duckdb', null]) {
    const other = await run(adapter)
    expect('graph' in other).toBe(true)
    expect('graph' in other && other.brackets).toBe(false)
  }
})

test('a versioned model is found by the path of its own file, though the node is named without the version', async () => {
  const versions = Object.fromEntries([1, 2].map(v => [`model.shop.orders.v${v}`, model('orders', { unique_id: `model.shop.orders.v${v}`, version: v, latest_version: 2, original_file_path: `models/orders_v${v}.sql`, compiled_code: `select ${v} as v` })]))
  const { $, compiles } = project({
    '/p/dbt_project.yml': YML,
    '/p/target/manifest.json': manifest(versions),
    '/p/models/orders_v1.sql': { content: 'select 1', mtimeMs: 1000 },
    '/p/models/orders_v2.sql': { content: 'select 1', mtimeMs: 1000 },
  })
  const result = await localGraph($, 'models/orders_v1.sql', '/p/models/orders_v1.sql')
  expect('graph' in result && result.graph.nodes.map(node => node.nodeId)).toContain('model.shop.orders.v1')
  expect(compiles.count).toBe(0)
})

test('a versioned model named by its file stem, with its file given, is that version and needs no compile', async () => {
  const versions = Object.fromEntries([1, 2].map(v => [`model.shop.orders.v${v}`, model('orders', { unique_id: `model.shop.orders.v${v}`, version: v, latest_version: 2, original_file_path: `models/orders_v${v}.sql`, compiled_code: `select ${v} as v` })]))
  const { $, compiles } = project({
    '/p/dbt_project.yml': YML,
    '/p/target/manifest.json': manifest(versions),
    '/p/models/orders_v1.sql': { content: 'select 1', mtimeMs: 1000 },
    '/p/models/orders_v2.sql': { content: 'select 1', mtimeMs: 1000 },
  })
  const result = await localGraph($, 'orders_v1', '/p/models/orders_v1.sql')
  expect('graph' in result && result.graph.nodes.map(node => node.nodeId)).toContain('model.shop.orders.v1')
  expect(compiles.count).toBe(0)
})

test('an installed package\'s ephemeral model is checked in the folder packages-install-path names', async () => {
  const { $, compiles } = project({
    '/p/dbt_project.yml': { content: "name: 'shop'\npackages-install-path: vendor\n", mtimeMs: 100 },
    '/p/target/manifest.json': manifest({
      'model.shop.child': model('child', { depends_on: { nodes: ['model.pkg.eph'] } }),
      'model.pkg.eph': { ...model('eph', { config: { materialized: 'ephemeral' }, depends_on: { nodes: [] } }), unique_id: 'model.pkg.eph', package_name: 'pkg' },
    }),
    '/p/target/compiled/shop/models/child.sql': { content: CHILD_SQL, mtimeMs: 2000 },
    '/p/models/child.sql': { content: 'select 1', mtimeMs: 1000 },
    '/p/vendor/pkg/models/eph.sql': { content: 'select 1 as id', mtimeMs: 3000 },
  })
  expect('message' in (await localGraph($, 'child', null))).toBe(true)
  expect(compiles.count).toBeGreaterThan(0)
})

test('a bare model name that two projects below the folder both hold is not given the first one\'s graph', async () => {
  const side = (name: string) => ({
    [`/m/${name}/dbt_project.yml`]: { content: `name: '${name}'\n`, mtimeMs: 100 },
    [`/m/${name}/target/manifest.json`]: manifest({ [`model.${name}.orders`]: model('orders', { unique_id: `model.${name}.orders`, package_name: name, compiled_code: 'select 1 as id' }) }),
    [`/m/${name}/models/orders.sql`]: { content: 'select 1', mtimeMs: 1000 },
  })
  const { $, compiles } = project({ ...side('a'), ...side('b') }, '/m')
  expect(await localGraph($, 'orders', null)).toEqual({ message: expect.stringContaining('more than one project') })
  expect(compiles.count).toBe(0)
  const chosen = await localGraph($, 'orders', '/m/b/models/orders.sql')
  expect(chosen).toEqual({ graph: expect.anything(), root: '/m/b', brackets: false })
})

test('a bare model name held by one project with a manifest and by another that has none yet is not given the first one\'s graph', async () => {
  const { $, compiles } = project({
    '/m/a/dbt_project.yml': { content: "name: 'a'\n", mtimeMs: 100 },
    '/m/a/target/manifest.json': manifest({ 'model.a.orders': model('orders', { unique_id: 'model.a.orders', package_name: 'a', compiled_code: 'select 1 as id' }) }),
    '/m/a/models/orders.sql': { content: 'select 1', mtimeMs: 1000 },
    '/m/b/dbt_project.yml': { content: "name: 'b'\n", mtimeMs: 100 },
    '/m/b/models/orders.sql': { content: 'select 1', mtimeMs: 1000 },
  }, '/m')
  expect(await localGraph($, 'orders', null)).toEqual({ message: expect.stringContaining('more than one project') })
  expect(compiles.count).toBe(0)
})

test('a bare model name only one project below the folder holds is compiled in that project alone', async () => {
  const { $, compiles } = project({
    '/m/a/dbt_project.yml': { content: "name: 'a'\n", mtimeMs: 100 },
    '/m/a/target/manifest.json': manifest({ 'model.a.orders': model('orders', { unique_id: 'model.a.orders', package_name: 'a' }) }),
    '/m/a/models/orders.sql': { content: 'select 1', mtimeMs: 1000 },
    '/m/b/dbt_project.yml': { content: "name: 'b'\n", mtimeMs: 100 },
    '/m/b/target/manifest.json': manifest({ 'model.b.other': model('other', { unique_id: 'model.b.other', package_name: 'b' }) }),
    '/m/c/dbt_project.yml': { content: "name: 'c'\n", mtimeMs: 100 },
    '/m/c/target/manifest.json': manifest({ 'model.c.other': model('other', { unique_id: 'model.c.other', package_name: 'c' }) }),
  }, '/m')
  await localGraph($, 'orders', null)
  expect(compiles.count).toBe(1)
})

test('a versioned model asked for by its bare name, with no file, is its declared latest version', async () => {
  const versions = Object.fromEntries([1, 2].map(v => [`model.shop.orders.v${v}`, model('orders', { unique_id: `model.shop.orders.v${v}`, version: v, latest_version: 2, original_file_path: `models/orders_v${v}.sql`, compiled_code: `select ${v} as v` })]))
  const { $, compiles } = project({
    '/p/dbt_project.yml': YML,
    '/p/target/manifest.json': manifest(versions),
    '/p/models/orders_v1.sql': { content: 'select 1', mtimeMs: 1000 },
    '/p/models/orders_v2.sql': { content: 'select 1', mtimeMs: 1000 },
  })
  const result = await localGraph($, 'orders', null)
  expect('graph' in result && result.graph.nodes.map(node => node.nodeId)).toContain('model.shop.orders.v2')
  expect(compiles.count).toBe(0)
})

test('a packages-install-path with a space in it is the folder an installed ephemeral model is checked in', async () => {
  const { $, compiles } = project({
    '/p/dbt_project.yml': { content: "name: 'shop'\npackages-install-path: \"vendor packages\"\n", mtimeMs: 100 },
    '/p/target/manifest.json': manifest({
      'model.shop.child': model('child', { depends_on: { nodes: ['model.pkg.eph'] } }),
      'model.pkg.eph': { ...model('eph', { config: { materialized: 'ephemeral' }, depends_on: { nodes: [] } }), unique_id: 'model.pkg.eph', package_name: 'pkg' },
    }),
    '/p/target/compiled/shop/models/child.sql': { content: CHILD_SQL, mtimeMs: 2000 },
    '/p/models/child.sql': { content: 'select 1', mtimeMs: 1000 },
    '/p/vendor packages/pkg/models/eph.sql': { content: 'select 1 as id', mtimeMs: 3000 },
  })
  expect('message' in (await localGraph($, 'child', null))).toBe(true)
  expect(compiles.count).toBeGreaterThan(0)
})

test('a table a.b is not the table named "a.b": names are matched part by part', async () => {
  const { $ } = project({
    '/p/dbt_project.yml': YML,
    '/p/target/manifest.json': manifest({
      'model.shop.dotted': model('dotted', { relation_name: '"db"."main"."a.b"' }),
      'model.shop.child': model('child', { depends_on: { nodes: [] } }),
    }),
    '/p/target/compiled/shop/models/child.sql': { content: 'select x from "db"."main"."a.b" join a.b on true', mtimeMs: 2000 },
    '/p/models/child.sql': { content: 'select 1', mtimeMs: 1000 },
    '/p/models/dotted.sql': { content: 'select 1', mtimeMs: 1000 },
  })
  const result = await localGraph($, 'child', '/p/models/child.sql')
  const nodes = 'graph' in result ? result.graph.nodes : []
  expect(nodes.filter(node => node.nodeId === 'model.shop.dotted')).toHaveLength(1)
  expect(nodes.filter(node => node.id.startsWith('rel:'))).toHaveLength(2)
})

test('a name matches the manifest table as the warehouse reads names: quoted names keep their case on Postgres and Snowflake, any case matches elsewhere', async () => {
  const bound = async (read: string, adapter: string | null, relation = '"db"."main"."orders"') => {
    const nodes = { 'model.shop.orders': model('orders', { relation_name: relation }), 'model.shop.child': model('child', { depends_on: { nodes: [] } }) }
    const { $ } = project({
      '/p/dbt_project.yml': YML,
      '/p/target/manifest.json': { content: JSON.stringify({ ...(adapter ? { metadata: { adapter_type: adapter } } : {}), nodes, sources: {} }), mtimeMs: ++written },
      '/p/target/compiled/shop/models/child.sql': { content: `select * from ${read}`, mtimeMs: 2000 },
      '/p/models/child.sql': { content: 'select 1', mtimeMs: 1000 },
      '/p/models/orders.sql': { content: 'select 1', mtimeMs: 1000 },
    })
    const result = await localGraph($, 'child', '/p/models/child.sql')
    expect('graph' in result).toBe(true)
    return ('graph' in result ? result.graph.nodes : []).some(node => node.nodeId === 'model.shop.orders')
  }
  // Postgres: a quoted name is exact, an unquoted one is lowered.
  expect(await bound('"db"."main"."ORDERS"', 'postgres')).toBe(false)
  expect(await bound('db.main.ORDERS', 'postgres')).toBe(true)
  expect(await bound('"db"."main"."orders"', 'postgres')).toBe(true)
  // Snowflake writes unquoted names, which it raises to upper case: the quoted upper-case name is the same table, a quoted lower-case one is not.
  expect(await bound('"ANALYTICS"."PUBLIC"."ORDERS"', 'snowflake', 'analytics.public.orders')).toBe(true)
  expect(await bound('analytics.public.Orders', 'snowflake', 'analytics.public.orders')).toBe(true)
  expect(await bound('"analytics"."public"."orders"', 'snowflake', 'analytics.public.orders')).toBe(false)
  // Elsewhere, and with no adapter named, any case is the same table.
  for (const adapter of ['duckdb', 'sqlserver', 'databricks', null]) expect(await bound('"db"."main"."ORDERS"', adapter)).toBe(true)
})

test('a manifest holding two tables that differ only in case binds each exact quoted name on Postgres', async () => {
  const lookup = async (read: string, adapter: string | null) => {
    const nodes = {
      'model.shop.lower': model('lower', { relation_name: '"db"."main"."foo"' }),
      'model.shop.upper': model('upper', { relation_name: '"db"."main"."Foo"' }),
      'model.shop.child': model('child', { depends_on: { nodes: [] } }),
    }
    const { $ } = project({
      '/p/dbt_project.yml': YML,
      '/p/target/manifest.json': { content: JSON.stringify({ ...(adapter ? { metadata: { adapter_type: adapter } } : {}), nodes, sources: {} }), mtimeMs: ++written },
      '/p/target/compiled/shop/models/child.sql': { content: `select * from ${read}`, mtimeMs: 2000 },
      '/p/models/child.sql': { content: 'select 1', mtimeMs: 1000 },
      '/p/models/lower.sql': { content: 'select 1', mtimeMs: 1000 },
      '/p/models/upper.sql': { content: 'select 1', mtimeMs: 1000 },
    })
    const result = await localGraph($, 'child', '/p/models/child.sql')
    return ('graph' in result ? result.graph.nodes : []).map(node => node.nodeId).filter(Boolean)
  }
  expect(await lookup('"db"."main"."foo"', 'postgres')).toEqual(['model.shop.child', 'model.shop.lower'])
  expect(await lookup('"db"."main"."Foo"', 'postgres')).toEqual(['model.shop.child', 'model.shop.upper'])
  expect(await lookup('db.main.FOO', 'postgres')).toEqual(['model.shop.child', 'model.shop.lower'])
  // Where case does not tell names apart, two tables of one name are ambiguous and neither is bound.
  expect(await lookup('"db"."main"."foo"', 'duckdb')).toEqual(['model.shop.child'])
  // Snowflake: the quoted upper-case name is the unquoted one; a quoted lower-case one matches only a table written so.
  expect(await lookup('"db"."main"."FOO"', 'snowflake')).toEqual(['model.shop.child'])
})

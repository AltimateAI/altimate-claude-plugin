import { expect, test } from 'claude-code/testing'

import { analyse, buildGraph, parseStatement, type Catalog, type ManifestNode } from './sql-graph-local'

const table = (name: string, extra: Partial<ManifestNode> = {}): ManifestNode => ({ unique_id: `model.shop.${name}`, name, resource_type: 'model', package_name: 'shop', ...extra })
const STG_ORDERS = table('stg_orders')
const STG_PAYMENTS = table('stg_payments')
const RAW = table('customers', { unique_id: 'source.shop.raw.customers', resource_type: 'source', source_name: 'raw' })
const KNOWN: Record<string, ManifestNode> = { '"db"."main"."stg_orders"': STG_ORDERS, '"db"."main"."stg_payments"': STG_PAYMENTS, '"raw"."customers"': RAW }
const COMPILED: Record<string, string> = {
  'model.shop.stg_orders': 'with source as (select * from "db"."main"."seed_orders"), renamed as (select id as order_id, user_id as customer_id, order_date, status from source) select * from renamed',
  'model.shop.stg_payments': 'select payment_id, order_id, payment_method, amount / 100 as amount from "db"."main"."seed_payments"',
}
const catalog: Catalog = {
  find: parts => KNOWN[parts.map(part => `"${part}"`).join('.')] ?? null,
  compiled: async node => COMPILED[node.unique_id ?? ''] ?? null,
}

// The jaffle_shop orders model, compiled.
const ORDERS = `with orders as (

    select * from "db"."main"."stg_orders"

),

payments as (

    select * from "db"."main"."stg_payments"

),

order_payments as (

    select
        order_id,
        sum(case when payment_method = 'credit_card' then amount else 0 end) as credit_card_amount,
        sum(amount) as total_amount

    from payments

    group by order_id

),

final as (

    select
        orders.order_id,
        orders.customer_id,
        order_payments.credit_card_amount,
        order_payments.total_amount as amount

    from orders

    left join order_payments
        on orders.order_id = order_payments.order_id

)

select * from final`

const names = (graph: { nodes: { id: string; name: string }[] }) => graph.nodes.map(node => node.id)
const into = (graph: { edges: [string, string][] }, id: string) => graph.edges.filter(([, to]) => to === id).map(([from]) => from)

test('the WITH clause is split into its blocks and the final select, whatever the layout', () => {
  const parsed = parseStatement(ORDERS)!
  expect(parsed.ctes.map(cte => cte.name)).toEqual(['orders', 'payments', 'order_payments', 'final'])
  expect(parsed.final).toBe('select * from final')
  expect(parseStatement('with a (x, y) as materialized (select 1, 2), "B c" as (select (1)) select * from a;')!.ctes.map(cte => cte.name)).toEqual(['a', 'B c'])
  expect(parseStatement('select 1')).toEqual({ ctes: [], final: 'select 1' })
  expect(parseStatement('with a as (select 1')).toBeNull()
})

test('a comment or a string never makes a block, a read or a column', () => {
  const parsed = parseStatement("-- with x as (select 1)\nwith a as (select ', b as (' as s /* from nowhere */ from t) select * from a")!
  expect(parsed.ctes.map(cte => cte.name)).toEqual(['a'])
  expect(analyse(parsed.ctes[0]!.body).reads.map(read => read.parts)).toEqual([['t']])
})

test('the graph of the jaffle orders model: blocks, the tables each reads, the left join, the group by and the final select', async () => {
  const graph = (await buildGraph(ORDERS, 'orders', 'model.shop.orders', catalog))!
  expect(names(graph).filter(id => !id.includes(':join') && !id.includes(':group'))).toEqual(['cte:orders', 'rel:model.shop.stg_orders', 'cte:payments', 'rel:model.shop.stg_payments', 'cte:order_payments', 'cte:final', 'final'])
  expect(into(graph, 'cte:orders')).toEqual(['rel:model.shop.stg_orders'])
  expect(into(graph, 'cte:payments')).toEqual(['rel:model.shop.stg_payments'])
  expect(into(graph, 'cte:order_payments')).toEqual(['cte:payments', 'cte:order_payments:group'])
  // The left join is its own node between the CTE it reads and the CTE that joins it.
  expect(graph.nodes.find(node => node.id === 'cte:final:join:0')).toMatchObject({ name: 'LEFT JOIN', sql: 'LEFT JOIN order_payments' })
  expect(into(graph, 'cte:final:join:0')).toEqual(['cte:order_payments'])
  expect(into(graph, 'cte:final')).toEqual(['cte:orders', 'cte:final:join:0'])
  expect(graph.nodes.find(node => node.id === 'cte:order_payments:group')).toMatchObject({ name: 'GROUP BY', sql: 'group by order_id' })
  expect(into(graph, 'final')).toEqual(['cte:final'])
  expect(graph.nodes.find(node => node.id === 'final')).toMatchObject({ name: 'orders', type: 'model', nodeId: 'model.shop.orders', sql: 'select * from final' })
})

test('column counts come from the select lists, followed through a star into the model it reads; a star it cannot follow gives no count', async () => {
  const graph = (await buildGraph(ORDERS, 'orders', undefined, catalog))!
  const count = (id: string) => graph.nodes.find(node => node.id === id)!.columns.length
  expect(count('cte:orders')).toBe(4)
  expect(count('cte:payments')).toBe(4)
  expect(count('cte:order_payments')).toBe(3)
  expect(count('cte:final')).toBe(4)
  expect(count('final')).toBe(4)
  expect(graph.nodes.find(node => node.id === 'rel:model.shop.stg_orders')!.columns.map(column => column.name)).toEqual(['order_id', 'customer_id', 'order_date', 'status'])
  // A column keeps what it was computed from.
  expect(graph.nodes.find(node => node.id === 'cte:final')!.columns.map(column => [column.name, column.expression])).toEqual([
    ['order_id', 'orders.order_id'],
    ['customer_id', 'orders.customer_id'],
    ['credit_card_amount', 'order_payments.credit_card_amount'],
    ['amount', 'order_payments.total_amount'],
  ])
  const star = (await buildGraph('with s as (select * from "raw"."customers") select * from s', 'm', undefined, catalog))!
  expect(star.nodes.find(node => node.id === 'cte:s')!.columns).toEqual([])
  expect(star.nodes.find(node => node.id === 'final')!.columns).toEqual([])
  // A table the manifest does not know stays as written, with no columns.
  const loose = (await buildGraph('select * from other.thing', 'm', undefined, catalog))!
  expect(loose.nodes.find(node => node.id === 'rel:other.thing')).toMatchObject({ name: 'other.thing', type: 'table', columns: [] })
})

test('a source is named as the source, and a CTE that shares a model\'s name is not that model', async () => {
  const graph = (await buildGraph('with stg_orders as (select * from "raw"."customers") select * from stg_orders', 'stg_orders', undefined, catalog))!
  expect(graph.nodes.find(node => node.id === 'rel:source.shop.raw.customers')).toMatchObject({ name: 'raw.customers', type: 'source' })
  expect(into(graph, 'final')).toEqual(['cte:stg_orders'])
})

test('from inside extract, trim or is distinct from is not a table', () => {
  const reads = analyse("select extract(year from created_at) as y, trim(both ' ' from name) as n, a is distinct from b as d from events e join users u on u.id = e.user_id").reads
  expect(reads.map(read => [read.parts.join('.'), read.alias, read.join])).toEqual([
    ['events', 'e', null],
    ['users', 'u', 'JOIN'],
  ])
})

test('join kinds are named and a subquery or a table function is not a table', () => {
  const reads = analyse('select 1 from a left outer join b on 1 = 1 cross join c, generate_series(1, 3) join (select 1) d on 1 = 1').reads
  expect(reads.map(read => [read.parts.join('.'), read.join])).toEqual([
    ['a', null],
    ['b', 'LEFT OUTER JOIN'],
    ['c', 'CROSS JOIN'],
  ])
})

test('select items are named by alias, by column, or by their text; a star with a modifier, a union or a duplicate name leaves the count out', async () => {
  const items = analyse('select a, t.b, c as d, count(*) n, x + 1 from t').items!
  expect(items.map(item => [item.name, item.expression])).toEqual([
    ['a', null],
    ['b', 't.b'],
    ['d', 'c'],
    ['n', 'count(*)'],
    ['x + 1', null],
  ])
  const columns = async (sql: string) => (await buildGraph(sql, 'm', undefined, catalog))!.nodes.find(node => node.id === 'cte:s')!.columns.length
  expect(await columns('with s as (select * exclude (x) from stg_orders) select 1')).toBe(0)
  expect(await columns('with s as (select order_id from "db"."main"."stg_orders" union all select order_id from "db"."main"."stg_orders") select 1')).toBe(1)
  expect(await columns('with s as (select a.order_id, b.order_id from "db"."main"."stg_orders" a join "db"."main"."stg_payments" b on true) select 1')).toBe(0)
  expect(await columns('with s as (select * from "db"."main"."stg_orders" o join "db"."main"."stg_payments" p on true) select 1')).toBe(0)
})

test('a recursive block sees itself, and a block never reads one defined after it', async () => {
  const graph = (await buildGraph('with recursive r as (select 1 as n union all select n + 1 from r where n < 3), later as (select * from r) select * from r', 'm', undefined, catalog))!
  expect(into(graph, 'cte:r')).toEqual([])
  expect(into(graph, 'cte:later')).toEqual(['cte:r'])
  const early = (await buildGraph('with a as (select * from b), b as (select 1 as x) select * from a', 'm', undefined, catalog))!
  expect(into(early, 'cte:a')).toEqual(['rel:b'])
})

test('a comment inside a select list or a quoted name with SQL words in it never changes what is read or counted', () => {
  expect(analyse('select * /* note */ from a').items).toEqual([{ star: true, modified: false, name: '*', expression: null }])
  expect(analyse('select 1 as x -- from phantom\n from "from phantom"').reads.map(read => read.parts)).toEqual([['from phantom']])
  expect(analyse('select "a, b" as c from t').items!.map(item => item.name)).toEqual(['c'])
})

test('every relation of a comma list is read, and a name a nested WITH defines is not a table', () => {
  expect(analyse('select 1 from a x, b, c as z').reads.map(read => [read.parts.join('.'), read.alias, read.join])).toEqual([['a', 'x', null], ['b', null, null], ['c', 'z', null]])
  const nested = analyse('select * from (with inner_one as (select 1 as a) select a from inner_one) s')
  expect(nested.reads.map(read => read.parts.join('.'))).not.toContain('inner_one')
  expect(nested.derived).toBe(true)
})

test('a quoted column-list name that holds a comma or a parenthesis is one name', () => {
  const ctes = parseStatement('with a ("x,y", z, "p)q") as (select 1, 2, 3) select * from a')!.ctes
  expect(ctes[0]!.names).toEqual(['x,y', 'z', 'p)q'])
})

test('a table named "lateral" in quotes is a table; the LATERAL keyword is not', () => {
  const read = (sql: string) => analyse(sql).reads.map(one => one.parts.join('.'))
  expect(read('select * from "lateral"')).toEqual(['lateral'])
  expect(read('select * from a join "Lateral" l on true')).toEqual(['a', 'Lateral'])
  expect(analyse('select * from a, lateral flatten(input => a.x) f').uncertain).toBe(true)
  expect(read('select * from a, lateral flatten(input => a.x) f')).toEqual(['a'])
})

test('as of, at(...) and before(...) after a table are time travel, not an alias, and the alias after them is kept', () => {
  const alias = (sql: string) => analyse(sql).reads.map(one => [one.parts.join('.'), one.alias])
  expect(alias("select * from t as of timestamp '2020-01-01'")).toEqual([['t', null]])
  expect(alias("select * from t as of timestamp '2020-01-01' x")).toEqual([['t', 'x']])
  expect(alias("select * from t timestamp as of '2020-01-01' as x join u on true")).toEqual([['t', 'x'], ['u', null]])
  expect(alias('select * from t for version as of 5 x where x.a = 1')).toEqual([['t', 'x']])
  expect(alias('select * from t for system_time as of current_timestamp() x')).toEqual([['t', 'x']])
  expect(alias("select * from t at(timestamp => '2020-01-01'::timestamp) x")).toEqual([['t', 'x']])
  expect(alias('select * from t at(offset => -60) as t_old')).toEqual([['t', 't_old']])
  expect(alias('select * from a, t at(offset => -(60 * 2)) x, u')).toEqual([['a', null], ['t', 'x'], ['u', null]])
  expect(alias('select * from t before (statement => \'q\') join u as v on true')).toEqual([['t', null], ['u', 'v']])
  expect(alias('select * from t before (statement => \'q\') q join u as v on true')).toEqual([['t', 'q'], ['u', 'v']])
  expect(alias('select * from a, t as of timestamp x')).toEqual([['a', null], ['t', null]])
  // The spacing never splits the value from the alias, and a value with no alias after it stays the value, for every form of value.
  for (const gap of [' ', '  ', '   ', '\n  ']) {
    const forms: [string, string | null][] = [
      [`timestamp${gap}x`, null],
      [`timestamp${gap}x${gap}y`, 'y'],
      [`timestamp${gap}x${gap}as${gap}y`, 'y'],
      [`timestamp${gap}'2020-01-01'`, null],
      [`timestamp${gap}'2020-01-01'${gap}y`, 'y'],
      [`timestamp${gap}'2020-01-01'${gap}as${gap}y`, 'y'],
      [`timestamp${gap}''${gap}y`, 'y'],
      [`5`, null],
      [`5${gap}y`, 'y'],
      [`current_timestamp()`, null],
      [`current_timestamp()${gap}y`, 'y'],
      [`current_timestamp ( )${gap}as${gap}y`, 'y'],
      [`5::int`, null],
      [`5::int${gap}y`, 'y'],
    ]
    for (const [clause, want] of forms) {
      expect(alias(`select * from t for version as of${gap}${clause} where true`)).toEqual([['t', want]])
      expect(alias(`select * from a, t as of${gap}${clause} join u on true`)).toEqual([['a', null], ['t', want], ['u', null]])
    }
  }
  expect(alias('select * from t for version as of  5 x where x.a = 1')).toEqual([['t', 'x']])
  expect(alias('select * from t as of timestamp   x')).toEqual([['t', null]])
  expect(alias('select * from t as of timestamp x')).toEqual([['t', null]])
  expect(alias("select * from t as of timestamp '2020-01-01' where true")).toEqual([['t', null]])
  // Ordinary aliases, with and without `as`, are kept.
  expect(alias('select * from t as x, u y')).toEqual([['t', 'x'], ['u', 'y']])
})

test('a CTE column list names the columns; one that does not match the select list shows none; a union by name shows none', async () => {
  const listed = (await buildGraph('with a (x, y) as (select 1, 2) select * from a', 'm', undefined, catalog))!
  expect(listed.nodes.find(node => node.id === 'cte:a')!.columns.map(column => column.name)).toEqual(['x', 'y'])
  const wrong = (await buildGraph('with a (x) as (select 1, 2) select * from a', 'm', undefined, catalog))!
  expect(wrong.nodes.find(node => node.id === 'cte:a')!.columns).toEqual([])
  expect(analyse('select a from t union all by name select b from u').items).toBeNull()
})

test('blocks that differ only in case are not guessed at, and a model that reads itself still gets its graph', async () => {
  expect(await buildGraph('with "A" as (select 1), "a" as (select 2) select * from "A"', 'm', undefined, catalog)).toBeNull()
  const itself = table('incr')
  const loop: Catalog = { find: parts => (parts[parts.length - 1] === 'incr' ? itself : null), compiled: async () => 'select * from "db"."main"."incr"' }
  const graph = (await buildGraph('select id from "db"."main"."incr"', 'incr', 'model.shop.incr', loop))!
  expect(graph.nodes.map(node => node.id).sort()).toEqual(['final', 'rel:model.shop.incr'])
})

test('a nested WITH name hides only reads inside it; a bracket-quoted name hides its words; a select with no FROM stops at its trailing clause', () => {
  const reads = analyse('select * from inner_one, (with inner_one as (select 1 as a) select a from inner_one) s').reads
  expect(reads.map(read => [read.parts.join('.'), read.depth])).toEqual([['inner_one', 0]])
  expect(analyse('select [from phantom] from [actual]', true).reads.map(read => read.parts)).toEqual([['actual']])
  expect(analyse('with x as (select [a)b] from t) select * from x', true).reads.map(read => read.parts.join('.'))).toEqual(['t'])
  expect(analyse('select 1 as x order by x').items!.map(item => item.name)).toEqual(['x'])
})

test('an array subscript keeps its nesting while a bracket-quoted name stays one token, in the select list of every block', async () => {
  const sql = 'with x as (select a[coalesce(i, 1)] as value from t) select * from x'
  const graph = (await buildGraph(sql, 'm', undefined, catalog))!
  expect(graph.nodes.find(node => node.id === 'final')!.columns.map(column => column.name)).toEqual(['value'])
  expect(graph.nodes.find(node => node.id === 'cte:x')!.columns.map(column => column.name)).toEqual(['value'])
  expect(analyse('select [a,b], c from t', true).items!.map(item => item.name)).toEqual(['a,b', 'c'])
})

test('a comma list that follows a join condition is read too', () => {
  const reads = analyse('select 1 from a join b on a.id = b.id, c where c.x = 1').reads
  expect(reads.map(read => [read.parts.join('.'), read.join])).toEqual([['a', null], ['b', 'JOIN'], ['c', null]])
})

test('a comma list is read after a derived table and a join condition with a subquery; a nested WITH name hides only its own scope', () => {
  const list = (sql: string) => analyse(sql).reads.map(read => read.parts.join('.'))
  expect(list('select 1 from a, (select * from b) s, c')).toEqual(['a', 'b', 'c'])
  expect(list('select 1 from a join d on exists (select 1 from e where e.x = a.x), c')).toEqual(['a', 'd', 'e', 'c'])
  expect(list('select * from (with x as (select 1) select * from x) a cross join (select * from x) b')).toEqual(['x'])
})

test('a derived table before a comma, a subquery beside another, and is distinct from in a select list are each read as written', () => {
  const list = (sql: string) => analyse(sql).reads.map(read => read.parts.join('.'))
  expect(list('select * from (select * from a) x, b')).toEqual(['a', 'b'])
  expect(list('select 1 from c where exists(select x from a) and exists(select y, z from b where true)')).toEqual(['c', 'a', 'b'])
  expect(analyse('select a is distinct from b as differs, c from t').items!.map(item => item.name)).toEqual(['differs', 'c'])
})

test('a nested WITH name is a block only after its own definition; distinct on and lateral are read as written', async () => {
  expect(analyse('select * from (with orders as (select * from orders) select * from orders) s').reads.map(read => read.parts.join('.'))).toEqual(['orders'])
  const sels = async (sql: string) => (await buildGraph(sql, 'm', undefined, catalog))!.nodes.find(node => node.id === 'final')!.columns.map(column => column.name)
  expect(await sels('with s as (select 1 as id, 2 as val) select distinct on (id) * from s')).toEqual(['id', 'val'])
  expect(await sels('with a as (select 1 as id) select * from a cross join lateral (select 2 as val) s')).toEqual([])
})

test('SQL the reader cannot read with confidence keeps the blocks it is sure of and marks the graph incomplete', async () => {
  const odd = 'with a as (select * from "db"."main"."stg_orders"), b as (with x as (select 1 as n) select n from x union all by name select 2 as n) select * from b, a'
  const graph = await buildGraph(odd, 'm', undefined, catalog)
  expect(graph?.incomplete).toBe(true)
  expect(graph?.nodes.map(node => node.id)).toContain('cte:a')
  expect(graph?.edges).toContainEqual(['rel:model.shop.stg_orders', 'cte:a'])
  const plain = await buildGraph('with a as (select * from "db"."main"."stg_orders") select * from a', 'm', undefined, catalog)
  expect(plain?.incomplete).toBeUndefined()
})

test('a lateral function and a nested recursive WITH add no table edge and mark the graph incomplete', async () => {
  const flat = await buildGraph('select * from "db"."main"."stg_orders" a, lateral flatten(input => a.payload) f', 'm', undefined, catalog)
  expect(flat?.incomplete).toBe(true)
  expect(flat?.nodes.map(node => node.id)).not.toContain('rel:lateral')
  const rec = await buildGraph('with a as (with recursive t as (select 1 as n union all select n + 1 from t) select * from t) select * from a', 'm', undefined, catalog)
  expect(rec?.incomplete).toBe(true)
  expect(rec?.nodes.map(node => node.id)).not.toContain('rel:t')
})

test('a table read deep in one chain has the same columns when a later block reads it directly', async () => {
  const chain = ['a', 'b', 'c', 'd', 'e']
  const nodes = Object.fromEntries(chain.map(name => [`"db"."main"."${name}"`, table(name)]))
  const sql: Record<string, string> = {
    'model.shop.a': 'select * from "db"."main"."b"',
    'model.shop.b': 'select * from "db"."main"."c"',
    'model.shop.c': 'select * from "db"."main"."d"',
    'model.shop.d': 'select * from "db"."main"."e"',
    'model.shop.e': 'select id from "db"."main"."seed"',
  }
  const deep: Catalog = { find: parts => nodes[parts.map(part => `"${part}"`).join('.')] ?? null, compiled: async node => sql[node.unique_id ?? ''] ?? null }
  const graph = (await buildGraph('with x as (select * from "db"."main"."a"), y as (select * from "db"."main"."d") select * from y', 'm', undefined, deep))!
  expect(graph.nodes.find(node => node.id === 'cte:y')!.columns.map(column => column.name)).toEqual(['id'])
  expect(graph.nodes.find(node => node.id === 'final')!.columns.map(column => column.name)).toEqual(['id'])
})

test('a table function after a comma in FROM marks the block uncertain and not followable, so its columns are not traced to the table alone', () => {
  const one = analyse('select t.id, x from "db"."main"."stg_orders" t, unnest(t.arr) as u(x)')
  expect(one.uncertain).toBe(true)
  expect(one.derived).toBe(true)
  const plainList = analyse('select * from "db"."main"."stg_orders" a, "db"."main"."stg_payments" b')
  expect(plainList.uncertain).toBe(false)
  expect(plainList.derived).toBe(false)
})

test('a table function as the first FROM item or after a JOIN marks the block uncertain, and a real table beside it is still read', () => {
  const first = analyse('select * from unnest(array[1,2]) u')
  expect(first.uncertain).toBe(true)
  expect(first.derived).toBe(true)
  const joined = analyse('select a.id from "db"."main"."stg_orders" a cross join unnest(a.arr) u')
  expect(joined.uncertain).toBe(true)
  expect(joined.derived).toBe(true)
  const beside = analyse('select * from unnest(array[1,2]) u, "db"."main"."stg_orders" t')
  expect(beside.uncertain).toBe(true)
  expect(beside.reads.map(read => read.parts.join('.'))).toContain('db.main.stg_orders')
  const expression = analyse('select extract(year from created_at) as y from "db"."main"."stg_orders"')
  expect(expression.uncertain).toBe(false)
})

test('the commas of an array constructor are not select-list separators', () => {
  expect(analyse('select array[1, 2] as xs, 3 as b from t').items?.length).toBe(2)
  expect(analyse('select array[array[1, 2], array[3, 4]] as ys from t').items?.map(one => one.name)).toEqual(['ys'])
})

test('a fetch or offset clause ends the select list and is no column', async () => {
  const final = async (sql: string) => (await buildGraph(sql, 'm', undefined, catalog))!.nodes.find(node => node.id === 'final')!.columns.map(column => column.name)
  expect(await final('select 1 as n fetch first 1 row only')).toEqual(['n'])
  expect(await final('select 1 as n offset 0 rows')).toEqual(['n'])
  expect(await final('with x as (select 1 as n fetch first 1 row only) select * from x')).toEqual(['n'])
  expect(await final('select fetch from t')).toEqual(['fetch'])
})

test('a quoted name with a doubled quote is one name', async () => {
  const graph = (await buildGraph('with "a""b" as (select 1 as x) select * from "a""b"', 'm', undefined, catalog))!
  expect(graph).not.toBeNull()
  expect(into(graph, 'final')).toEqual(['cte:a"b'])
  expect(graph.nodes.find(node => node.id === 'final')!.columns.map(column => column.name)).toEqual(['x'])
})

test('recursion is read from the WITH header, not from a comment or a string', async () => {
  const graph = (await buildGraph('with events as (select 1 as id from events -- with recursive\n) select * from events', 'm', undefined, catalog))!
  expect(names(graph)).toContain('rel:events')
  expect(into(graph, 'cte:events')).toEqual(['rel:events'])
  const real = (await buildGraph('with recursive t as (select 1 as n union all select n + 1 from t) select * from t', 'm', undefined, catalog))!
  expect(into(real, 'cte:t')).toEqual([])
})

test('a CTE is bound as the warehouse reads names: Postgres keeps a quoted name exact, any other adapter reads every name in any case', async () => {
  const bound = async (sql: string, fold: 'lower' | 'upper' | null) => into((await buildGraph(sql, 'm', undefined, catalog, false, fold))!, 'final')
  expect(await bound('with "Foo" as (select 1 as x) select * from Foo', 'lower')).toEqual(['rel:foo'])
  expect(await bound('with Foo as (select 1 as x) select * from "Foo"', 'lower')).toEqual(['rel:Foo'])
  expect(await bound('with "Foo" as (select 1 as x) select * from "Foo"', 'lower')).toEqual(['cte:Foo'])
  expect(await bound('with Foo as (select 1 as x) select * from foo', 'lower')).toEqual(['cte:foo'])
  expect(await bound('with "Foo" as (select 1 as x) select * from Foo', null)).toEqual(['cte:foo'])
  expect(await bound('with Foo as (select 1 as x) select * from "Foo"', null)).toEqual(['cte:foo'])
  // Snowflake raises an unquoted name to upper case: a quoted upper-case CTE is the unquoted one, a quoted lower-case one is not.
  expect(await bound('with "FOO" as (select 1 as x) select * from foo', 'upper')).toEqual(['cte:FOO'])
  expect(await bound('with "foo" as (select 1 as x) select * from foo', 'upper')).toEqual(['rel:FOO'])
})

test('a quoted CTE read by a later CTE, or by itself when recursive, is the CTE and not an external table', async () => {
  const graph = async (sql: string, fold: 'lower' | 'upper') => (await buildGraph(sql, 'm', undefined, catalog, false, fold))!
  const lower = await graph('with "Foo" as (select 1 as x), b as (select * from "Foo") select * from b', 'lower')
  expect(into(lower, 'cte:b')).toEqual(['cte:Foo'])
  expect(names(lower).filter(id => id.startsWith('rel:'))).toEqual([])
  const upper = await graph('with "foo" as (select 1 as x), b as (select * from "foo") select * from b', 'upper')
  expect(into(upper, 'cte:B')).toEqual(['cte:foo'])
  expect(names(upper).filter(id => id.startsWith('rel:'))).toEqual([])
  const recursive = await graph('with recursive "Foo" as (select 1 as x union all select x + 1 from "Foo" where x < 3) select * from "Foo"', 'lower')
  expect(names(recursive).filter(id => id.startsWith('rel:'))).toEqual([])
})

test('two CTEs that differ only in quoting are two nodes, and the final select reads the one it names', async () => {
  const sql = 'with Foo as (select 1 as x), "Foo" as (select 2 as y) select * from "Foo"'
  const lower = (await buildGraph(sql, 'm', undefined, catalog, false, 'lower'))!
  expect(lower.nodes.filter(node => node.type === 'cte').map(node => [node.id, node.sql, node.columns.map(column => column.name)])).toEqual([
    ['cte:foo', 'select 1 as x', ['x']],
    ['cte:Foo', 'select 2 as y', ['y']],
  ])
  expect(into(lower, 'final')).toEqual(['cte:Foo'])
  // Snowflake: the unquoted name is raised to upper case, a quoted lower-case one is another name.
  const upper = (await buildGraph('with foo as (select 1 as x), "foo" as (select 2 as y) select * from "foo"', 'm', undefined, catalog, false, 'upper'))!
  expect(upper.nodes.filter(node => node.type === 'cte').map(node => [node.id, node.sql])).toEqual([['cte:FOO', 'select 1 as x'], ['cte:foo', 'select 2 as y']])
  expect(into(upper, 'final')).toEqual(['cte:foo'])
})

test('two relations that differ only in a quoted name\'s case are two nodes on Postgres, one elsewhere', async () => {
  const sql = 'select a.x, b.x from foo a join "Foo" b on a.id = b.id'
  const relations = async (fold: 'lower' | null) => names((await buildGraph(sql, 'm', undefined, catalog, false, fold))!).filter(id => id.startsWith('rel:'))
  expect(await relations('lower')).toEqual(['rel:foo', 'rel:Foo'])
  expect(await relations(null)).toEqual(['rel:foo'])
})

test('a star takes only the table its qualifier names, as the warehouse reads names', async () => {
  const tables: Catalog = {
    find: parts => table(parts.join('_'), { unique_id: parts.join('.') }),
    compiled: async node => `select ${node.unique_id!.replace(/\W/g, '_')}_id from t`,
  }
  const columns = async (sql: string, fold: 'lower' | null) => (await buildGraph(sql, 'm', undefined, tables, false, fold))!.nodes.find(node => node.id === 'final')!.columns.map(column => column.name)
  expect(await columns('select "a".* from foo "a" join bar "A" on true', 'lower')).toEqual(['foo_id'])
  expect(await columns('select "A".* from foo "a" join bar "A" on true', 'lower')).toEqual(['bar_id'])
  expect(await columns('select "a.b".* from foo "a.b" join bar b on true', 'lower')).toEqual(['foo_id'])
  expect(await columns('select s1.foo.* from s1.foo join s2.foo on true', 'lower')).toEqual(['s1_foo_id'])
  expect(await columns('select a.* from foo "A" join bar b on true', 'lower')).toEqual([])
  expect(await columns('select a.* from foo "A" join bar b on true', null)).toEqual(['foo_id'])
})

test('a table named "a.b" and the table a.b are two relations', async () => {
  const graph = (await buildGraph('select l.id from "a.b" l join a.b r on l.id = r.id', 'm', undefined, catalog))!
  expect(names(graph).filter(id => id.startsWith('rel:'))).toHaveLength(2)
})

test('a semi or anti join adds none of its right side\'s columns, and keeps its name', async () => {
  for (const kind of ['semi', 'anti']) {
    const graph = (await buildGraph(`select * from "db"."main"."stg_orders" o ${kind} join "db"."main"."stg_payments" p on o.order_id = p.order_id`, 'm', undefined, catalog))!
    expect(graph.nodes.find(node => node.id === 'final')!.columns.map(column => column.name)).toEqual(['order_id', 'customer_id', 'order_date', 'status'])
    expect(graph.nodes.some(node => node.name === `${kind.toUpperCase()} JOIN`)).toBe(true)
  }
})

test('a BigQuery path in one pair of backticks is the table the manifest names part by part', async () => {
  const graph = (await buildGraph('select * from `db.main.stg_orders`', 'm', undefined, catalog))!
  expect(names(graph)).toContain('rel:model.shop.stg_orders')
  expect(graph.nodes.find(node => node.id === 'final')!.columns.map(column => column.name)).toEqual(['order_id', 'customer_id', 'order_date', 'status'])
})

test('a bracket name with an escaped or inner bracket stays one name in the select list', () => {
  expect(analyse('select coalesce([a]]b], 1) as v from t', true).items!.map(item => item.name)).toEqual(['v'])
  const odd = analyse('select [a[b] as c, d as e from t', true)
  expect(odd.items!.map(item => item.name)).toEqual(['c', 'e'])
  expect(odd.reads.map(read => read.parts)).toEqual([['t']])
})

test('a nested array literal keeps its brackets balanced inside a call', () => {
  expect(analyse('select f([[1,2]], b) as v from t').items!.map(item => item.name)).toEqual(['v'])
  expect(analyse('select [[1,2],[3,4]] as x, y from t').items!.map(item => item.name)).toEqual(['x', 'y'])
})

test('whitespace before an array subscript keeps its nested select a dependency', () => {
  const reads = (sql: string) => analyse(sql).reads.map(read => read.parts.join('.')).sort()
  expect(reads('select arr[(select max(i) from indices)] as v from t')).toEqual(['indices', 't'])
  expect(reads('select arr [(select max(i) from indices)] as v from t')).toEqual(['indices', 't'])
  expect(reads('select a\n  [(select max(i) from indices)] as v from t')).toEqual(['indices', 't'])
  expect(reads('select x.y [2], arr[1] as z from t')).toEqual(['t'])
  expect(analyse('select x.y [2] as p, arr[1] as q, 5 as r from t').items!.map(item => item.name)).toEqual(['p', 'q', 'r'])
})

test('a nested array literal followed by a subscript leaves the select list whole', () => {
  const parsed = analyse('select [[1,2]] as x, a[1] as y from t')
  expect(parsed.items!.map(item => item.name)).toEqual(['x', 'y'])
  expect(parsed.reads.map(read => [read.parts.join('.'), read.depth])).toEqual([['t', 0]])
})

test('an operand keyword suffix is no output alias', () => {
  const names = (sql: string) => analyse(sql).items!.map(item => item.name)
  expect(names('select name collate nocase from t')).toEqual(['name collate nocase'])
  expect(names('select name collate "C" from t')).toEqual(['name collate "C"'])
  expect(names('select ts at time zone tz from t')).toEqual(['ts at time zone tz'])
  expect(names('select a similar to pattern from t')).toEqual(['a similar to pattern'])
  expect(names("select a like b escape esc from t")).toEqual(['a like b escape esc'])
  expect(names('select name collate nocase as n, name nick from t')).toEqual(['n', 'nick'])
})

test('a qualified column named like an operand keyword keeps its alias', () => {
  const names = (sql: string) => analyse(sql).items!.map(item => item.name)
  for (const word of ['zone', 'collate', 'to', 'escape']) expect(names(`select t.${word} x from t`)).toEqual(['x'])
})

test('an operand keyword is an alias only where no operator precedes it', () => {
  const names = (sql: string) => analyse(sql).items!.map(item => item.name)
  expect(names('select zone tz from t')).toEqual(['tz'])
  expect(names('select collate c from t')).toEqual(['c'])
  expect(names('select escape e from t')).toEqual(['e'])
  expect(names('select t . zone tz from t')).toEqual(['tz'])
})

test('nested array literals stay one output column each', async () => {
  for (const [sql, expected] of [
    ['select [NULL, [2,3]] as a, 7 as b', ['a', 'b']],
    ['select [ [1,2], [3,4] ] as matrix, 5 as keep', ['matrix', 'keep']],
    ['select [/*c*/[1,2],[3,4]] as matrix, 5 as keep', ['matrix', 'keep']],
  ] as const) {
    expect(analyse(sql).items!.map(item => item.name)).toEqual(expected)
    const graph = (await buildGraph(sql, 'm', undefined, catalog))!
    expect(graph.nodes.find(node => node.name === 'm')!.columns.map(column => column.name)).toEqual(expected)
  }
})

test('on a bracket-quoting adapter every [ opens a name whose contents stay hidden', () => {
  for (const kw of ['select', 'SELECT', 'Select']) {
    const parsed = analyse(`${kw} [from phantom] x, [a, b(] y FROM t`, true)
    expect(parsed.items!.map(item => item.name)).toEqual(['x', 'y'])
    expect(parsed.reads.map(read => read.parts.join('.'))).toEqual(['t'])
  }
  const parsed = analyse('select a from t where [name] like [pattern(] and [x] between [from phantom] and [upper]', true)
  expect(parsed.reads.map(read => read.parts.join('.'))).toEqual(['t'])
  const reads = (sql: string) => analyse(sql, true).reads.map(read => read.parts.join('.'))
  expect(reads('SELECT [from phantom] FROM [actual]')).toEqual(['actual'])
  expect(reads('select [a)b], [a b] from t')).toEqual(['t'])
  expect(analyse('select [a b] as x, [c]]d] as y from t', true).items!.map(item => item.name)).toEqual(['x', 'y'])
  expect(analyse('select [my col], [c]]d] from t', true).items!.map(item => item.name)).toEqual(['my col', 'c]d'])
})

test('on any other adapter a [ is an array or a subscript and a subquery inside it is read', async () => {
  const reads = (sql: string) => analyse(sql).reads.map(read => read.parts.join('.')).sort()
  expect(reads('select ARRAY[ [1], [(select max(i) from indices)] ] as v from t')).toEqual(['indices', 't'])
  expect(analyse('select ARRAY[ [1], [(select max(i) from indices)] ] as v from t').items!.map(item => item.name)).toEqual(['v'])
  expect(analyse('select [NULL, [2,3]] as a, 7 as b').items!.map(item => item.name)).toEqual(['a', 'b'])
  expect(analyse('select [ [1,2], [3,4] ] as matrix, 5 as keep').items!.map(item => item.name)).toEqual(['matrix', 'keep'])
  // The graph and the scan agree on the columns.
  const sql = 'select [NULL, [2,3]] as a, 7 as b'
  expect((await buildGraph(sql, 'm', undefined, catalog))!.nodes.find(node => node.name === 'm')!.columns.map(column => column.name)).toEqual(['a', 'b'])
  expect((await buildGraph('select [a[b] as c, d as e from t', 'm', undefined, catalog, true))!.nodes.find(node => node.name === 'm')!.columns.map(column => column.name)).toEqual(['c', 'e'])
})

test('a collation does not become a column that stars carry downstream', async () => {
  const graph = (await buildGraph('with x as (select name collate nocase from people) select * from x', 'm', undefined, catalog))!
  const cols = graph.nodes.flatMap(node => node.columns.map(column => column.name))
  expect(cols).not.toContain('nocase')
})

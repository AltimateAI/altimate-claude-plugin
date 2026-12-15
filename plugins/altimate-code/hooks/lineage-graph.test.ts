import { expect, test } from 'claude-code/testing'

import {
  buildGraph,
  columnsFromModelLineage,
  selectItems,
  columnsFromMetadata,
  countText,
  downstreamArt,
  findModel,
  graphFromSql,
  projectLayout,
  impactOf,
  testCountText,
  testsOnColumn,
  parseDbtLineage,
  reachFromMetadata,
  type Segment,
  severityOf,
  subgraph,
  svgColumns,
  toSvg,
  touchedColumns,
  upstreamArt,
  walkTargets,
  warehouseEdges,
} from './lineage-graph'
import { cells } from './query-wide'

const model = (name: string, deps: string[], extra: Record<string, unknown> = {}) => ({
  resource_type: 'model',
  name,
  original_file_path: `models/${name}.sql`,
  relation_name: `"shop"."main"."${name}"`,
  depends_on: { nodes: deps.map(dep => (dep.includes('.') ? dep : `model.shop.${dep}`)) },
  config: { materialized: 'view' },
  columns: {},
  ...extra,
})

export const MANIFEST = {
  nodes: {
    'model.shop.stg_orders': model('stg_orders', []),
    'model.shop.stg_payments': model('stg_payments', []),
    'model.shop.stg_refunds': model('stg_refunds', []),
    'model.shop.stg_customers': model('stg_customers', []),
    'model.shop.int_orders': model('int_orders', ['stg_orders', 'stg_payments', 'stg_refunds']),
    'model.shop.fct_orders': model('fct_orders', ['int_orders', 'stg_customers'], {
      config: { materialized: 'table' },
      columns: { order_id: { name: 'order_id' }, revenue: { name: 'revenue' }, gross_revenue: { name: 'gross_revenue' }, status: { name: 'status' } },
    }),
    'model.shop.fct_revenue_daily': model('fct_revenue_daily', ['fct_orders']),
    'model.shop.mart_cohort_ltv': model('mart_cohort_ltv', ['fct_orders']),
    'model.shop.legacy_orders_v1': model('legacy_orders_v1', ['fct_orders']),
    'model.shop.rpt_a': model('rpt_a', ['fct_orders']),
    'model.shop.rpt_b': model('rpt_b', ['fct_orders']),
    'model.shop.rpt_finance_weekly': model('rpt_finance_weekly', ['fct_revenue_daily']),
    'test.shop.not_null_fct_orders_order_id': { resource_type: 'test', name: 'not_null', depends_on: { nodes: ['model.shop.fct_orders'] } },
  },
  sources: {},
  exposures: {
    'exposure.shop.exec_revenue': { resource_type: 'exposure', name: 'exec_revenue', label: 'Exec Revenue', depends_on: { nodes: ['model.shop.fct_revenue_daily'] } },
    'exposure.shop.cohort_ltv': { resource_type: 'exposure', name: 'cohort_ltv', label: 'Cohort LTV', depends_on: { nodes: ['model.shop.mart_cohort_ltv'] } },
  },
}

const text = (rows: Segment[][]) => rows.map(row => row.map(one => one.text).join('').trimEnd())

test('a narrow pane keeps names of twelve characters or fewer whole', () => {
  const graph = buildGraph(MANIFEST)
  const rows = text(upstreamArt(graph, 'model.shop.fct_orders', false, 20))
  expect(rows.join('\n')).toContain('stg_payments')
})

test('a folded upstream list says which key unfolds it, bracket included', () => {
  const nodes: Record<string, unknown> = { 'model.p.big': { resource_type: 'model', name: 'big', depends_on: { nodes: [] as string[] } } }
  for (let i = 0; i < 6; i++) {
    nodes[`model.p.parent_${i}`] = { resource_type: 'model', name: `parent_${i}`, depends_on: { nodes: [] } }
    ;(nodes['model.p.big'] as any).depends_on.nodes.push(`model.p.parent_${i}`)
  }
  const rows = text(upstreamArt(buildGraph({ nodes } as any), 'model.p.big'))
  expect(rows).toContain('+2 more upstream · press [ to show all')
})

test('upstream brackets each parent’s parents into it, and the parents into the model', () => {
  const graph = buildGraph(MANIFEST)
  expect(text(upstreamArt(graph, 'model.shop.fct_orders'))).toEqual([
    'stg_orders   ─┐',
    'stg_payments ─┼─▶ int_orders    ─┬─▶ ■ fct_orders',
    'stg_refunds  ─┘                  │',
    '                  stg_customers ─┘',
  ])
  expect(text(upstreamArt(graph, 'model.shop.int_orders'))).toEqual([
    'stg_orders   ─┐',
    'stg_payments ─┼─▶ ■ int_orders',
    'stg_refunds  ─┘',
  ])
  expect(text(upstreamArt(graph, 'model.shop.stg_orders'))).toEqual(['no upstream nodes'])
})

test('downstream shows three children with what reads them, the rest folded until expanded', () => {
  const graph = buildGraph(MANIFEST)
  expect(text(downstreamArt(graph, 'model.shop.fct_orders'))).toEqual([
    '■ fct_orders ─▶ fct_revenue_daily ─▶ ◆ Exec Revenue, rpt_finance_weekly',
    '             ─▶ mart_cohort_ltv   ─▶ ◆ Cohort LTV',
    '             ─▶ legacy_orders_v1',
    '             ─▶ 2 more models',
  ])
  expect(downstreamArt(graph, 'model.shop.fct_orders', true)).toHaveLength(5)
  const exposure = downstreamArt(graph, 'model.shop.fct_orders')[0]!.find(one => one.text === '◆ Exec Revenue')
  expect(exposure?.color).toBe('suggestion')
  expect(text(downstreamArt(graph, 'model.shop.rpt_a'))).toEqual(['■ rpt_a nothing reads this model'])
})

test('a narrow pane cuts a long downstream name as it cuts an upstream one, and leaves a wide pane alone', () => {
  const nodes = { 'model.shop.base': model('base', []), 'model.shop.a_very_long_downstream_model_name': model('a_very_long_downstream_model_name', ['base']) }
  const graph = buildGraph({ nodes, sources: {}, exposures: {} })
  expect(text(downstreamArt(graph, 'model.shop.base'))).toEqual(['■ base ─▶ a_very_long_downstream_model_name'])
  expect(text(downstreamArt(graph, 'model.shop.base', false, 100))).toEqual(['■ base ─▶ a_very_long_downstream_model_name'])
  const narrow = text(downstreamArt(graph, 'model.shop.base', false, 24))
  expect(narrow).toEqual(['■ base ─▶ a_very_long_d…'])
  expect(cells(narrow[0]!)).toBeLessThanOrEqual(24)
})

test('every downstream row fits a narrow pane, grandchildren, several dashboards and the folded row included', () => {
  const nodes: Record<string, unknown> = { 'model.shop.base': model('base', []) }
  const exposures: Record<string, unknown> = {}
  for (const kid of ['child_number_one', 'child_number_two', 'child_three', 'child_four', 'child_five']) nodes[`model.shop.${kid}`] = model(kid, ['base'])
  for (const grand of ['grandchild_alpha', 'grandchild_beta']) nodes[`model.shop.${grand}`] = model(grand, ['child_number_one'])
  nodes['model.shop.only_grand'] = model('only_grand_child_model_name', ['child_number_two'])
  for (const one of ['alpha', 'beta', 'gamma'])
    exposures[`exposure.shop.${one}`] = { resource_type: 'exposure', name: one, label: `Dashboard ${one} with a long label`, depends_on: { nodes: ['model.shop.child_number_one', 'model.shop.child_three'] } }
  const graph = buildGraph({ nodes, sources: {}, exposures })
  for (const expanded of [false, true]) {
    for (const width of [24, 30, 36, 44, 60, 80]) {
      for (const row of text(downstreamArt(graph, 'model.shop.base', expanded, width))) expect(cells(row)).toBeLessThanOrEqual(width)
    }
  }
  // Roomy enough, nothing is cut.
  expect(text(downstreamArt(graph, 'model.shop.base', false, 200))[0]).toContain('◆ Dashboard alpha with a long label')
})

test('a downstream row fits any width from 1 up, the focus name and then the arrow dropped before the child is cut', () => {
  const graph = buildGraph({ nodes: { 'model.shop.base': model('base', []), 'model.shop.a': model('a', ['base']), 'model.shop.b': model('b', ['base']) }, sources: {}, exposures: {} })
  const alone = buildGraph({ nodes: { 'model.shop.base': model('base', []) }, sources: {}, exposures: {} })
  const one = buildGraph({ nodes: { 'model.shop.base': model('base', []), 'model.shop.a': model('a', ['base']) }, sources: {}, exposures: {} })
  for (let width = 1; width <= 12; width++) {
    for (const g of [one, graph, alone]) for (const row of text(downstreamArt(g, 'model.shop.base', false, width))) expect(cells(row)).toBeLessThanOrEqual(width)
  }
  expect(text(downstreamArt(one, 'model.shop.base', false, 7))).toEqual(['■ ─▶ a'])
  expect(text(downstreamArt(one, 'model.shop.base', false, 4))).toEqual(['■ a'])
  expect(text(downstreamArt(one, 'model.shop.base', false, 1))).toEqual(['a'])
})

test('a downstream row is budgeted in terminal cells, the focus name, a wide dashboard label and a long ASCII focus included', () => {
  // Four CJK characters are eight cells but length 4: a length budget draws this row at 25 cells in a 24 cell pane.
  const wide = buildGraph({
    nodes: { 'model.shop.base': model('base', []), 'model.shop.a': model('a', ['base']) },
    sources: {},
    exposures: { 'exposure.shop.x': { resource_type: 'exposure', name: 'x', label: '漢漢漢漢', depends_on: { nodes: ['model.shop.a'] } } },
  })
  const row = text(downstreamArt(wide, 'model.shop.base', false, 24))
  expect(row).toHaveLength(1)
  expect(cells(row[0]!)).toBeLessThanOrEqual(24)
  expect(row[0]).toContain('…')
  // A focus name that alone would fill the pane is cut too, and every row of it keeps to the same budget.
  const long = 'a_focus_model_with_a_very_long_name_indeed'
  const nodes: Record<string, unknown> = { [`model.shop.${long}`]: model(long, []) }
  for (const kid of ['kid_one', 'kid_two', 'kid_three']) nodes[`model.shop.${kid}`] = model(kid, [long])
  nodes['model.shop.grand'] = model('grand', ['kid_one'])
  const graph = buildGraph({ nodes, sources: {}, exposures: {} })
  for (const width of [12, 16, 24, 30, 44]) {
    for (const expanded of [false, true]) {
      const rows = text(downstreamArt(graph, `model.shop.${long}`, expanded, width))
      expect(rows.length).toBeGreaterThan(1)
      for (const one of rows) expect(cells(one)).toBeLessThanOrEqual(width)
    }
  }
  expect(text(downstreamArt(graph, `model.shop.${long}`, false, 24))[0]!.startsWith('■ a_focus_m… ─▶ ')).toBe(true)
  // Nothing reading the model: the one row is cut as well.
  const alone = buildGraph({ nodes: { [`model.shop.${long}`]: model(long, []) }, sources: {}, exposures: {} })
  for (const width of [10, 24, 80]) expect(cells(text(downstreamArt(alone, `model.shop.${long}`, false, width))[0]!)).toBeLessThanOrEqual(width)
  // A pane that holds the whole name leaves it alone.
  expect(text(downstreamArt(graph, `model.shop.${long}`, false, 200))[0]!.startsWith(`■ ${long} ─▶ kid_one`)).toBe(true)
})

test('a cut name never splits an emoji, whichever side it is on', () => {
  const name = 'orders_😀😀😀😀😀😀😀😀😀😀😀😀'
  const nodes = { 'model.shop.base': model('base', []), [`model.shop.${name}`]: model(name, ['base']), 'model.shop.top': model('top', [`model.shop.${name}`]) }
  const graph = buildGraph({ nodes, sources: {}, exposures: {} })
  for (const rows of [downstreamArt(graph, 'model.shop.base', false, 24), upstreamArt(graph, 'model.shop.top', false, 24)]) {
    const cutName = rows.flat().find(one => one.node === `model.shop.${name}`)!.text
    expect(cutName.endsWith('…')).toBe(true)
    expect(cutName).not.toMatch(/[\ud800-\udbff]…$|^[^\ud800-\udbff]*[\udc00-\udfff]/)
    expect([...cutName.slice(0, -1)].every(ch => ch === '😀' || /[\w]/.test(ch))).toBe(true)
  }
})

test('impact counts over models and snapshots, with impact_analysis\' severity thresholds', () => {
  const graph = buildGraph(MANIFEST)
  expect(impactOf(graph, 'model.shop.fct_orders')).toEqual({
    direct: 5,
    transitive: 1,
    tests: 1,
    exposures: ['Exec Revenue', 'Cohort LTV'],
    severity: 'MEDIUM',
  })
  expect([0, 3, 4, 10, 11].map(severityOf)).toEqual(['SAFE', 'LOW', 'MEDIUM', 'MEDIUM', 'HIGH'])
})

test('a count of what reads a column never says "at least 0", and says one in the singular', () => {
  expect(countText(0, 0, false)).toBe('no model')
  // Nothing certain, but some may read it: no lower bound of zero.
  expect(countText(0, 2, false)).toBe('no model for certain (2 may)')
  expect(countText(0, 0, true)).toBe('no model for certain')
  expect(countText(1, 0, false)).toBe('1 model')
  expect(countText(2, 1, false)).toBe('2 models (1 more may)')
  expect(countText(2, 0, true)).toBe('at least 2 models')
  expect(countText(1, 0, false, 'dashboard')).toBe('1 dashboard')
  expect(countText(0, 1, false, 'dashboard')).toBe('no dashboard for certain (1 may)')
})

test('a snapshot is followable like a model', () => {
  const graph = buildGraph({
    ...MANIFEST,
    nodes: { ...MANIFEST.nodes, 'snapshot.shop.snap': { ...model('snap', ['fct_orders']), resource_type: 'snapshot' } },
  })
  expect(findModel(graph, 'snapshot.shop.snap')).toBe('snapshot.shop.snap')
  expect(impactOf(graph, 'model.shop.fct_orders').direct).toBe(6)
})

test('dbt parent_map and child_map are used when present, and a model is found by path or name', () => {
  const graph = buildGraph({ ...MANIFEST, parent_map: { 'model.shop.fct_orders': [] }, child_map: { 'model.shop.fct_orders': ['model.shop.rpt_a'] } })
  expect(graph.children['model.shop.fct_orders']).toEqual(['model.shop.rpt_a'])
  expect(findModel(graph, 'models/fct_orders.sql')).toBe('model.shop.fct_orders')
  expect(findModel(graph, 'FCT_ORDERS')).toBe('model.shop.fct_orders')
  expect(findModel(graph, 'models/nope.sql')).toBeNull()
  expect(graph.nodes['model.shop.fct_orders']!.relation).toBe('shop.main.fct_orders')
})

test('the subgraph keeps the whole upstream, everything downstream and the tests', () => {
  const sub = subgraph(buildGraph(MANIFEST), 'model.shop.int_orders')
  expect(Object.keys(sub.nodes)).toContain('model.shop.rpt_finance_weekly')
  expect(Object.keys(sub.nodes)).toContain('exposure.shop.exec_revenue')
  expect(Object.keys(sub.nodes)).not.toContain('model.shop.stg_customers')
  expect(impactOf(sub, 'model.shop.int_orders').tests).toBe(1)
})

test('dbt_lineage text parses into the same columns as its structured metadata', () => {
  const edges = [
    { source: '"int_orders"."revenue"', target: 'revenue', lineage_type: 'direct', lens_type: 'Original', lens_code: [] },
    { source: '"int_orders"."gross_amount"', target: 'gross_revenue', lineage_type: 'direct', lens_type: 'Transformation', lens_code: [{ expression: 'gross_amount * 1.0', step_type: 'transform' }] },
    { source: '"int_orders"."status"', target: 'revenue', lineage_type: 'indirect', lens_type: 'Non select', lens_code: [] },
  ]
  const textOutput = [
    'Model: fct_orders',
    'ID: model.shop.fct_orders',
    '',
    'Column Mappings:',
    '  revenue ← ["\\"int_orders\\".\\"revenue\\""]',
    '  gross_revenue ← ["\\"int_orders\\".\\"gross_amount\\""]',
    '',
    'Lineage Edges:',
    ...edges.map(edge => `  ${JSON.stringify(edge)}`),
  ].join('\n')
  const parsed = parseDbtLineage(textOutput)
  expect(parsed.model).toBe('fct_orders')
  expect(parsed.confidence).toBe('high')
  expect(parsed.columns).toEqual([
    { name: 'revenue', sources: ['int_orders.revenue'] },
    { name: 'gross_revenue', sources: ['int_orders.gross_amount'] },
  ])
  expect(parsed.edges.map(edge => [edge.target, edge.lens, edge.lineageType, edge.expression])).toEqual([
    ['revenue', 'Original', 'direct', null],
    ['gross_revenue', 'Transformation', 'direct', 'gross_amount * 1.0'],
    ['revenue', 'Non select', 'indirect', null],
  ])
  const structured = columnsFromMetadata({
    model_name: 'fct_orders',
    confidence: 'high',
    confidence_factors: [],
    upstream: ['model.shop.int_orders'],
    columns: { revenue: ['"int_orders"."revenue"'], gross_revenue: ['"int_orders"."gross_amount"'] },
    edges,
  })!
  expect(structured.columns).toEqual(parsed.columns)
  expect(structured.upstream).toEqual(['model.shop.int_orders'])
  expect(parseDbtLineage('Model: x\n\nConfidence: low\n  Note: No compiled SQL found — run `dbt compile` first\n\nNo lineage data returned.')).toEqual({
    model: 'x',
    confidence: 'low',
    note: 'No compiled SQL found — run `dbt compile` first',
    upstream: [],
    columns: [],
    edges: [],
  })
  expect(columnsFromMetadata({ model_name: 'x', confidence: 'high' })).toBeNull()
})

test('column reach, warehouse records and edited columns read as the pane needs them', () => {
  expect(
    reachFromMetadata(
      { column_reach: { models: [{ name: 'fct_revenue_daily', columns: ['revenue'] }], exposures: [{ name: 'exec_revenue', label: 'Exec Revenue' }], truncated: false } },
      'fct_orders',
      'revenue',
    ),
  ).toEqual({
    model: 'fct_orders',
    column: 'revenue',
    models: [{ name: 'fct_revenue_daily', columns: ['revenue'] }],
    exposures: ['Exec Revenue'],
    uncertainExposures: [],
    uncertain: [],
    untraced: [],
    truncated: false,
  })
  expect(reachFromMetadata({ severity: 'LOW' }, 'fct_orders', 'revenue')).toBeNull()

  expect(
    warehouseEdges({ data: { records: [{ source_table: 'shop.main.fct_orders', target_table: 'shop.main.fct_revenue_daily', hop: 1 }, { nothing: true }] } }),
  ).toEqual([{ source: 'shop.main.fct_orders', target: 'shop.main.fct_revenue_daily', hop: 1 }])

  // A record with one malformed side keeps only the string side.
  expect(warehouseEdges({ records: [{ source_table: 'a', target_table: 123 }] })).toEqual([{ source: 'a', target: null, hop: 1 }])
  // Dropping one of two identical lines is a change.
  expect(touchedColumns(['revenue,', 'revenue,', 'order_id'], ['revenue,', 'order_id'], ['order_id', 'revenue'])).toEqual(['revenue'])

  // The rewritten expression's column, not one that only sits on the same line unchanged, comes first.
  expect(
    touchedColumns(
      ['  i.revenue, i.gross_amount as gross_revenue\nfrom x'],
      ["  case when i.status = 'x' then 0 else i.revenue end as revenue, i.gross_amount as gross_revenue\nfrom x"],
      ['order_id', 'gross_revenue', 'revenue'],
    ),
  ).toEqual(['revenue', 'gross_revenue'])
  expect(touchedColumns(['sum(amount) as revenue'], ['sum(amount) - sum(refunds) as revenue'], ['order_id', 'revenue'])).toEqual(['revenue'])
  // An edit that splits a line: the column it defines comes before one it only reads, even when
  // the manifest lists that one first.
  expect(
    touchedColumns(
      ['select i.order_id, i.order_date, i.status,\n       i.revenue, i.gross_amount as gross_revenue'],
      ["select i.order_id, i.order_date, i.status,\n       case when i.status = 'cancelled' then 0 else i.revenue end as revenue,\n       i.gross_amount as gross_revenue"],
      ['order_id', 'status', 'revenue', 'gross_revenue'],
    )[0],
  ).toBe('revenue')
  // Casts, table aliases and unchanged neighbouring aliases are not what the edit changes.
  expect(touchedColumns(['select order_id as order_id, revenue from orders'], ['select order_id as order_id, coalesce(revenue, 0) revenue from orders'], ['order_id', 'revenue'])[0]).toBe('revenue')
  expect(touchedColumns(['select created_at, date from events'], ['select cast(created_at as date) created_at, date from events'], ['created_at', 'date'])[0]).toBe('created_at')
  expect(
    touchedColumns(['select order_id, revenue.revenue from orders as revenue'], ['select coalesce(order_id, 0) order_id, revenue.revenue from orders as revenue'], ['order_id', 'revenue'])[0],
  ).toBe('order_id')
  // A change inside a CTE marks only the CTE's column; a changed literal is a change.
  expect(
    touchedColumns(
      ['with base as (select status, revenue from orders)\nselect status, revenue from base'],
      ['with base as (select status, coalesce(revenue, 0) as revenue from orders)\nselect status, revenue from base'],
      ['status', 'revenue'],
    )[0],
  ).toBe('revenue')
  expect(
    touchedColumns(
      ["select status, case when status = 'paid' then revenue else 0 end as revenue from orders"],
      ["select status, case when status = 'cancelled' then revenue else 0 end as revenue from orders"],
      ['status', 'revenue'],
    )[0],
  ).toBe('revenue')
  expect(
    touchedColumns(
      ["select status, case when status = '{{ var(\"paid\") }}' then revenue end as revenue from orders"],
      ["select status, case when status = '{{ var(\"cancelled\") }}' then revenue end as revenue from orders"],
      ['status', 'revenue'],
    )[0],
  ).toBe('revenue')
  // Literal spacing, a subquery inside the edited item, and Jinja control tags around it.
  const first = (before: string, after: string) => touchedColumns([before], [after], ['status', 'revenue'])[0]
  expect(first("select status, case when status = 'not paid' then revenue else 0 end as revenue from orders", "select status, case when status = 'not  paid' then revenue else 0 end as revenue from orders")).toBe('revenue')
  expect(first("case when exists (select 1 from refunds r where r.status = 'pending') then 0 else i.revenue end as revenue", "case when exists (select 1 from refunds r where r.status = 'cancelled') then 0 else i.revenue end as revenue")).toBe('revenue')
  expect(
    first(
      "select status, {% if var('x') %} case when status = 'paid' then revenue else 0 end as revenue {% endif %} from orders",
      "select status, {% if var('x') %} case when status = 'cancelled' then revenue else 0 end as revenue {% endif %} from orders",
    ),
  ).toBe('revenue')
  // A column only in unchanged context lines is not touched.
  expect(touchedColumns(['select order_id,\n  1 as a'], ['select order_id,\n  2 as a'], ['order_id'])).toEqual([])
})

test('the desktop SVG names every drawn node and escapes markup', () => {
  const svg = toSvg(buildGraph(MANIFEST), 'model.shop.fct_orders')
  for (const name of ['int_orders', 'stg_orders', 'fct_orders', 'fct_revenue_daily', '◆ Exec Revenue']) expect(svg).toContain(name)
  expect(svg.startsWith('<svg')).toBe(true)
  const tricky = buildGraph({ nodes: { 'model.s.a<b': model('a<b', []) }, sources: {}, exposures: {} })
  expect(toSvg(tricky, 'model.s.a<b')).toContain('a&lt;b')
})

test('a Jinja opener inside a string or a comment of a select list is text', () => {
  expect([...selectItems("select '{{' as marker, a from t").keys()]).toEqual(['marker', 'a'])
  expect([...selectItems('select a, -- {{ note\n b from t').keys()]).toEqual(['a', 'b'])
})

test('a Jinja expression inside a string of a select list is one block with its own quotes', () => {
  expect([...selectItems("select '{{ '(' }}' as v, b from t").keys()]).toEqual(['v', 'b'])
  expect([...selectItems("select '{{ ', ' }}' as v, b from t").keys()]).toEqual(['v', 'b'])
})

test('select items map each output name to its expression', () => {
  expect([...selectItems("select i.order_id, cast(x as date) d, sum(a) as total, coalesce(b, 0) b from t as o where k = ','").entries()]).toEqual([
    ['order_id', 'i.order_id'],
    ['d', 'cast(x as date) d'],
    ['total', 'sum(a) as total'],
    ['b', 'coalesce(b, 0) b'],
  ])
})

test('an explicit null relation_name (an ephemeral model) has no warehouse relation', () => {
  const graph = buildGraph({ nodes: { 'model.s.eph': { ...model('eph', []), relation_name: null, database: 'db', schema: 'main' } }, sources: {}, exposures: {} })
  expect(graph.nodes['model.s.eph']!.relation).toBeNull()
})

const ML = {
  version: 1,
  focus: { uniqueId: 'model.shop.customers', name: 'customers' },
  nodes: [
    { uniqueId: 'model.shop.stg_payments', name: 'stg_payments', type: 'model', direction: 'upstream', depth: 1, parents: [], columns: [] },
    { uniqueId: 'model.shop.customers', name: 'customers', type: 'model', direction: 'focus', depth: 0, parents: ['model.shop.stg_payments'], columns: [{ name: 'customer_id' }, { name: 'ltv' }] },
    { uniqueId: 'model.shop.segments', name: 'segments', type: 'model', direction: 'downstream', depth: 1, parents: ['model.shop.customers'], columns: [] },
  ],
  columnLineage: [
    { source: ['model.shop.stg_payments', 'amount'], target: ['model.shop.customers', 'ltv'], type: 'direct', viewsType: 'Transformation', viewsCode: ['stg_payments.amount', 'sum(amount)'] },
    { source: ['model.shop.stg_payments', 'status'], target: ['model.shop.customers', 'ltv'], type: 'indirect', viewsType: 'Non select', viewsCode: [] },
    { source: ['model.shop.customers', 'ltv'], target: ['model.shop.segments', 'ltv'], type: 'direct', viewsType: 'Original', viewsCode: [] },
  ],
  confidence: 'high',
  errors: [],
}

test("the dbt integration's model lineage reads as the focus model's columns, directly or inside metadata", () => {
  const expected = {
    model: 'customers',
    id: 'model.shop.customers',
    confidence: 'high',
    note: null,
    upstream: ['model.shop.stg_payments'],
    columns: [
      { name: 'ltv', sources: ['stg_payments.amount'] },
      { name: 'customer_id', sources: [] },
    ],
    edges: [
      { source: 'stg_payments.amount', target: 'ltv', lineageType: 'direct', lens: 'Transformation', expression: 'sum(amount)' },
      { source: 'stg_payments.status', target: 'ltv', lineageType: 'indirect', lens: 'Non select', expression: null },
    ],
  }
  expect(columnsFromModelLineage(ML)).toEqual(expected)
  expect(columnsFromMetadata({ model_name: 'customers', confidence: 'high', structuredContent: ML })).toEqual(expected)
  expect(columnsFromMetadata({ ...ML, report: 'Model: customers' })).toEqual(expected)
  expect(columnsFromModelLineage({ focus: {} })).toBeNull()
})

test('graphFromSql reads ref() and source() the way dbt renders them', () => {
  const graph = graphFromSql('shop', [
    { path: 'models/stg/stg_orders.sql', text: "select * from {{ source ('raw', 'orders') }}", kind: 'model' },
    // A ref in an SQL comment is rendered by dbt (depends_on); one in a Jinja comment or outside Jinja is not.
    { path: 'models/fct.sql', text: "-- depends_on: {{ ref('dep') }}\n{{ config(materialized='table') }} select * from {{ ref ('stg_orders') }} join {{ ref(\"util\", 'calendar') }} {# {{ ref('gone') }} #} where note = 'ref(\"fake\")'", kind: 'model' },
    { path: 'models/dep.sql', text: 'select 1', kind: 'model' },
    { path: 'models/orders_v1.sql', text: 'select 1', kind: 'model' },
    { path: 'models/orders_v2.sql', text: 'select 2', kind: 'model' },
    { path: 'models/v.sql', text: "select * from {{ ref('orders', v=1) }} join {{ ref('orders') }}", kind: 'model' },
    { path: 'models/py_model.py', text: "def model(dbt, session):\n    return dbt.ref('fct')", kind: 'model' },
    { path: 'snapshots/s.sql', text: "{% snapshot orders_snap %} select * from {{ ref('stg_orders') }} {% endsnapshot %}\n{% snapshot fct_snap %} select * from {{ ref('fct') }} {% endsnapshot %}", kind: 'snapshot' },
    { path: 'seeds/countries.csv', text: '', kind: 'seed' },
  ])
  expect(graph.parents['model.shop.fct']).toEqual(['model.shop.dep', 'model.shop.stg_orders', 'model.util.calendar'])
  expect(graph.parents['model.shop.stg_orders']).toEqual(['source.shop.raw.orders'])
  // v=1 to its file; no version to the highest.
  expect(graph.parents['model.shop.v']).toEqual(['model.shop.orders_v1', 'model.shop.orders_v2'])
  expect(graph.parents['model.shop.py_model']).toEqual(['model.shop.fct'])
  expect(graph.parents['snapshot.shop.orders_snap']).toEqual(['model.shop.stg_orders'])
  expect(graph.parents['snapshot.shop.fct_snap']).toEqual(['model.shop.fct'])
  expect(graph.nodes['model.shop.fct']!.materialized).toBe('table')
  expect(graph.nodes['model.util.calendar']!.path).toBeNull()
  expect(graph.nodes['seed.shop.countries']).toBeDefined()
  expect(Object.keys(graph.nodes).some(id => /\.(gone|fake)$/.test(id))).toBe(false)
  expect(findModel(graph, 'models/fct.sql')).toBe('model.shop.fct')
})

test('projectLayout reads the name and folder lists of dbt_project.yml, with dbt defaults', () => {
  expect(projectLayout("name: 'dbt_integration'\nmodel-paths: [\"models\", 'more']\n")).toEqual({ name: 'dbt_integration', models: ['models', 'more'], snapshots: ['snapshots'], seeds: ['seeds'] })
  expect(projectLayout('')).toEqual({ name: 'project', models: ['models'], snapshots: ['snapshots'], seeds: ['seeds'] })
  expect(projectLayout("name: x\nmodel-paths:\n  - transform\n  - 'more'\nseed-paths: []\n")).toEqual({ name: 'x', models: ['transform', 'more'], snapshots: ['snapshots'], seeds: [] })
})

test('the subgraph keeps 500 ancestors, nearest first, and marks the cut', () => {
  const nodes: Record<string, any> = {}
  for (let i = 0; i <= 502; i++) nodes[`model.shop.m${i}`] = { resource_type: 'model', name: `m${i}`, depends_on: { nodes: i < 502 ? [`model.shop.m${i + 1}`] : [] } }
  const sub = subgraph(buildGraph({ nodes } as any), 'model.shop.m0')
  expect(sub.upTruncated).toBe(true)
  expect(Object.keys(sub.nodes)).toHaveLength(501)
  expect(sub.nodes['model.shop.m500']).toBeDefined()
  expect(sub.nodes['model.shop.m501']).toBeUndefined()
  const whole = subgraph(buildGraph({ nodes } as any), 'model.shop.m3')
  expect(whole.upTruncated).toBeUndefined()
  expect(whole.nodes['model.shop.m502']).toBeDefined()
})

test('graphFromSql counts only real calls: not quoted text, Python comments, raw blocks or commented-out snapshots', () => {
  const graph = graphFromSql('shop', [
    { path: 'models/a.sql', text: 'select 1', kind: 'model' },
    { path: 'models/j.sql', text: "{{ \"ref('not_executed')\" }} {% raw %}{{ ref('raw_one') }}{% endraw %} select * from {{ ref('a') }}", kind: 'model' },
    { path: 'models/p.py', text: "def model(dbt, s):\n    \"\"\"Was:\n    dbt.ref('docstring_only')\n    \"\"\"\n    # old = dbt.ref('removed')\n    note = \"ref('text_only')\"\n    return dbt.ref('a')", kind: 'model' },
    { path: 'snapshots/s.sql', text: "{# {% snapshot retired %} select * from {{ ref('a') }} {% endsnapshot %} #}\n{% snapshot live %} select * from {{ ref('a') }} {% endsnapshot %}", kind: 'snapshot' },
  ])
  expect(graph.parents['model.shop.j']).toEqual(['model.shop.a'])
  expect(graph.parents['model.shop.p']).toEqual(['model.shop.a'])
  expect(graph.nodes['snapshot.shop.live']).toBeDefined()
  expect(graph.nodes['snapshot.shop.retired']).toBeUndefined()
  expect(Object.keys(graph.nodes).some(id => /(not_executed|raw_one|removed|text_only|docstring_only)$/.test(id))).toBe(false)
})

test('projectLayout reads block lists with comments, blank lines and CRLF', () => {
  const yml = "name: 'x'\r\nmodel-paths: # where models live\r\n  - transform # main\r\n\r\n  # legacy below\r\n  - 'legacy'\r\nsnapshot-paths: ['snaps'] # inline\r\n"
  expect(projectLayout(yml)).toEqual({ name: 'x', models: ['transform', 'legacy'], snapshots: ['snaps'], seeds: ['seeds'] })
  expect(projectLayout("model-paths: [transform] # team's models\n").models).toEqual(['transform'])
  expect(projectLayout("model-paths:\n- a\n- b\nseed-paths: ['s']\n")).toMatchObject({ models: ['a', 'b'], seeds: ['s'] })
})

test('graphFromSql reads materialized from the config dbt renders, not a commented-out one', () => {
  const graph = graphFromSql('shop', [{ path: 'models/a.sql', text: "{# {{ config(materialized='view') }} #}\n{{ config(materialized='table') }} select 1", kind: 'model' }])
  expect(graph.nodes['model.shop.a']!.materialized).toBe('table')
})

test('the followed model\'s subgraph keeps each test\'s column', () => {
  const m = 'model.shop.orders'
  const graph = buildGraph({
    nodes: {
      [m]: { resource_type: 'model', name: 'orders' },
      'test.shop.nn': { resource_type: 'test', name: 'nn', column_name: 'amount', depends_on: { nodes: [m] } },
    },
  })
  expect(testsOnColumn(subgraph(graph, m), m, 'amount')).toBe(1)
})

test('a test dbt does not attach to a model counts for a column only when that model is its one parent', () => {
  const a = 'model.shop.a'
  const b = 'model.shop.b'
  const graph = buildGraph({
    nodes: {
      [a]: { resource_type: 'model', name: 'a' },
      [b]: { resource_type: 'model', name: 'b', depends_on: { nodes: [a] } },
      'test.shop.a_amount': { resource_type: 'test', name: 'a_amount', column_name: 'amount', depends_on: { nodes: [a] } },
      'test.shop.b_amount': { resource_type: 'test', name: 'b_amount', column_name: 'amount', depends_on: { nodes: [b] } },
    },
  })
  expect(testsOnColumn(graph, a, 'amount')).toBe(1)
  expect(testsOnColumn(graph, b, 'amount')).toBe(1)
})

test('a graph that does not say which column its tests check gives no column count, and the pane keeps the model\'s', () => {
  const m = 'model.shop.orders'
  // The shape altimate-code's dbt_lineage graph has: test nodes with no test column.
  const graph = {
    nodes: { [m]: { id: m, name: 'orders', type: 'model', path: null, materialized: null, relation: null, columns: [] }, 'test.shop.nn': { id: 'test.shop.nn', name: 'nn', type: 'test', path: null, materialized: null, relation: null, columns: [] } },
    parents: { 'test.shop.nn': [m] },
    children: { [m]: ['test.shop.nn'] },
  } as any
  expect(testsOnColumn(graph, m, 'amount')).toBeNull()
  expect(testCountText(graph, m, 'amount', 1)).toBe('1 test')
  expect(testCountText(buildGraph({ nodes: { [m]: { resource_type: 'model', name: 'orders' }, 'test.shop.nn': { resource_type: 'test', name: 'nn', column_name: 'amount', depends_on: { nodes: [m] } } } }), m, 'amount', 1)).toBe('1 test on amount')
})

test('a column typed in another case counts the tests on that column', () => {
  const m = 'model.shop.orders'
  const graph = buildGraph({ nodes: { [m]: { resource_type: 'model', name: 'orders' }, 'test.shop.nn': { resource_type: 'test', name: 'nn', column_name: 'revenue', attached_node: m, depends_on: { nodes: [m] } } } })
  expect(testsOnColumn(graph, m, 'REVENUE')).toBe(1)
  const quoted = buildGraph({ nodes: { [m]: { resource_type: 'model', name: 'orders' }, 'test.shop.nn': { resource_type: 'test', name: 'nn', column_name: '"Revenue"', attached_node: m, depends_on: { nodes: [m] } } } })
  expect(testsOnColumn(quoted, m, 'revenue')).toBe(1)
})

test('a model with raw_code and no compiled_code (a `dbt parse` manifest) is marked uncompiled; a compiled one, a source and a test are not', () => {
  const graph = buildGraph({
    nodes: {
      'model.shop.parsed': { resource_type: 'model', name: 'parsed', raw_code: 'select 1' },
      'model.shop.compiled': { resource_type: 'model', name: 'compiled', raw_code: 'select 1', compiled_code: 'select 1' },
      'model.shop.old': { resource_type: 'model', name: 'old', raw_code: 'select 1', compiled_sql: 'select 1' },
      'test.shop.nn': { resource_type: 'test', name: 'nn', raw_code: 'select 1' },
    },
    sources: { 'source.shop.raw.orders': { resource_type: 'source', name: 'orders' } },
  })
  expect(graph.nodes['model.shop.parsed']!.uncompiled).toBe(true)
  for (const id of ['model.shop.compiled', 'model.shop.old', 'test.shop.nn', 'source.shop.raw.orders']) expect(graph.nodes[id]!.uncompiled).toBeUndefined()
})

test('the Svg leaves out a level with nothing on it: a model with no downstream is narrower than the full five levels', () => {
  const a = 'model.shop.a'
  const b = 'model.shop.b'
  const graph = buildGraph({
    nodes: {
      [a]: { resource_type: 'model', name: 'a' },
      [b]: { resource_type: 'model', name: 'b', depends_on: { nodes: [a] } },
    },
  })
  const width = (id: string) => Number(/width="(\d+)"/.exec(toSvg(graph, id))![1])
  // b has one parent and nothing downstream: the two empty levels beside it are not drawn.
  const leaf = svgColumns(graph, b)
  expect(leaf.every(column => column.length > 0)).toBe(true)
  expect(leaf.length).toBeLessThan(5)
  expect(width(b)).toBe(170 * leaf.length + 20)
  expect(width(a)).toBe(170 * svgColumns(graph, a).length + 20)
})

test('the downstream walk visits siblings in the order the graph draws them, not by name or reach', () => {
  const graph = {
    nodes: Object.fromEntries(['m', 'zebra', 'alpha', 'leaf'].map(id => [id, { id, name: id, type: 'model' }])),
    parents: { zebra: ['m'], alpha: ['m'], leaf: ['alpha'] },
    children: { m: ['zebra', 'alpha'], alpha: ['leaf'] },
  } as any
  expect(walkTargets(graph, 'm', 'down').map(node => node.name)).toEqual(['zebra', 'alpha'])
})

test('a collation or time zone operand is no implicit alias of a select item', () => {
  expect([...selectItems('select name collate nocase, ts at time zone tz, nick n from t').keys()]).toEqual(['n'])
})

test('an operand keyword is an alias only where no operator precedes it', () => {
  const names = (sql: string) => [...selectItems(sql).keys()]
  expect(names('select zone tz from t')).toEqual(['tz'])
  expect(names('select collate c from t')).toEqual(['c'])
  expect(names('select escape e from t')).toEqual(['e'])
  expect(names('select t . zone tz from t')).toEqual(['tz'])
  expect(names('select x at time zone tz, x collate nocase, a like b escape e from t')).toEqual([])
})

test('nested array literals stay one select item each', () => {
  const names = (sql: string) => [...selectItems(sql).keys()]
  expect(names('select [NULL, [2,3]] as a, 7 as b')).toEqual(['a', 'b'])
  expect(names('select [ [1,2], [3,4] ] as matrix, 5 as keep')).toEqual(['matrix', 'keep'])
  expect(names('select [/*c*/[1,2],[3,4]] as matrix, 5 as keep')).toEqual(['matrix', 'keep'])
})

test('a qualified column named like an operand keyword keeps its alias', () => {
  for (const word of ['zone', 'collate', 'to', 'escape']) {
    expect([...selectItems(`select t.${word} x from t`).keys()]).toEqual(['x'])
  }
})

test('on a bracket-quoting adapter every [ opens a name whose contents stay hidden', () => {
  for (const kw of ['select', 'SELECT', 'Select']) {
    expect([...selectItems(`${kw} [from phantom] x, [a, b(] y FROM t`, true).keys()]).toEqual(['x', 'y'])
  }
  expect([...selectItems('select a from t where [name] like [pattern(] and [x] between [from phantom] and [upper]', true).keys()]).toEqual(['a'])
  expect([...selectItems('select [a[b] as c, d as e from t', true).keys()]).toEqual(['c', 'e'])
})

test('on any other adapter a [ is an array or a subscript, so its commas and subqueries stay inside one item', () => {
  expect([...selectItems('select ARRAY[ [1], [(select max(i) from indices)] ] as v from t').keys()]).toEqual(['v'])
  expect([...selectItems('select arr[1] as p, x.y [2] as q, arr [(select max(i) from idx)] as r from t').keys()]).toEqual(['p', 'q', 'r'])
})

test('a manifest from a bracket-quoting adapter marks its graph, and a touched column is found through [ ] names there only', () => {
  expect(buildGraph({ metadata: { adapter_type: 'sqlserver' }, nodes: {} }).brackets).toBe(true)
  expect(buildGraph({ metadata: { adapter_type: 'duckdb' }, nodes: {} }).brackets).toBeUndefined()
  expect(buildGraph({ nodes: {} }).brackets).toBeUndefined()
  const before = ['select [a[b] as c,\n d as e from t']
  const after = ['select [a[b] as c,\n d + 1 as e from t']
  expect(touchedColumns(before, after, ['c', 'e'], true)).toEqual(['e'])
})

test('a config hook holding its own {{ }} gives no select items', () => {
  const sql = '{{ config(post_hook="insert into {{ this }} select audit_col, other_col from x") }}\nselect order_id, amount from t'
  expect([...selectItems(sql).keys()]).toEqual(['order_id', 'amount'])
})

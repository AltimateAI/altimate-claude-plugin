import { expect, test } from 'claude-code/testing'

import { orderNodes } from './features/sql-graph'
import { cteSpan, columnSources, flowRows, flowSummary, foldGraph, laneRows, shortPath, tableLines } from './sql-graph-view'

const node = (id: string, type: string, extra: Record<string, unknown> = {}) => ({ id, name: id, type, sql: '', columns: [], ...extra })
// The model of the live screenshot: two refs, four CTEs, a group by and a left join, and the final select.
const GRAPH: any = {
  nodes: [
    node('stg_orders', 'model', { columns: [1, 2, 3, 4].map(n => ({ name: `c${n}` })) }),
    node('stg_payments', 'model', { columns: [1, 2, 3, 4].map(n => ({ name: `p${n}` })) }),
    node('orders', 'cte', { columns: [1, 2, 3, 4].map(n => ({ name: `o${n}` })) }),
    node('payments', 'cte', { columns: [1, 2, 3, 4].map(n => ({ name: `p${n}` })) }),
    node('group by in order_payments', 'group', { name: 'GROUP BY', sql: 'GROUP BY\n  payments.order_id' }),
    node('order_payments', 'cte', { columns: [1, 2, 3, 4, 5, 6].map(n => ({ name: `q${n}` })) }),
    node('left join in final', 'left join', { name: 'LEFT JOIN', sql: 'LEFT JOIN orders ON orders.order_id = order_payments.order_id' }),
    node('final', 'cte', { columns: [1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => ({ name: `f${n}` })) }),
    node('orders (final select)', 'model', { name: 'orders', columns: [1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => ({ name: `f${n}` })) }),
  ],
  edges: [
    ['stg_orders', 'orders'],
    ['stg_payments', 'payments'],
    ['payments', 'group by in order_payments'],
    ['group by in order_payments', 'order_payments'],
    ['order_payments', 'left join in final'],
    ['orders', 'left join in final'],
    ['left join in final', 'final'],
    ['final', 'orders (final select)'],
  ],
}

test('a join and a group by fold into the CTE they belong to, as notes, and the flow keeps what feeds what', () => {
  const flow = foldGraph(GRAPH, orderNodes)
  expect(flow.nodes.map(n => n.id)).toEqual(['stg_orders', 'stg_payments', 'orders', 'payments', 'order_payments', 'final', 'orders (final select)'])
  expect(flow.notes.get('order_payments')).toEqual(['group by order_id'])
  expect(flow.notes.get('final')).toEqual(['left join orders'])
  expect(flow.edges).toContainEqual(['payments', 'order_payments'])
  expect(flow.edges).toContainEqual(['orders', 'final'])
  expect(flow.edges).toContainEqual(['order_payments', 'final'])
  expect(flowSummary(flow)).toBe('2 refs · 4 CTEs · final select')
})

test('the flow is drawn in box-drawing lanes: a node on its lane, an input joining with ─┘', () => {
  const flow = foldGraph(GRAPH, orderNodes)
  const lanes = laneRows(flow.nodes, flow.edges)
  expect([...lanes.values()]).toEqual(['●   ', '│ ● ', '● │ ', '│ ● ', '│ ● ', '●─┘ ', '●   '].map(row => row.padEnd(4)))
  expect(new Set([...lanes.values()].map(row => row.length)).size).toBe(1)
})

test('a node read by two CTEs splits its lane with ─┐', () => {
  const nodes = [node('a', 'model'), node('b', 'cte'), node('c', 'cte'), node('d', 'model')]
  const edges: [string, string][] = [['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd']]
  expect([...laneRows(nodes as any, edges).values()]).toEqual(['●─┐ ', '● │ ', '│ ● ', '●─┘ '])
})

test('the table is aligned: a ▸ on the chosen row, name, kind, columns and reads in their own columns, no brackets', () => {
  const flow = foldGraph(GRAPH, orderNodes)
  const { header, lines } = tableLines(flowRows(GRAPH, flow, text => text), 'order_payments', 90)
  const rows = lines.map(line => line.text)
  expect(header).toMatch(/^\s+name\s+kind\s+cols\s+reads$/)
  expect(rows.every(row => !/[[\]]/.test(row))).toBe(true)
  expect(rows[4]).toMatch(/^▸ │ ●\s+order_payments\s+CTE\s+6\s+payments · group by order_id$/)
  expect(rows[5]).toMatch(/^ {2}●─┘\s+final\s+CTE\s+9\s+order_payments, orders · left join orders$/)
  expect(rows[6]).toMatch(/orders\s+final select\s+9\s+final$/)
  // Every column starts at the same offset in every row.
  const at = (row: string, word: string) => row.indexOf(word)
  expect(new Set(rows.map(row => row.indexOf('  ', 4) >= 0)).size).toBe(1)
  expect(at(rows[4]!, 'CTE')).toBe(at(rows[5]!, 'CTE'))
})

test('a CTE is found in the file by name with its real line numbers, comments and strings ignored, outdented', () => {
  const source = ['-- with order_payments as (', 'with', '    orders as (', "        select ')' as x from {{ ref('stg_orders') }}", '    ),', '    order_payments as (', '        select 1', '    )', 'select * from orders'].join('\n')
  expect(cteSpan(source, 'orders')).toEqual({ start: 3, end: 5, text: "orders as (\n    select ')' as x from {{ ref('stg_orders') }}\n)" })
  expect(cteSpan(source, 'order_payments')).toEqual({ start: 6, end: 8, text: 'order_payments as (\n    select 1\n)' })
  expect(cteSpan(source, 'missing')).toBeNull()
})

test('each column says where it comes from: its expression, else its one input, else its type', () => {
  const n = node('x', 'cte', { columns: [{ name: 'amount', expression: 'SUM(payments.amount)' }, { name: 'id' }, { name: 'ts', datatype: 'date' }] })
  expect(columnSources(n as any, ['payments'], 8, 60)).toEqual(['amount  ← SUM(payments.amount)', 'id      ← payments', 'ts      ← payments'])
  expect(columnSources(n as any, ['a', 'b'], 8, 60)[2]).toBe('ts      ← date')
  const many = node('y', 'cte', { columns: Array.from({ length: 10 }, (_, i) => ({ name: `c${i}` })) })
  expect(columnSources(many as any, [], 8, 60).slice(-1)).toEqual(['… 2 more columns'])
})

test('a file path is shown from models/', () => {
  expect(shortPath('/Users/x/shop/models/marts/orders.sql')).toBe('models/marts/orders.sql')
  expect(shortPath('/tmp/orders.sql')).toBe('orders.sql')
})

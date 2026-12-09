import { expect, test } from 'claude-code/testing'

import { orderNodes } from './features/sql-graph'
import { analyse, buildGraph } from './sql-graph-local'
import { cellWidth, fit, collapseBlankLines, blanked, bracketNames, cteSpan, fitMiddle, paneBudget, windowAround, windowOf, columnSources, flowRows, flowSummary, foldGraph, jinjaEnd, jinjaSpans, laneRows, nameParts, shortPath, tableLines, withoutJinja, wrapSql } from './sql-graph-view'

const node = (id: string, type: string, extra: Record<string, unknown> = {}) => ({ id, name: id, type, sql: '', columns: [], ...extra })
// A model with two refs, four CTEs, a group by and a left join, and the final select.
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
  const { header, lines } = tableLines(flowRows(flow, text => text), 'order_payments', 90)
  const rows = lines.map(line => line.text)
  expect(header).toMatch(/^\s+name\s+kind\s+cols\s+reads$/)
  expect(rows.every(row => !/[[\]]/.test(row))).toBe(true)
  expect(rows[4]).toMatch(/^▸ │ ●\s+order_payments\s+CTE\s+6\s+payments · group by order_id$/)
  expect(rows[5]).toMatch(/^ {2}●─┘\s+final\s+CTE\s+9\s+order_payments, orders · left join orders$/)
  expect(rows[6]).toMatch(/orders\s+final select\s+9\s+final$/)
  // Every column starts at the same offset in every row.
  const kindAt = header.indexOf('kind')
  const readsAt = header.indexOf('reads')
  const colsEnd = header.indexOf('cols') + 4
  for (const row of rows) {
    // The kind starts under its header, the count ends under its header, the reads start under theirs.
    expect(row[kindAt - 1]).toBe(' ')
    expect(row[kindAt]).not.toBe(' ')
    expect(/\d$/.test(row.slice(0, colsEnd).trimEnd()) || row.slice(0, colsEnd).trimEnd().endsWith('cols')).toBe(true)
    expect(row[colsEnd] ?? ' ').toBe(' ')
    if (row.slice(readsAt).trim()) expect(row[readsAt]).not.toBe(' ')
  }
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

test('a split never reuses a lane left of the node, so the ─┐ is always joined to it', () => {
  const nodes = [node('a', 'model'), node('b', 'model'), node('d', 'cte'), node('c', 'cte'), node('e', 'cte'), node('f', 'cte')]
  const edges: [string, string][] = [['a', 'd'], ['b', 'c'], ['c', 'e'], ['c', 'f']]
  for (const row of laneRows(nodes as any, edges).values()) expect(row).not.toMatch(/┐\s*●/)
  expect(laneRows(nodes as any, edges).get('c')).toMatch(/●─┐/)
})

test('cteSpan finds quoted names, ignores parentheses inside quoted names and jinja capture blocks', () => {
  expect(cteSpan('with "orders" as (select 1)', 'orders')).toEqual({ start: 1, end: 1, text: '"orders" as (select 1)' })
  expect(cteSpan('with orders as (\n select `)` from t\n)', 'orders')).toEqual({ start: 1, end: 3, text: 'orders as (\n select `)` from t\n)' })
  expect(cteSpan('with x as (select [a)b] from t) select * from x', 'x', undefined, true)).toEqual({ start: 1, end: 1, text: 'x as (select [a)b] from t)' })
  expect(cteSpan('with x as (select [a]]) b] from t) select * from x', 'x', undefined, true)).toEqual({ start: 1, end: 1, text: 'x as (select [a]]) b] from t)' })
  expect(cteSpan('with [a(b)] as (select 1) select * from [a(b)]', 'a(b)', undefined, true)).toEqual({ start: 1, end: 1, text: '[a(b)] as (select 1)' })
  const source = '{% set example %}\nwith orders as (select 0)\n{% endset %}\nwith orders as (select 1)'
  expect(cteSpan(source, 'orders')).toEqual({ start: 4, end: 4, text: 'orders as (select 1)' })
})

test('a clause that feeds another consumer as well as its CTE keeps that dependency', () => {
  const graph: any = {
    nodes: [node('a', 'model'), node('x', 'cte'), node('y', 'cte'), node('join', 'left join', { name: 'LEFT JOIN b' })],
    edges: [['a', 'join'], ['join', 'x'], ['join', 'y']],
  }
  const flow = foldGraph(graph, orderNodes)
  expect(flow.edges).toContainEqual(['a', 'x'])
  expect(flow.edges).toContainEqual(['x', 'y'])
})

test('a three-way split and a merge beside a split use the joining glyphs ┬ and ┴, and a repeated CTE name has no lines of its own', () => {
  const nodes = [node('a', 'model'), node('b', 'cte'), node('c', 'cte'), node('d', 'cte')]
  expect(laneRows(nodes as any, [['a', 'b'], ['a', 'c'], ['a', 'd']]).get('a')).toBe('●─┬─┐ ')
  const source = 'with outer_cte as (with orders as (select 1) select * from orders), orders as (select 2) select 1'
  expect(cteSpan(source, 'orders')).toBeNull()
})

test('cteSpan: both branches of a jinja if that define the same CTE give no lines without the line', () => {
  const source = "{% if target.name == 'prod' %}\nwith orders as (select 1)\n{% else %}\nwith orders as (select 2)\n{% endif %}\nselect * from orders"
  expect(cteSpan(source, 'orders')).toBeNull()
  expect(cteSpan(source, 'orders', 4)?.text).toBe('orders as (select 2)')
})

test('cteSpan: a name in a string or a quoted name is read as written; with the line, the nested definition of a repeated name', () => {
  expect(cteSpan('with orders as (select "--key" from raw)', 'orders')?.text).toBe('orders as (select "--key" from raw)')
  expect(cteSpan('with "a(b)" as (select 1)', 'a(b)')?.text).toBe('"a(b)" as (select 1)')
  const source = 'with orders as (\n  with orders as (select 2)\n  select * from orders\n),\nz as (select 1)\nselect 1'
  expect(cteSpan(source, 'orders')).toBeNull()
  expect(cteSpan(source, 'orders', 2)).toEqual({ start: 2, end: 2, text: 'orders as (select 2)' })
})

test('two clauses that share a dependency keep the link between their CTEs', () => {
  const graph: any = {
    nodes: [node('a', 'model'), node('x', 'cte'), node('y', 'cte'), node('j', 'left join', { name: 'LEFT JOIN b' }), node('g', 'group', { name: 'GROUP BY k' })],
    edges: [['a', 'j'], ['j', 'x'], ['j', 'g'], ['g', 'y']],
  }
  const flow = foldGraph(graph, orderNodes)
  expect(flow.edges).toContainEqual(['x', 'y'])
})

test('cteSpan: a quoted name is case-sensitive; a narrow pane never gets a row wider than it', () => {
  expect(cteSpan('with "Orders" as (select 1), "orders" as (select 2) select 1', 'orders')?.text).toBe('"orders" as (select 2)')
  expect(cteSpan('with Orders as (select 1) select 1', 'orders')?.text).toBe('Orders as (select 1)')
  const flow = foldGraph({ nodes: [node('src', 'model'), node('a_very_long_cte_name_here', 'cte'), node('out', 'model')], edges: [['src', 'a_very_long_cte_name_here'], ['a_very_long_cte_name_here', 'out']] } as any, orderNodes)
  for (const columns of [40, 55, 90]) for (const row of tableLines(flowRows(flow, text => text), null, columns).lines) expect(row.text.length).toBeLessThanOrEqual(columns)
})

test('cteSpan: names that differ only by a parenthesis are different CTEs', () => {
  expect(cteSpan('with "a_b_" as (select 1), "a(b)" as (select 2) select 1', 'a(b)')?.text).toBe('"a(b)" as (select 2)')
})

test('cteSpan: a capture block with a filter and a dollar-quoted string are masked', () => {
  expect(cteSpan('{% set x | trim %}with orders as (select 0){% endset %}\nwith orders as (select 1)', 'orders')?.text).toBe('orders as (select 1)')
  expect(cteSpan('with orders as (select $$)$$ as marker) select 1', 'orders')?.text).toBe('orders as (select $$)$$ as marker)')
})

test('cteSpan: a set assignment is no capture block, and $$ inside a string or comment is no dollar quote', () => {
  expect(cteSpan("{% set days = 7 %}\nwith orders as (select 1), p as (select 2){% set q | trim %}x{% endset %}", 'orders')?.text).toBe('orders as (select 1)')
  const source = "with orders as (select split_part(k, '$$', 1) as a), paid as (select split_part(k, '$$', 1) as b from orders) select * from paid"
  expect(cteSpan(source, 'orders')?.text).toBe("orders as (select split_part(k, '$$', 1) as a)")
  expect(cteSpan(source, 'paid')?.text).toBe("paid as (select split_part(k, '$$', 1) as b from orders)")
})

test('cteSpan: jinja control tags around a CTE and escaped quotes inside a tag do not hide it', () => {
  const wrapped = "with\n{% if var('use_orders', true) %}\norders as (select * from {{ ref('stg_orders') }}),\n{% endif %}\npaid as (select 1)\nselect 1"
  expect(cteSpan(wrapped, 'orders')?.text).toBe("orders as (select * from {{ ref('stg_orders') }})")
  expect(cteSpan(wrapped, 'paid')?.text).toBe('paid as (select 1)')
  const tagged = "{% set label = 'customer\\'s orders' %}\nwith orders as (select * from {{ ref('stg_orders') }}) select 1"
  expect(cteSpan(tagged, 'orders')?.start).toBe(2)
})

test('an unclosed Jinja opener inside a string or a comment is text, not the rest of the file', async () => {
  for (const sql of ["with a as (select '{{' as marker) select * from a", "with a as (select '{%' as marker) select * from a", 'with a as (select 1 as x) -- {{ literal marker\nselect * from a', 'with a as (select 1 as x) /* {% literal marker */ select * from a']) {
    expect(cteSpan(sql, 'a')?.text).toMatch(/^a as \(select /)
    expect(await buildGraph(sql, 'm', undefined, { find: () => null, compiled: async () => null }, false, null)).not.toBeNull()
  }
  expect(cteSpan('with a as (select 1 as x {{ unclosed) select * from a', 'a')?.text).toBe('a as (select 1 as x {{ unclosed)')
})

test('cteSpan: a backslash-escaped apostrophe and a jinja expression holding a quote or paren do not end the CTE early', () => {
  expect(cteSpan("with orders as (\n  select 'It\\'s done :-)' as label\n  from {{ ref('stg') }}\n)\nselect 1", 'orders')).toEqual({ start: 1, end: 4, text: "orders as (\n  select 'It\\'s done :-)' as label\n  from {{ ref('stg') }}\n)" })
  expect(cteSpan("with orders as (select '{{ var('suffix', ')') }}' as s) select 1", 'orders')?.text).toBe("orders as (select '{{ var('suffix', ')') }}' as s)")
})

test('fitMiddle keeps the end of a cut name, so names with a shared start stay apart', () => {
  expect(fitMiddle('customer_orders', 10)).toBe('custo…ders')
  expect(fitMiddle('customer_payments', 10)).toBe('custo…ents')
  expect(fitMiddle('orders', 10, true)).toBe('orders    ')
  expect(fitMiddle('abcdefgh', 4)).toBe('abc…')
})

test('wrapSql breaks at a token boundary and hangs continuation lines under the code with a blank gutter', () => {
  const line = "        sum(case when payment_method = 'gift_card' then amount else 0 end) as gift_card_amount,"
  const { rows, wrapped } = wrapSql(['select', line].join('\n'), 3, 60)
  expect(wrapped).toBe(true)
  expect(rows[0]).toEqual({ no: '3', text: 'select' })
  expect(rows[1]!.no).toBe('4')
  for (const row of rows.slice(2)) {
    expect(row.no).toBe(' ')
    expect(row.text.startsWith(' '.repeat(10))).toBe(true)
  }
  expect(rows.length).toBeGreaterThan(2)
  for (const row of rows) expect(row.text.length + 3).toBeLessThanOrEqual(60)
  // Nothing is cut inside a word: joining the pieces gives the line back.
  expect(rows.slice(1).map(row => row.text.trim()).join(' ')).toBe(line.trim())
  expect(rows.map(row => row.text).join('')).not.toMatch(/\ben\b\s*d\)/)
})

test('wrapSql leaves lines that fit alone and hard-breaks only a token longer than the line', () => {
  expect(wrapSql('select 1\nfrom t', 1, 40)).toEqual({ rows: [{ no: '1', text: 'select 1' }, { no: '2', text: 'from t' }], wrapped: false })
  const long = 'x'.repeat(50)
  const { rows } = wrapSql(long, 1, 30)
  expect(rows.length).toBeGreaterThan(1)
  expect(rows.map(row => row.text.trim()).join('')).toBe(long)
})

test('wrapSql keeps quote state across a hard break, keeps literal spaces, and counts wide characters as two cells', () => {
  const quoted = `select '${'a'.repeat(30)}' as abcdefghijklmnopqrst`
  const { rows } = wrapSql(quoted, 1, 25)
  expect(rows.map(row => row.text.trim()).join('')).toContain('as abcdefghijklmnopqrst'.replace(' ', ''))
  expect(rows.some(row => row.text.trim() === 'abcdefghijklmnopqrst' || row.text.includes(' abcdefghijklmnopqrst'))).toBe(true)
  const spaced = `'${'a'.repeat(10)}${' '.repeat(6)}${'b'.repeat(10)}'`
  const kept = wrapSql(spaced, 1, 15).rows
  expect(kept.length).toBeGreaterThan(1)
  expect(kept.map((row, i) => (i ? row.text.slice(2) : row.text)).join('')).toBe(spaced)
  const wide = wrapSql('select 日本語日本語日本語日本語', 1, 14)
  for (const row of wide.rows) expect(Array.from(row.text).reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0) + 3).toBeLessThanOrEqual(14)
  expect(wide.rows.length).toBeGreaterThan(1)
  expect(wide.rows[1]!.no).toBe(' ')
})

test('wrapSql counts a wide emoji as two cells and breaks after an opening parenthesis, not inside the word that follows', () => {
  const emoji = wrapSql('⌚'.repeat(10), 1, 13)
  expect(emoji.rows.length).toBeGreaterThan(1)
  const paren = wrapSql('coalesce(abcdefghij)', 1, 21).rows.map(row => row.text.trim())
  expect(paren).toEqual(['coalesce(', 'abcdefghij)'])
})

test('wrapSql counts a symbol with the emoji selector, mahjong and card emoji as two cells and a combining half mark as none', () => {
  for (const unit of ['❤️', '🀄', '🃏']) {
    for (const row of wrapSql(`select ${unit.repeat(8)}`, 1, 20).rows) expect(Array.from(row.text).reduce((n, ch, i, a) => n + (ch === '️' ? 0 : ch.codePointAt(0)! > 0x2000 && (a[i + 1] === '️' || ch.codePointAt(0)! >= 0x1f000) ? 2 : 1), 0) + 3).toBeLessThanOrEqual(20)
  }
  expect(wrapSql(`ab${'︠'.repeat(10)}`, 1, 13).rows.length).toBe(1)
})

test('wrapSql keeps a joined emoji sequence whole and moves a word left of its indent rather than cutting it', () => {
  expect(wrapSql('select 👨‍👩‍👧‍👦👨‍👩‍👧‍👦', 1, 20).rows.length).toBe(1)
  const three = wrapSql('👩‍💻'.repeat(3), 1, 13).rows
  expect(three.length).toBe(1)
  const moved = wrapSql(`${' '.repeat(12)}abcdefgh more`, 1, 20).rows.map(row => row.text.trim())
  expect(moved[0]).toBe('abcdefgh')
})

test('wrapSql keeps the spaces inside a quoted string when it moves a word left, and counts a flag as two cells', () => {
  const spaced = `'${'a'.repeat(11)}${' '.repeat(6)}${'b'.repeat(6)}'`
  expect(wrapSql(spaced, 1, 15).rows.map((row, i) => (i ? row.text.slice(2) : row.text)).join('')).toBe(spaced)
  expect(wrapSql('🇺🇸'.repeat(10), 1, 13).rows.length).toBeGreaterThan(1)
})

test('wrapSql carries a quoted string across source lines, ends a row at a space on its edge, counts a skin-tone emoji as two cells and fits a narrow pane', () => {
  const rows = wrapSql("select 'abc\nhello     world'", 1, 13).rows.map(row => row.text)
  expect(rows.join('')).toContain('hello     ')
  expect(wrapSql('select abc from t', 1, 13).rows.map(row => row.text)).toEqual(['select abc', '  from t'])
  expect(wrapSql('✌🏽'.repeat(10), 1, 13).rows.length).toBeGreaterThan(1)
  for (const row of wrapSql('x'.repeat(20), 1, 10).rows) expect(row.text.length + 3).toBeLessThanOrEqual(10)
})

test('wrapSql keeps the spaces at the end of a line inside a string that goes on, and an apostrophe in a comment opens no string', () => {
  expect(wrapSql("select 'abc   \nhello world'", 1, 16).rows.map(row => row.text)).toContain("  'abc   ")
  expect(wrapSql("-- don't\nselect abcdefghij from table_name", 1, 16).rows.map(row => row.text.trim())).toEqual(["-- don't", 'select', 'abcdefghij', 'from', 'table_name'])
})

test('wrapSql ends a trailing comment where its spaces end and moves a word up to a comma left of its indent', () => {
  const lines = wrapSql("select 'abc' -- x  \nselect abcdefghij from table_name", 1, 16).rows.map(row => row.text.trim())
  expect(lines.slice(-3)).toEqual(['abcdefghij', 'from', 'table_name'])
  expect(wrapSql(`${' '.repeat(12)}abcdefgh,abcdefghijklmnop`, 1, 20).rows[0]!.text.trim()).toBe('abcdefgh,')
})

test('wrapSql moves a quoted string whole left of its indent, and a backtick name keeps its spaces', () => {
  expect(wrapSql(`${' '.repeat(12)}'hello world' as x`, 1, 20).rows[0]!.text.trim()).toBe("'hello world'")
  const ticks = wrapSql('select `hello     world` from t', 1, 20).rows.map((row, i) => (i > 1 ? row.text.slice(2) : row.text.trim()))
  expect(ticks.join('')).toContain('hello     worl')
})

test('wrapSql treats a doubled quote as part of the string when it moves a literal left of its indent', () => {
  expect(wrapSql(`${' '.repeat(12)}'it''s paid' as status`, 1, 24).rows[0]!.text.trim()).toBe("'it''s paid'")
})

test('wrapSql ignores a quote or dashes inside a block comment, on one line or across lines', () => {
  const one = wrapSql("select /* don't count refunds */ amount, customer_id, order_id from orders", 1, 35).rows
  expect(one.map((row) => row.text.trim()).join(' ')).toContain('from orders')
  expect(one.some((row) => /\bor$/.test(row.text.trim()) || row.text.trim() === 'ders')).toBe(false)
  const multi = wrapSql("/* it's -- a note\n   still a note */ select amount_total, customer_id from orders_enriched", 1, 30).rows
  expect(multi.map((row) => row.text.trim()).join(' ')).toContain('orders_enriched')
})

test('collapseBlankLines keeps one blank line at most, none in a select list, none at the ends, and leaves a string alone', () => {
  const sql = '\nselect\n\n  a,\n\n\n  b\n\nfrom t\n\n\n\nwhere a = 1\n\n'
  expect(collapseBlankLines(sql)).toBe('select\n  a,\n  b\nfrom t\n\nwhere a = 1')
  expect(collapseBlankLines("select 'a\n\n\nb' as s from t")).toBe("select 'a\n\n\nb' as s from t")
})

test('windowOf holds a window inside the rows; windowAround centres on the selection', () => {
  expect(windowOf(21, 12, 0)).toEqual({ from: 0, to: 12 })
  expect(windowOf(21, 12, 50)).toEqual({ from: 9, to: 21 })
  expect(windowOf(5, 12, 3)).toEqual({ from: 0, to: 5 })
  expect(windowAround(20, 6, 10)).toEqual({ from: 7, to: 13 })
  expect(windowAround(20, 6, 0)).toEqual({ from: 0, to: 6 })
  expect(windowAround(20, 6, 19)).toEqual({ from: 14, to: 20 })
})

test('paneBudget always draws every node; the SQL gives way first, then the columns, then the SQL is hidden', () => {
  const run = (height: number, nodes: number, sqlOpen = false) => paneBudget({ height, fixed: 5, nodes, columns: 20, reads: true, sqlTotal: 60, hasChosen: true, sqlOpen })
  for (const height of [14, 18, 24, 30, 50])
    for (const nodes of [3, 8, 14]) {
      const b = run(height, nodes)
      expect(b.nodeRows).toBe(nodes)
      const total = 5 + nodes + (1 + 1 + b.columnRows + 1) + (b.sqlHidden ? 0 : 2 + b.sqlRows)
      if (nodes + 5 + 3 <= height) expect(total).toBeLessThanOrEqual(height)
      expect(b.columnRows).toBeLessThanOrEqual(7)
    }
  expect(run(50, 3)).toMatchObject({ columnRows: 7, sqlHidden: false })
  expect(run(50, 3).sqlRows).toBeGreaterThanOrEqual(6)
  // 24 rows with 12 nodes: no room for both; the column block collapses to its summary line before the SQL goes.
  expect(run(24, 8).sqlRows).toBeGreaterThanOrEqual(2)
  expect(run(18, 8)).toMatchObject({ sqlHidden: true })
  expect(run(18, 8, true)).toMatchObject({ sqlHidden: false, columnRows: 0, detail: false })
})

test('paneBudget never exceeds the height unless the node list alone does', () => {
  for (let height = 8; height <= 40; height++)
    for (const nodes of [1, 5, 12, 25]) {
      const b = paneBudget({ height, fixed: 5, nodes, columns: 9, reads: false, sqlTotal: 30, hasChosen: true })
      const total = 5 + b.nodeRows + (b.columnRows === 0 ? 2 : 1 + b.columnRows + 1) + (b.sqlHidden ? 0 : 2 + b.sqlRows)
      expect(b.nodeRows).toBe(nodes)
      if (5 + nodes + 2 <= height) expect(total).toBeLessThanOrEqual(height)
    }
})

test('fit and fitMiddle clip to terminal cells, so wide characters do not wrap', () => {
  const name = '顧客注文履歴テーブル名'
  for (const max of [5, 8, 11, 16]) {
    expect(cellWidth(fit(name, max))).toBeLessThanOrEqual(max)
    expect(cellWidth(fitMiddle(name, max))).toBeLessThanOrEqual(max)
    expect(cellWidth(fitMiddle(name, max, true))).toBe(max)
  }
  const node = { id: 'n', name: 'n', type: 'cte', columns: [{ name: '顧客名前', expression: '顧客名前の長い式を含むもの' }] } as any
  for (const width of [16, 24, 40]) for (const line of columnSources(node, [], 5, width)) expect(cellWidth(line)).toBeLessThanOrEqual(width)
})

test('paneBudget: showing the SQL, or hiding it, never pushes the pane over the height while the nodes fit', () => {
  for (const height of [20, 22, 24, 26, 30])
    for (const nodes of [8, 12, 15, 18])
      for (const sqlOpen of [false, true]) {
        const b = paneBudget({ height, fixed: 4, nodes, columns: 20, reads: true, sqlTotal: 60, hasChosen: true, sqlOpen })
        const total = 4 + nodes + (b.detail ? 1 + 1 + b.columnRows + 1 : 0) + (b.sqlHidden ? 0 : 2 + b.sqlRows)
        if (4 + nodes + 3 <= height) expect(total).toBeLessThanOrEqual(height)
      }
  // No room for even one SQL row: it stays hidden and no key offers it.
  expect(paneBudget({ height: 24, fixed: 4, nodes: 19, columns: 20, reads: true, sqlTotal: 60, hasChosen: true, sqlOpen: true })).toMatchObject({ sqlHidden: true, canOpen: false })
})

test('a model that reads nothing has no refs, and its one select is the final select', () => {
  for (const sql of [{ nodes: [node('final', 'model', { name: 'm (final select)' })], edges: [] }, { nodes: [node('unused', 'cte'), node('final', 'model')], edges: [] }]) {
    const flow = foldGraph(sql as any, orderNodes)
    expect(flowSummary(flow)).toBe('0 refs · ' + (flow.nodes.some(one => one.type === 'cte') ? '1 CTE' : '0 CTEs') + ' · final select')
    expect(flowRows(flow, text => text).find(row => row.id === 'final')!.kind).toBe('final select')
  }
})

test('wrapSql cuts a very long token into rows that hold all of it', () => {
  const token = 'x'.repeat(60_000)
  const { rows } = wrapSql(`select ${token} as v`, 1, 80)
  expect(rows.length).toBeGreaterThan(500)
  expect(rows.map(row => row.text.trim()).join('').replace(/^select/, '').replace(/as v$/, '')).toBe(token)
})

test('wrapSql moves a word exactly one row wide behind an indent left, whole', () => {
  // 30 columns, a one-digit line number: rows are 27 cells wide.
  const word = 'a'.repeat(27)
  const { rows } = wrapSql(`    ${word} b`, 1, 30)
  expect(rows.map(row => row.text.trim())).toEqual([word, 'b'])
})

test('every kind of join folds into the select it belongs to, with its words in the note', async () => {
  const catalog = { find: () => null, compiled: async () => null }
  for (const kind of ['natural join', 'left semi join', 'anti join', 'asof join', 'left join']) {
    const graph = (await buildGraph(`select * from a ${kind} b`, 'm', undefined, catalog))!
    const flow = foldGraph(graph as any, orderNodes)
    expect(flow.nodes.map(one => one.name)).not.toContain(kind.toUpperCase())
    expect(flow.notes.get('final')).toEqual([kind.toLowerCase() + ' b'])
  }
})

test('a CTE named with a doubled quote, a doubled backtick or brackets is found in its file', () => {
  expect(cteSpan('with "a""b" as (select 1) select * from "a""b"', 'a"b')?.text).toBe('"a""b" as (select 1)')
  expect(cteSpan('with `a``b` as (select 1) select * from t', 'a`b')?.text).toBe('`a``b` as (select 1)')
  expect(cteSpan('with [orders] as (select 1) select * from [orders]', 'orders', undefined, true)?.text).toBe('[orders] as (select 1)')
  expect(cteSpan('with [orders] as (select 1) select * from [orders]', 'orders')).toBeNull()
  expect(cteSpan('with "Orders" as (select 1) select * from t', 'orders')).toBeNull()
})

test('blanked reads [ as a quoted name only when told the adapter quotes names in brackets', () => {
  expect(blanked("select [a'b], 'x' from t", true)).toBe("select [a'b],     from t")
  expect(blanked("select [a'b], 'x' from t")).not.toContain("[a'b]")
  expect(blanked("select [a(b)] from t", true)).not.toContain('(b)')
  expect(blanked('select arr[(select max(i) from idx)] as v from t')).toContain('(select max(i) from idx)')
  expect(bracketNames('SQLServer') && bracketNames('synapse') && bracketNames('fabric') && bracketNames('sqlite')).toBe(true)
  expect([bracketNames('fabricspark'), bracketNames('duckdb'), bracketNames('postgres'), bracketNames(null), bracketNames(undefined)]).toEqual([false, false, false, false, false])
})

test('a config hook holding its own {{ }} does not hide the CTEs after it', () => {
  const sql = "{{ config(post_hook='grant select on {{ this }} to r') }}\nwith a as (select 1 as x), b as (select x from a)\nselect * from b"
  expect(blanked(sql)).toHaveLength(sql.length)
  expect(cteSpan(sql, 'a')).not.toBeNull()
  expect(cteSpan(sql, 'b')).not.toBeNull()
})

test('compiled SQL has no Jinja: a literal opener and closer are plain text, however they are written', () => {
  for (const [open, close] of [['{{', '}}'], ['{%', '%}'], ['{#', '#}'], ["{{ ", " }}"], ["{% start", "end %}"], ["{{- ", " -}}"], ["{# note", "more #}"]]) {
    for (const quote of ["'", '"']) {
      const sql = `select ${quote}${open}${quote} as opening, ${quote}${close}${quote} as closing`
      expect(jinjaSpans(sql, false), sql).toEqual([])
      expect(blanked(sql, false, false)).toHaveLength(sql.length)
      expect(analyse(sql).items?.map(item => item.name), sql).toEqual(['opening', 'closing'])
    }
  }
  // Even a complete block is text there: compiled SQL holds what dbt rendered, and a string may spell anything.
  const real = "select '{{ ref('x') }}' as a, 1 as b"
  expect(jinjaSpans(real, false)).toEqual([])
  expect(blanked(real, false, false)).toHaveLength(real.length)
  // A comment that spells an opener is a comment, and the CTE after it is found.
  const commented = "with a as (select 1 as x) -- {%\nselect * from a"
  expect(jinjaSpans(commented, false)).toEqual([])
  expect(cteSpan(commented, 'a', undefined, false, false)?.text).toBe('a as (select 1 as x)')
  expect(cteSpan("with a as (select '{{' as m), b as (select 2) select * from b", 'b', undefined, false, false)?.text).toBe('b as (select 2)')
})

test('raw model source is read as Jinja, including inside a quoted string, as dbt renders it', () => {
  // `{{ '(' }}` renders to a quoted parenthesis: the block is Jinja, so its inner parenthesis is not SQL.
  const expression = "with x as (select '{{ '(' }}' as v) select * from x"
  expect(jinjaSpans(expression, true)).toEqual([[expression.indexOf('{{'), expression.indexOf('}}') + 2]])
  expect(cteSpan(expression, 'x')?.text).toBe("x as (select '{{ '(' }}' as v)")
  expect(cteSpan(expression, 'x', undefined, false, true)?.text).toBe("x as (select '{{ '(' }}' as v)")
  // The same text read as compiled SQL has no block, and the inner quote ends the string, so it is not balanced.
  expect(jinjaSpans(expression, false)).toEqual([])
  // Delimiters that dbt pairs across two quoted strings are one block in raw source.
  expect(jinjaSpans("select '{{ ' as a, ' }}' as b", true)).toHaveLength(1)
  // A real block after literal-looking text is still found, and Jinja inside a string is Jinja.
  expect(jinjaSpans("select '{{ var(\"x\") }}' as v", true)).toHaveLength(1)
  expect(jinjaSpans("select '{{ var('x') }}' as v", true)).toHaveLength(1)
  expect(jinjaSpans("select '{{ this }} t' as v", true)).toEqual([[8, 18]])
  expect(jinjaSpans("select '{% if a == 'b' %}c{% endif %}' as v", true)).toHaveLength(2)
  // An opener that never closes is text in raw source too.
  expect(jinjaSpans("select '{{' as m, a from t", true)).toEqual([])
  // Hooks nest: the outer block holds the inner one, and a quoted string in a hook does not end it.
  const hooks = "{{ config(pre_hook=\"insert into t select '{{ this }}'\") }}\nwith x as (select 1) select * from x"
  expect(jinjaSpans(hooks, true)).toEqual([[0, hooks.indexOf('\n')]])
  expect(cteSpan(hooks, 'x')?.text).toBe('x as (select 1)')
})

test('a } or %} inside a dict literal of a Jinja tag does not end the block early', () => {
  for (const tag of ["{{ {'a': {'b': 1}} }}", "{{ {'a': 1}.get('a') }}", "{% set d = {'a': {'b': 1}} %}", '{{ {} }}', "{{ {'a': {'b': {}}}['a'] }}", "{{ {'a': 5 % 2} }}"]) {
    expect(jinjaEnd(tag, 0)).toBe(tag.length)
    expect(jinjaEnd(`${tag} x`, 0)).toBe(tag.length)
  }
  // A closed block and an unclosed one next to each other are still told apart.
  expect(jinjaEnd("{{ {'a': 1} }} {{ b", 0)).toBe("{{ {'a': 1} }}".length)
  expect(jinjaEnd('{{ unclosed', 0)).toBe(2)
  expect(withoutJinja("select {{ {'a': {'b': 1}} }} as x, y from t")).toBe('select   as x, y from t')
})

test('withoutJinja replaces each block and comment with one space', () => {
  expect(withoutJinja('select {{ x }}1 {# note #}from t {% if a %}and b{% endif %}')).toBe('select  1  from t  and b ')
})

test('a name is split into its parts, with whether each was quoted', () => {
  expect(nameParts('"db"."my.schema".t')).toEqual([{ part: 'db', quoted: true }, { part: 'my.schema', quoted: true }, { part: 't', quoted: false }])
  expect(nameParts('`proj.data.t`')).toEqual([{ part: 'proj', quoted: true }, { part: 'data', quoted: true }, { part: 't', quoted: true }])
  expect(nameParts('[a]]b].c')).toEqual([{ part: 'a]b', quoted: true }, { part: 'c', quoted: false }])
  expect(nameParts('"a""b" . c')).toEqual([{ part: 'a"b', quoted: true }, { part: 'c', quoted: false }])
})

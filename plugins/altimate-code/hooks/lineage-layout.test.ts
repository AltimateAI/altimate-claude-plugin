import { expect, test } from 'claude-code/testing'

import type { ColumnReachView, LineageGraph } from '../types'
import { buildGraph, type Segment } from './lineage-graph'
import { scalesLinearly } from './scaling.testkit'
import { drawLayered, columnOf, drawStack, endsView, foldersView, graphView, sliceRows, wrap, type Layered } from './lineage-layout'

const model = (name: string, deps: string[], folder = 'marts') => ({
  resource_type: 'model',
  name,
  original_file_path: `models/${folder}/${name}.sql`,
  depends_on: { nodes: deps.map(dep => (dep.includes('.') ? dep : `model.shop.${dep}`)) },
  columns: {},
})

const manifest = {
  nodes: {
    'model.shop.stg_a': model('stg_a', ['source.shop.raw.orders'], 'staging'),
    'model.shop.stg_b': model('stg_b', [], 'staging'),
    'model.shop.mid': model('mid', ['stg_a', 'stg_b'], 'intermediate'),
    'model.shop.fct': model('fct', ['mid'], 'marts'),
    'model.shop.m1': model('m1', ['fct']),
    'model.shop.m2': model('m2', ['fct']),
    'model.shop.m3': model('m3', ['fct']),
    'model.shop.m4': model('m4', ['fct']),
    'model.shop.m5': model('m5', ['fct']),
    'model.shop.m6': model('m6', ['m1']),
    'test.shop.t1': { resource_type: 'test', name: 't1', depends_on: { nodes: ['model.shop.fct'] } },
  },
  sources: { 'source.shop.raw.orders': { resource_type: 'source', name: 'orders', original_file_path: 'models/staging/src.yml', depends_on: { nodes: [] } } },
  exposures: { 'exposure.shop.dash': { resource_type: 'exposure', name: 'dash', label: 'Dash', depends_on: { nodes: ['model.shop.m2'] } } },
}
const graph = buildGraph(manifest as any)
const FCT = 'model.shop.fct'

const names = (view: Layered) => view.layers.map(layer => layer.map(box => box.label))
const text = (rows: Segment[][]) => rows.map(row => row.map(one => one.text).join(''))

const chain = (...ids: string[]) =>
  buildGraph({ nodes: Object.fromEntries(ids.map((id, i) => [`model.shop.${id}`, model(id, i === 0 ? [] : [ids[i - 1]!])])), sources: {}, exposures: {} } as any)

test('graphView layers by distance and skips tests', () => {
  const view = graphView(graph, FCT, { up: 2, down: 1, capUp: 0, capDown: 0 })
  expect(names(view)).toEqual([['stg_a', 'stg_b'], ['mid'], ['fct'], ['m1', 'm2', 'm3', 'm4', 'm5']])
  expect(view.layers[2]![0]!.kind).toBe('focus')
  expect(view.edges).toContainEqual(['model.shop.mid', FCT])
  expect(view.edges).toHaveLength(2 + 1 + 5)
  const deep = graphView(graph, FCT, { up: 3, down: 2, capUp: 0, capDown: 0 })
  expect(names(deep)[0]).toEqual(['orders'])
  expect(names(deep).at(-1)).toEqual(['m6', '◆ Dash'])
  expect(deep.layers.flat().some(box => box.label === 't1')).toBe(false)
})

test('graphView folds past the cap into one more box with the shared folder', () => {
  const view = graphView(graph, FCT, { up: 1, down: 1, capUp: 2, capDown: 2 })
  const last = view.layers.at(-1)!
  expect(last.map(box => box.label)).toEqual(['m1', 'm2', '+3 more · marts'])
  const more = last.at(-1)!
  expect(more).toEqual({ key: 'more:2', label: '+3 more · marts', node: 'more:down', kind: 'more', folded: ['model.shop.m3', 'model.shop.m4', 'model.shop.m5'] })
  expect(view.edges.filter(([, to]) => to === 'more:2')).toEqual([[FCT, 'more:2']])
})

test('graphView does not fold a single leftover and says no folder when they differ', () => {
  expect(graphView(graph, FCT, { up: 1, down: 1, capUp: 4, capDown: 4 }).layers.at(-1)).toHaveLength(5)
  const mixed = buildGraph({
    nodes: {
      'model.shop.x1': model('x1', [], 'staging'),
      'model.shop.x2': model('x2', [], 'staging'),
      'model.shop.x3': model('x3', [], 'raw'),
      'model.shop.f': model('f', ['x1', 'x2', 'x3']),
    },
    sources: {},
    exposures: {},
  } as any)
  expect(graphView(mixed, 'model.shop.f', { up: 1, down: 0, capUp: 1, capDown: 1 }).layers[0]!.map(box => box.label)).toEqual(['x1', '+2 more'])
})

test('graphView orders boxes by their neighbours nearer the focus', () => {
  const wide = buildGraph({
    nodes: {
      'model.shop.a': model('a', []),
      'model.shop.b': model('b', []),
      'model.shop.p1': model('p1', ['b']),
      'model.shop.p2': model('p2', ['a']),
      'model.shop.f': model('f', ['p1', 'p2']),
    },
    sources: {},
    exposures: {},
  } as any)
  const view = graphView(wide, 'model.shop.f', { up: 2, down: 0, capUp: 0, capDown: 0 })
  expect(names(view)).toEqual([['b', 'a'], ['p1', 'p2'], ['f']])
})

test('graphView keeps reach hits when capping and sets tones', () => {
  const reach: ColumnReachView = {
    model: 'fct',
    column: 'x',
    models: [{ name: 'm5', id: 'model.shop.m5', columns: [] }],
    exposures: [],
    uncertainExposures: [],
    uncertain: [{ name: 'm3', reason: '' }],
    untraced: [],
    truncated: false,
  }
  const view = graphView(graph, FCT, { up: 1, down: 1, capUp: 2, capDown: 2, reach })
  const last = view.layers.at(-1)!
  expect(last.map(box => [box.label, box.tone])).toEqual([
    ['m3', 'maybe'],
    ['m5', 'hit'],
    ['+3 more · marts', 'dim'],
  ])
  expect(view.layers[0]!.every(box => box.tone === undefined)).toBe(true)
  expect(graphView(graph, FCT, { up: 1, down: 1, capUp: 0, capDown: 0 }).layers.flat().every(box => box.tone === undefined)).toBe(true)
})

test('endsView lists the roots and leaves with the models between', () => {
  const view = endsView(graph, FCT, { capUp: 0, capDown: 0 })
  // Sources and dashboards first, then the farthest ends.
  expect(names(view)).toEqual([['orders · via 2', 'stg_b · via 1'], ['fct'], ['◆ Dash · via 1', 'm6 · via 1', 'm3', 'm4', 'm5']])
  expect(view.edges).toHaveLength(2 + 5)
  expect(view.edges).toContainEqual([FCT, 'exposure.shop.dash'])
})

test('endsView folds ends past the cap', () => {
  const view = endsView(graph, FCT, { capUp: 2, capDown: 2 })
  expect(view.layers.at(-1)!.map(box => box.label)).toEqual(['◆ Dash · via 1', 'm6 · via 1', '+3 more · marts'])
  expect(view.edges.filter(([, to]) => to === 'more:2')).toEqual([[FCT, 'more:2']])
})

test('foldersView groups by folder and side', () => {
  const view = foldersView(graph, FCT)
  expect(names(view)).toEqual([['sources (1)'], ['staging (2)'], ['intermediate (1)'], ['fct'], ['marts (6) · 2 levels'], ['dashboards (1)']])
  expect(view.layers[4]!.map(box => box.key)).toEqual(['group:down:marts'])
  expect(view.edges).toEqual(
    expect.arrayContaining([
      ['group:up:staging', 'group:up:intermediate'],
      ['group:up:intermediate', FCT],
      [FCT, 'group:down:marts'],
      ['group:down:marts', 'group:down:dashboards'],
    ]),
  )
})

test('drawLayered draws a three-model chain', () => {
  const view = graphView(chain('a', 'b', 'c'), 'model.shop.b', { up: 1, down: 1, capUp: 0, capDown: 0 })
  const drawn = drawLayered(view, 120)
  expect(drawn.hidden).toBe(0)
  expect(text(drawn.rows)).toEqual([
    '┌───┐       ┏━━━┓       ┌───┐',
    '│ a ├──────▶┃ b ┠──────▶│ c │',
    '└───┘       ┗━━━┛       └───┘',
  ])
})

test('drawLayered joins a fork and a merge with junctions; lines into one box share a channel', () => {
  const rows = text(drawLayered(graphView(graph, FCT, { up: 2, down: 1, capUp: 0, capDown: 0 }), 200).rows).join('\n')
  for (const joint of ['├', '┐', '└', '┌', '┼']) expect(rows).toContain(joint)
  // stg_a and stg_b both feed mid: one vertical line, so no ┴ where two channels would meet.
  expect(rows).not.toContain('┴')
  expect(rows.split('▶').length - 1).toBe(7)
  for (const row of text(drawLayered(graphView(graph, FCT, { up: 1, down: 1, capUp: 0, capDown: 0 }), 200).rows)) {
    for (const at of [...row].map((ch, i) => (ch === '▶' ? i : -1)).filter(i => i >= 0)) expect(['│', '┃']).toContain([...row][at + 1])
  }
})

test('drawLayered drops far layers to fit and narrows a single layer', () => {
  const view = graphView(graph, FCT, { up: 2, down: 2, capUp: 0, capDown: 0 })
  const full = drawLayered(view, 500)
  expect(full.hidden).toBe(0)
  const narrow = drawLayered(view, 40)
  expect(narrow.hidden).toBeGreaterThan(0)
  expect(Math.max(...text(narrow.rows).map(row => [...row].length))).toBeLessThanOrEqual(40)
  const long = chain('a_rather_long_model_name_for_a_box', 'b')
  const tight = drawLayered(graphView(long, 'model.shop.b', { up: 1, down: 0, capUp: 0, capDown: 0 }), 40)
  expect(tight.hidden).toBe(0)
  expect(text(tight.rows)[1]).toContain('a_rather_long_')
  expect(text(tight.rows)[2]).toContain('model_name_for_a_box')
  expect(Math.max(...text(tight.rows).map(row => [...row].length))).toBeLessThanOrEqual(40)
})

test('drawLayered label cells carry the node and styles', () => {
  const reach: ColumnReachView = { model: 'fct', column: 'x', models: [{ name: 'm1', columns: [] }], exposures: [], uncertainExposures: [], uncertain: [], untraced: [], truncated: false }
  const { rows } = drawLayered(graphView(graph, FCT, { up: 1, down: 1, capUp: 2, capDown: 2, reach }), 200)
  const segments = rows.flat()
  expect(segments.find(one => one.node === FCT)).toEqual({ text: expect.stringContaining('fct'), node: FCT, color: 'suggestion', bold: true })
  expect(segments.find(one => one.node === 'model.shop.m1')).toMatchObject({ color: 'warning', bold: true })
  expect(segments.find(one => one.node === 'model.shop.m2')).toMatchObject({ dim: true })
  expect(segments.filter(one => one.node === undefined && /[┌│└─]/.test(one.text)).length).toBeGreaterThan(0)
  expect(segments.filter(one => one.text.includes('more')).every(one => one.node === 'more:down' && one.dim)).toBe(true)
})

test('endsView marks an upstream end with a prefix only when the ancestry was cut, and never a source', () => {
  const cut = endsView({ ...graph, upTruncated: true }, FCT, { capUp: 0, capDown: 0 })
  expect(names(cut)[0]).toEqual(['orders · via 2', '⋯ stg_b · via 1'])
  expect(names(endsView(graph, FCT, { capUp: 0, capDown: 0 }))[0]).toEqual(['orders · via 2', 'stg_b · via 1'])
})

test('an exposure takes its tone from the reach, and a more box the strongest of what it folds', () => {
  const reach: ColumnReachView = {
    model: 'fct',
    column: 'x',
    models: [],
    exposures: ['Dash'],
    uncertainExposures: [],
    uncertain: [
      { name: 'm4', reason: '' },
      { name: 'm5', reason: '' },
    ],
    untraced: [],
    truncated: false,
  }
  const view = graphView(graph, FCT, { up: 1, down: 2, capUp: 0, capDown: 1, reach })
  const exposure = view.layers.flat().find(box => box.kind === 'exposure')!
  expect(exposure.tone).toBe('hit')
  const first = view.layers[2]!
  expect(first.at(-1)).toMatchObject({ kind: 'more', tone: 'maybe' })
  const maybe = graphView(graph, FCT, { up: 1, down: 2, capUp: 0, capDown: 1, reach: { ...reach, exposures: [], uncertainExposures: ['Dash'] } })
  expect(maybe.layers.flat().find(box => box.kind === 'exposure')!.tone).toBe('maybe')
  const quiet = graphView(graph, FCT, { up: 1, down: 1, capUp: 0, capDown: 1, reach: { ...reach, uncertain: [] } })
  expect(quiet.layers.at(-1)!.at(-1)!.tone).toBe('dim')
})

test('foldersView orders groups by the group graph and marks truncated counts', () => {
  const dbt = buildGraph({
    nodes: {
      'model.shop.s1': model('s1', ['source.shop.raw.orders'], 'staging'),
      'model.shop.i1': model('i1', ['s1'], 'intermediate'),
      'model.shop.f': model('f', ['i1']),
      'model.shop.di': model('di', ['f'], 'intermediate'),
      'model.shop.dm': model('dm', ['di'], 'marts'),
    },
    sources: { 'source.shop.raw.orders': { resource_type: 'source', name: 'orders', original_file_path: 'models/staging/src.yml', depends_on: { nodes: [] } } },
    exposures: { 'exposure.shop.d': { resource_type: 'exposure', name: 'd', depends_on: { nodes: ['model.shop.dm'] } } },
  } as any)
  expect(names(foldersView(dbt, 'model.shop.f'))).toEqual([
    ['sources (1)'],
    ['staging (1)'],
    ['intermediate (1)'],
    ['f'],
    ['intermediate (1)'],
    ['marts (1)'],
    ['dashboards (1)'],
  ])
  const counted = names(foldersView({ ...dbt, truncated: true, upTruncated: true }, 'model.shop.f')).flat()
  expect(counted).toContain('staging (1+)')
  expect(counted).toContain('marts (1+)')
  expect(names(foldersView({ ...dbt, truncated: true }, 'model.shop.f')).flat()).toEqual(expect.arrayContaining(['staging (1)', 'marts (1+)']))
})

test("foldersView falls back to dbt's layer order when folders feed each other", () => {
  const loop = buildGraph({
    nodes: {
      'model.shop.a1': model('a1', [], 'intermediate'),
      'model.shop.b1': model('b1', ['a1'], 'marts'),
      'model.shop.a2': model('a2', ['b1'], 'intermediate'),
      'model.shop.f': model('f', ['a2']),
    },
    sources: {},
    exposures: {},
  } as any)
  const view = foldersView(loop, 'model.shop.f')
  expect(names(view)).toEqual([['intermediate (2) · 3 levels'], ['marts (1)'], ['f']])
})

test('drawLayered cuts a long label in the middle and keeps look-alike names apart', () => {
  const a = `${'a'.repeat(34)}TAGDAILY`
  const b = `${'a'.repeat(34)}USERDAILY`
  const one = buildGraph({
    nodes: {
      [`model.shop.${a}`]: model(a, []),
      [`model.shop.${b}`]: model(b, []),
      'model.shop.f': model('f', [a, b]),
    },
    sources: {},
    exposures: {},
  } as any)
  const out = text(drawLayered(graphView(one, 'model.shop.f', { up: 1, down: 0, capUp: 0, capDown: 0 }), 30).rows).join('\n')
  expect(out).toContain('…')
  expect(out).toContain('TAGDAILY')
  expect(out).toContain('USERDAILY')
  const long = chain('first_long_model_name_ending_daily', 'second_long_model_name_ending_daily')
  const view = graphView(long, 'model.shop.second_long_model_name_ending_daily', { up: 1, down: 0, capUp: 0, capDown: 0 })
  view.layers[0]![0]!.label = '◆ a_very_long_dashboard_name_here · via 3'
  const shown = text(drawLayered(view, 80).rows)[1]!
  expect(shown).toContain('◆ a_very_long_dashboard_')
  expect(shown).not.toContain('…')
})

test('drawLayered gives every source in a gap its own channel', () => {
  const ids = Array.from({ length: 8 }, (_, i) => `p${i}`)
  const many = buildGraph({
    nodes: {
      ...Object.fromEntries(ids.map(one => [`model.shop.${one}`, model(one, [])])),
      'model.shop.c1': model('c1', ids),
      'model.shop.c2': model('c2', ids.slice(0, 4)),
      'model.shop.f': model('f', ['c1', 'c2']),
    },
    sources: {},
    exposures: {},
  } as any)
  const view = graphView(many, 'model.shop.c1', { up: 1, down: 0, capUp: 0, capDown: 0 })
  const rows = text(drawLayered(view, 200).rows)
  const arrows = rows.flatMap(row => [...row].flatMap((ch, i) => (ch === '▶' ? [i] : [])))
  expect(arrows).toHaveLength(1)
  const wide = graphView(many, 'model.shop.f', { up: 2, down: 0, capUp: 0, capDown: 0 })
  const lines = text(drawLayered(wide, 300).rows)
  // 8 sources into 2 boxes: eight vertical channels, none shared, so the gap is 10 wide.
  const gap = lines.map(row => [...row]).find(row => row.includes('▶'))!
  const channelCols = new Set<number>()
  for (const row of lines.map(one => [...one])) row.forEach((ch, i) => (['┐', '┘', '┤'].includes(ch) ? channelCols.add(i) : undefined))
  expect(gap.length).toBeGreaterThan(0)
  expect(channelCols.size).toBeGreaterThanOrEqual(8)
  for (const row of lines) {
    const chars = [...row]
    chars.forEach((ch, i) => ch === '▶' && expect(['│', '┃', '┠']).toContain(chars[i + 1]))
  }
})

test('drawStack stacks the folders top to bottom with an arrow between, and wraps a layer past the width', () => {
  const rows = text(drawStack(foldersView(graph, FCT), 40))
  const at = (label: string) => rows.findIndex(row => row.includes(label))
  expect(at('sources (1)')).toBeLessThan(at('staging (2)'))
  expect(at('staging (2)')).toBeLessThan(at('┃ fct'))
  expect(at('┃ fct')).toBeLessThan(at('marts (6) · 2 levels'))
  expect(rows.filter(row => row.trim() === '▼')).toHaveLength(5)
  const wide: Layered = { layers: [[1, 2, 3].map(i => ({ key: `g${i}`, label: `folder_${i} (9)`, kind: 'group' as const }))], edges: [] }
  const wrapped = text(drawStack(wide, 40))
  expect(wrapped).toHaveLength(6)
  expect(Math.max(...wrapped.map(row => row.length))).toBeLessThanOrEqual(40)
})

// Every unbroken run from a box's right border to an arrow must be a real link.
function straightRuns(rows: string[]): [string, string][] {
  const runs: [string, string][] = []
  for (const row of rows) {
    const chars = [...row]
    chars.forEach((ch, at) => {
      if (ch !== '▶') return
      // Junctions that carry the line on (┬ ┴ ┼) keep it one line to the eye.
      let x = at - 1
      while (x >= 0 && '─┬┴┼'.includes(chars[x]!)) x--
      if (x < 1 || !['├', '┠'].includes(chars[x]!) || chars[x - 1] !== ' ') return
      const from = chars.slice(0, x).join('').split(/[│┃]/).at(-1)!.trim()
      if (!from) return
      const to = chars.slice(at + 2).join('').split(/[│┃├┠]/)[0]!.trim()
      runs.push([from, to])
    })
  }
  return runs
}

const linksOf = (pairs: [string, string][]): LineageGraph => {
  const g: LineageGraph = { nodes: {}, parents: {}, children: {} }
  for (const name of new Set(pairs.flat())) {
    g.nodes[name] = { id: name, name, label: null, type: 'model', path: null, materialized: null, relation: null, columns: [] }
    g.parents[name] = []
    g.children[name] = []
  }
  for (const [a, b] of pairs) {
    g.children[a]!.push(b)
    g.parents[b]!.push(a)
  }
  return g
}

test('drawLayered never draws an unbroken line between two models that are not linked', () => {
  const cases: [string, [string, string][]][] = [
    // A folded layer pins "+N more" last, pulling lines across the rows of other sources.
    ['f', [['f', 'p1'], ['f', 'p2'], ['f', 'p3'], ['p1', 'x1'], ['p1', 'x2'], ['p3', 't1'], ['p3', 't2'], ['p3', 't3'], ['p3', 't4'], ['t1', 'u1'], ['t2', 'u2'], ['t3', 'u3'], ['t4', 'u4']]],
    // A barycenter tie puts a target on another source's row.
    ['f', [['f', 'a'], ['f', 'b'], ['f', 'c'], ['f', 'd'], ['a', 't1'], ['d', 't1'], ['b', 't2'], ['c', 't2']]],
  ]
  for (const [focus, pairs] of cases) {
    const graph = linksOf(pairs)
    const drawn = text(drawLayered(graphView(graph, focus, { up: 0, down: 3, capUp: 4, capDown: 4 }), Infinity).rows)
    const real = new Set(pairs.map(([a, b]) => `${a}>${b}`))
    for (const [from, to] of straightRuns(drawn)) {
      if (to.startsWith('+')) continue
      expect(real.has(`${from}>${to}`) || `${from}>${to}`).toBe(true)
    }
  }
})

test('drawLayered wraps a long underscore name onto two lines in full', () => {
  const long = chain('int_warehouse_workload_1d', 'b')
  const out = text(drawLayered(graphView(long, 'model.shop.b', { up: 1, down: 0, capUp: 0, capDown: 0 }), 40).rows)
  expect(out.join('\n')).not.toContain('…')
  expect(out[1]).toContain('int_warehouse_')
  expect(out[2]).toContain('workload_1d')
  const cells = drawLayered(graphView(long, 'model.shop.b', { up: 1, down: 0, capUp: 0, capDown: 0 }), 40).rows.flat()
  expect(cells.filter(one => one.node === 'model.shop.int_warehouse_workload_1d').map(one => one.text).join('')).toContain('workload_1d')
})

test('drawLayered boxes share a height and a name past two lines ends with a middle cut', () => {
  const view = graphView(chain('short', 'b'), 'model.shop.b', { up: 1, down: 0, capUp: 0, capDown: 0 })
  expect(drawLayered(view, 80).rows).toHaveLength(3)
  const name = 'x'.repeat(60)
  const tall = graphView(chain(name, 'b', 'c'), 'model.shop.b', { up: 1, down: 1, capUp: 0, capDown: 0 })
  const rows = text(drawLayered(tall, 50).rows)
  expect(rows).toHaveLength(4)
  expect(rows[2]).toContain('…')
})

test('more boxes carry the side they fold so a press can open them', () => {
  const sides = (view: Layered) => view.layers.flat().filter(box => box.kind === 'more').map(box => box.node)
  expect(sides(graphView(graph, FCT, { up: 2, down: 1, capUp: 0, capDown: 2 }))).toEqual(['more:down'])
  const wide = graphView(graph, FCT, { up: 2, down: 1, capUp: 1, capDown: 0 })
  expect(sides(wide)).toEqual([])
  const parents = ['p0', 'p1', 'p2', 'p3']
  const fan = buildGraph({
    nodes: { ...Object.fromEntries(parents.map(one => [`model.shop.${one}`, model(one, [])])), 'model.shop.f': model('f', parents), 'model.shop.k': model('k', ['f']) },
    sources: {},
    exposures: {},
  } as any)
  expect(sides(graphView(fan, 'model.shop.f', { up: 1, down: 1, capUp: 1, capDown: 0 }))).toEqual(['more:up'])
  expect(sides(endsView(fan, 'model.shop.f', { capUp: 1, capDown: 1 }))).toEqual(['more:up'])
  const drawn = drawLayered(endsView(graph, FCT, { capUp: 1, capDown: 1 }), 100).rows.flat()
  expect(drawn.some(one => one.node === 'more:down')).toBe(true)
})

test('dropping levels for long names keeps the model\'s own parents and children', () => {
  const name = (n: string) => `${n}_${'x'.repeat(14)}_${'y'.repeat(10)}`
  const graph = linksOf([
    [name('up'), 'f'],
    ['f', name('d1')],
    [name('d1'), name('d2')],
    [name('d2'), name('d3')],
  ])
  const drawn = drawLayered(graphView(graph, 'f', { up: 1, down: 3, capUp: 4, capDown: 4 }), 80)
  const out = text(drawn.rows).join('\n')
  expect(drawn.hidden).toBeGreaterThan(0)
  expect(out).toContain('up_')
  expect(out).toContain('d1_')
  expect(out).not.toContain('…')
})

test('a name that two lines can hold is split hard rather than cut in the middle', () => {
  const name = 'fct_internationalization'
  const view = graphView(chain(name, 'b'), 'model.shop.b', { up: 1, down: 0, capUp: 0, capDown: 0 })
  const rows = text(drawLayered(view, 28).rows)
  const inner = (row: string) => /^│ ([^├│]*?) *[├│]/.exec(row)![1]!
  expect(rows.join('\n')).not.toContain('…')
  expect(inner(rows[1]!) + inner(rows[2]!)).toBe(name)
})


test('drawLayered with an unbounded width draws every level and every name whole', () => {
  const long = 'int_warehouse_credit_attribution_with_cost_rollup_daily'
  const view = graphView(chain('a', 'b', long, 'c', 'd'), `model.shop.${long}`, { up: Infinity, down: Infinity, capUp: Infinity, capDown: Infinity })
  const { rows, hidden } = drawLayered(view, Infinity)
  const out = text(rows)
  expect(hidden).toBe(0)
  expect(rows).toHaveLength(3)
  expect(out.join('\n')).not.toContain('…')
  expect(out[1]).toContain(long)
  for (const name of ['a', 'b', 'c', 'd']) expect(out[1]).toContain(`│ ${name} `)
  const narrow = drawLayered(view, 60)
  expect(narrow.hidden).toBeGreaterThan(0)
})

test('sliceRows cuts a segment at both edges and keeps its style and node', () => {
  const rows: Segment[][] = [[{ text: 'ab' }, { text: 'cdefgh', node: 'n', color: 'warning', bold: true }, { text: 'ij', dim: true }], [{ text: 'xy' }], [{ text: '' }]]
  const cut = sliceRows(rows, 4, 3)
  expect(cut[0]).toEqual([{ text: 'efg', node: 'n', color: 'warning', bold: true }])
  expect(cut[1]).toEqual([{ text: '' }])
  expect(cut[2]).toEqual([{ text: '' }])
  const wide = sliceRows(rows, 1, 8)
  expect(wide[0]!.map(one => one.text)).toEqual(['b', 'cdefgh', 'i'])
  expect(wide[0]!.map(one => one.text.length).reduce((sum, n) => sum + n, 0)).toBe(8)
  expect(wide[0]![2]).toEqual({ text: 'i', dim: true })
})

test('columnOf finds where the focus box starts', () => {
  const view = graphView(chain('a', 'b', 'c'), 'model.shop.b', { up: 1, down: 1, capUp: 0, capDown: 0 })
  const { rows } = drawLayered(view, Infinity)
  const line = text(rows)[1]!
  expect(columnOf(rows, 'model.shop.b')).toBe(line.indexOf('┃') + 1)
  expect(columnOf(rows, 'missing')).toBe(-1)
})

test('drawLayered draws a 500-node lineage with an unbounded width, and the time grows linearly with the number of nodes on a level', { timeoutMs: 120_000 }, async ($, on) => {
  const node = (id: string) => ({ id, name: id, label: null, type: 'model', path: `models/m/${id}.sql`, materialized: null, relation: null, columns: [] })
  // `fan` children of the focus and a fixed chain of 49 below the first: the graph is `fan` + 50 nodes, so 450 gives 500.
  const build = (fan: number) => {
    const big: LineageGraph = { nodes: { f: node('f') }, parents: { f: [] }, children: { f: [] } }
    for (let i = 0; i < fan; i++) {
      big.nodes[`c${i}`] = node(`c${i}`)
      big.parents[`c${i}`] = ['f']
      big.children[`c${i}`] = []
      big.children.f!.push(`c${i}`)
    }
    let prev = 'c0'
    for (let i = 0; i < 49; i++) {
      big.nodes[`d${i}`] = node(`d${i}`)
      big.parents[`d${i}`] = [prev]
      big.children[`d${i}`] = []
      big.children[prev]!.push(`d${i}`)
      prev = `d${i}`
    }
    return big
  }
  const draw = (fan: number) => drawLayered(graphView(build(fan), 'f', { up: Infinity, down: Infinity, capUp: Infinity, capDown: Infinity }), Infinity)
  const started = performance.now()
  const { rows, hidden } = draw(450)
  // A hang guard for the 500-node drawing, far above what it takes.
  expect(performance.now() - started).toBeLessThan(30_000)
  expect(hidden).toBe(0)
  expect(rows).toHaveLength(1799)
  expect(text(rows).join('\n')).toContain('│ d48 ')
  // 250 against 1000 children: the whole graph, chain included, grows 3.5x.
  await scalesLinearly(fan => draw(fan), 250)
})

test('drawLayered rows on a small fork and merge are exactly these', () => {
  const small = buildGraph({
    nodes: {
      'model.shop.a': model('a', [], 'x'),
      'model.shop.b': model('b', [], 'x'),
      'model.shop.mid': model('mid', ['a', 'b'], 'x'),
      'model.shop.f': model('f', ['mid'], 'x'),
      'model.shop.x': model('x', ['f'], 'x'),
      'model.shop.y': model('y', ['f'], 'x'),
      'model.shop.z': model('z', ['x'], 'x'),
    },
    sources: {},
    exposures: {},
  } as any)
  const { rows } = drawLayered(graphView(small, 'model.shop.f', { up: 2, down: 2, capUp: 0, capDown: 0 }), Infinity)
  expect(text(rows)).toEqual([
    '┌───┐                                 ┌───┐',
    '│ a ├───┐                         ┌──▶│ x ├───┐',
    '└───┘   │   ┌─────┐       ┏━━━┓   │   └───┘   │   ┌───┐',
    '        ├──▶│ mid ├──────▶┃ f ┠───┤           └──▶│ z │',
    '┌───┐   │   └─────┘       ┗━━━┛   │   ┌───┐       └───┘',
    '│ b ├───┘                         └──▶│ y │',
    '└───┘                                 └───┘',
  ])
  expect(rows[3]!.some(one => one.dim)).toBe(true)
})

test('a long name is cut on whole characters: no emoji is split by the middle cut or the hard split', () => {
  const emoji = '😀'.repeat(12)
  const cutName = `fct_${emoji}_end`
  const cutView = graphView(chain(cutName, 'b'), `model.shop.${cutName}`, { up: 0, down: 0, capUp: 0, capDown: 0 })
  for (const room of [14, 17, 21]) {
    const joined = text(drawLayered(cutView, room).rows).join('')
    expect(joined).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/)
  }
  const hard = `${'😀'.repeat(10)}${'😀'.repeat(6)}`
  const hardView = graphView(chain(hard, 'b'), 'model.shop.b', { up: 1, down: 0, capUp: 0, capDown: 0 })
  const rows = text(drawLayered(hardView, 28).rows).join('')
  expect(rows).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/)
})

test('a hard split of a name of multi-code-point emoji fits its second line too: no lone surrogate at any width', () => {
  const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
  const name = '👩‍💻'.repeat(3)
  const view = graphView(chain(name, 'b'), `model.shop.${name}`, { up: 0, down: 0, capUp: 0, capDown: 0 })
  for (let width = 8; width <= 24; width++) expect(text(drawLayered(view, width).rows).join('\n')).not.toMatch(lone)
})

test('every line a box name wraps to fits its room and keeps a character whole: a mark stays with its letter, and a long via count is cut', () => {
  const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
  const labels = ['abcdefg_\u0301hijklmn', 'abcdefg_ \u0301hijklmn', 'ab \u0301cd_ef', 'a · via 1000', '👩‍💻'.repeat(3), 'orders_e\u0301te_summary · via 12', 'stg_payments_daily_rollup']
  for (const label of labels) {
    for (let room = 4; room <= 16; room++) {
      for (const line of wrap(label, room)) {
        expect(line.length).toBeLessThanOrEqual(room)
        expect(line).not.toMatch(/^\p{M}/u)
        expect(line).not.toMatch(lone)
      }
    }
  }
})

import { expect, test } from 'claude-code/testing'

import { desktopTable } from './desktop-table'
import { cellFit } from './query-wide'

// Every string in a plain-data element tree, whatever shape the element takes.
const strings = (value: unknown): string[] => (typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [])
const ui = { Box: (props: any) => ({ box: props }), Text: (props: any) => ({ text: props }) }

test('an emoji cell cut to 3 cells keeps whole clusters and no lone ZWJ', () => {
  const cell = '👩‍💻👩‍💻👩‍💻'
  const out = desktopTable(ui, { key: 't', headers: ['name'], rows: [[cell]], max: 3 })
  const cut = cellFit(cell, 3)
  expect(cut).toBe('👩‍💻…')
  expect(strings(out)).toContain('👩‍💻…')
  expect(strings(out)).toContain(cut)
  expect(strings(out).some(s => s.endsWith('‍'))).toBe(false)
  expect(strings(out).some(s => s.includes('👩‍') && !s.includes('👩‍💻'))).toBe(false)
})

test('an ASCII cell cut to 5 cells ends with …', () => {
  const out = desktopTable(ui, { key: 't', headers: ['name'], rows: [['abcdefgh']], max: 5 })
  expect(strings(out)).toContain('abcd…')
})

// The widths of the header row's boxes, and the text of every cell, from the element tree.
const headerBoxes = (out: any) => out.box.children[0].box.children.map((one: any) => one.box)
const rowBoxes = (out: any, r: number) => out.box.children[1 + r].box.children.map((one: any) => one.box)
const cellsOf = (out: any, r: number) => rowBoxes(out, r).map((one: any) => one.children[0].text.children[0])

test('a short table keeps every cell whole, each column as wide as its longest cell or header', () => {
  const out: any = desktopTable(ui, { key: 't', headers: ['id', 'name'], rows: [['1', 'Ada'], ['22', 'Grace Hopper']] })
  expect(headerBoxes(out).map((one: any) => one.width)).toEqual([2, 12])
  expect(rowBoxes(out, 0).map((one: any) => one.width)).toEqual([2, 12])
  expect(cellsOf(out, 0)).toEqual(['1', 'Ada'])
  expect(cellsOf(out, 1)).toEqual(['22', 'Grace Hopper'])
  expect(out.box.overflowX).toBe('scroll')
  expect(out.box.mono).toBeUndefined()
})

test('a wide table cuts a long cell at the default 40 cells, or at the column\'s own cap', () => {
  const long = 'x'.repeat(60)
  const out: any = desktopTable(ui, { key: 't', headers: ['a', 'b'], rows: [[long, long]], max: [10] })
  expect(headerBoxes(out).map((one: any) => one.width)).toEqual([10, 40])
  expect(cellsOf(out, 0)).toEqual([`${'x'.repeat(9)}…`, `${'x'.repeat(39)}…`])
})

test('a wide header sets the width, and wide characters count as two cells', () => {
  const out: any = desktopTable(ui, { key: 't', headers: ['名前名前', 'n'], rows: [['a', '漢字']] })
  expect(headerBoxes(out).map((one: any) => one.width)).toEqual([8, 4])
})

test('right-aligned columns and the code face are set on the boxes', () => {
  const out: any = desktopTable(ui, { key: 't', headers: ['n', 'v'], rows: [['1', '2']], right: [false, true], mono: true })
  expect(out.box.mono).toBe(true)
  expect(headerBoxes(out).map((one: any) => one.justifyContent)).toEqual([undefined, 'flex-end'])
  expect(rowBoxes(out, 0).map((one: any) => one.justifyContent)).toEqual([undefined, 'flex-end'])
})

test('an element cell is drawn as it is, and its column is wider by the button chrome', () => {
  const node = { button: true }
  const out: any = desktopTable(ui, { key: 't', headers: ['name', 'go'], rows: [['a', { node, text: 'Open' }]] })
  expect(headerBoxes(out).map((one: any) => one.width)).toEqual([4, 8])
  expect(rowBoxes(out, 0)[1].children[0]).toBe(node)
})

test('a row with fewer cells than headers draws an empty cell', () => {
  const out: any = desktopTable(ui, { key: 't', headers: ['a', 'b'], rows: [['x']] })
  expect(cellsOf(out, 0)).toEqual(['x', ''])
})

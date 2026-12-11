import { expect, test } from 'claude-code/testing'

import { cellText, columnWidths } from './dbt-mods-core'
import { cellWidth } from './sql-graph-view'
import { cellFit, cells, clampOffset, columnsLabel, drawRow, lastOffset, recordLines, scrollsByColumn, visibleColumns, wideWidths } from './query-wide'

const wide = (n: number, value = 'v') => ({
  columns: Array.from({ length: n }, (_, i) => `column_${i + 1}`),
  rows: [Array.from({ length: n }, (_, i) => `${value}${i + 1}`), Array.from({ length: n }, (_, i) => `${value}${i + 1}b`)],
})

test('3 columns fit at 80 and 160, 12 six-wide columns fit only at 160; 50 fit at neither', () => {
  const narrow = (n: number) => ({ columns: Array.from({ length: n }, (_, i) => `c${i}`), rows: [Array.from({ length: n }, () => 'x')] })
  for (const room of [80, 160]) {
    expect(scrollsByColumn(narrow(3), room)).toBe(false)
    expect(scrollsByColumn(narrow(12), room)).toBe(room === 80)
    expect(scrollsByColumn(wide(3), room)).toBe(false)
    expect(scrollsByColumn(wide(50), room)).toBe(true)
  }
  expect(scrollsByColumn(wide(12), 80)).toBe(true)
  expect(scrollsByColumn(wide(12), 160)).toBe(false)
})

test('a column is never narrower than 6 or wider than 24', () => {
  const result = { columns: ['a', 'a_very_long_column_name_indeed_yes', 'mid_col'], rows: [['x', 'y'.repeat(80), 'z']] }
  expect(wideWidths(result)).toEqual([6, 24, 7])
})

test('at 80 the first column stays and the rest start where the offset says, never past the end', () => {
  const widths = wideWidths(wide(50))
  expect(visibleColumns(widths, 80, 1)).toEqual([0, 1, 2, 3, 4, 5, 6])
  expect(visibleColumns(widths, 80, 10)).toEqual([0, 10, 11, 12, 13, 14, 15])
  expect(visibleColumns(widths, 80, 0)[1]).toBe(1)
  const last = lastOffset(widths, 80)
  expect(visibleColumns(widths, 80, 999).at(-1)).toBe(49)
  expect(visibleColumns(widths, 80, last).at(-1)).toBe(49)
  expect(clampOffset(999, widths, 80)).toBe(last)
  expect(clampOffset(-5, widths, 80)).toBe(1)
  expect(visibleColumns(widths, 80, last - 1).at(-1)).toBeLessThan(49)
})

test('at 160 more columns show, and a pane narrower than one column still shows the first and one more', () => {
  const widths = wideWidths(wide(50))
  expect(visibleColumns(widths, 160, 1).length).toBeGreaterThan(visibleColumns(widths, 80, 1).length)
  expect(visibleColumns(widths, 5, 1)).toEqual([0, 1])
})

test('the header says which columns are shown', () => {
  expect(columnsLabel([0, 1, 2, 3, 4, 5, 6, 7], 50)).toBe('columns 1–8 of 50')
  expect(columnsLabel([0, 10, 11, 12], 50)).toBe('columns 1, 11–13 of 50')
  expect(columnsLabel([0, 49], 50)).toBe('columns 1, 50 of 50')
})

test('a long value or header is cut with … and a row is as wide as its columns, never wrapped', () => {
  const widths = [6, 8]
  const line = drawRow(['id', 'x'.repeat(40)], widths, [0, 1])
  expect(line).toBe(`id     │ ${'x'.repeat(7)}…`)
  expect(line.includes('\n')).toBe(false)
  expect(drawRow(['a_long_header', 'b'], [6, 6], [0, 1])).toBe('a_lon… │ b     ')
})

test('the record view is one `column · value` line per column, values cut to the width', () => {
  const result = { columns: ['id', 'name', 'notes'], rows: [[1, 'ann', 'z'.repeat(100)], [2, 'bob', null]] }
  expect(recordLines(result, 0, 40)).toEqual(['id    · 1', 'name  · ann', `notes · ${'z'.repeat(31)}…`])
  expect(recordLines(result, 1, 40)[2]).toBe('notes · NULL')
  expect(recordLines(wide(50), 0, 60)).toHaveLength(50)
})

test('widths count terminal cells: wide characters take two and are cut on a character, never inside one', () => {
  expect(cells('漢漢漢')).toBe(6)
  expect(cells('a😀b')).toBe(4)
  expect(cellFit('漢漢漢漢漢漢', 6)).toBe('漢漢…')
  expect(cells(cellFit('漢漢漢漢漢漢', 6, true))).toBe(6)
  expect(cellFit('a😀😀😀', 4)).toBe('a😀…')
  const result = { columns: Array.from({ length: 12 }, (_, i) => `c${i}`), rows: [Array.from({ length: 12 }, () => '漢漢漢漢漢漢')] }
  expect(wideWidths(result)[0]).toBe(12)
  const shown = visibleColumns(wideWidths(result), 80, lastOffset(wideWidths(result), 80))
  expect(shown.at(-1)).toBe(11)
  expect(cells(drawRow(result.rows[0]!, wideWidths(result), shown))).toBeLessThanOrEqual(80)
})

test('the record view keeps its separator and some value in a narrow pane', () => {
  const result = { columns: ['a_column_name_of_twenty_four'], rows: [['value']] }
  const line = recordLines(result, 0, 20)[0]!
  expect(cells(line)).toBeLessThanOrEqual(20)
  expect(line).toMatch(/ · value$/)
})

test('an emoji sequence is one two-cell character, and is never cut inside', () => {
  expect(cells('❤️')).toBe(2)
  expect(cells('👩‍💻')).toBe(2)
  expect(cells('👍🏽')).toBe(2)
  expect(cellFit('😀'.repeat(13), 24)).toBe(`${'😀'.repeat(11)}…`)
  const row = drawRow(['👩‍💻', 'x'], [6, 6], [0, 1])
  expect(cells(row)).toBe(6 + 3 + 6)
})

test('in a pane that holds under two columns at 24, the pinned column and one scrolling column still both fit', () => {
  const result = { columns: ['a', 'b', 'c'], rows: [['x'.repeat(30), 'y'.repeat(30), 'z'.repeat(30)]] }
  const widths = wideWidths(result, 24)
  const shown = visibleColumns(widths, 24, lastOffset(widths, 24))
  expect(shown).toEqual([0, 2])
  expect(cells(drawRow(result.rows[0]!, widths, shown))).toBeLessThanOrEqual(24)
})

test('a flag is two cells', () => {
  expect(cells('🇺🇸')).toBe(2)
})

test('a symbol drawn two cells wide is two cells, and the table and the SQL pane count every text the same', () => {
  expect(cells('⌚')).toBe(2)
  expect(cells('a\u1ab0')).toBe(1)
  expect(cells('a\u20d0')).toBe(1)
  expect(cells('🏽')).toBe(2)
  expect(cells('\u{1f004}')).toBe(2)
  expect(cells(cellFit('⌚'.repeat(24), 24))).toBeLessThanOrEqual(24)
  for (const text of ['⌚⌛ok', 'e\u0301x', 'a\u1dc0', '漢字', '❤️', '👩‍💻', '🇫🇷', '👍🏽', '\u{1f004}', 'plain']) expect(cells(text)).toBe(cellWidth(text))
})

test('cellText and columnWidths count terminal cells, not UTF-16 units', () => {
  expect(cellText('漢字漢字漢字', 5)).toBe('漢字…')
  expect(cells(cellText('漢字漢字漢字', 5))).toBeLessThanOrEqual(5)
  expect(cellText('👩‍💻👩‍💻👩‍💻', 3)).toBe('👩‍💻…')
  expect(cellText('abcdefgh', 5)).toBe('abcd…')
  expect(cellText(null, 10)).toBe('NULL')
  expect(cellText('a\n  b', 10)).toBe('a b')
  // Four CJK characters are 8 cells (not 4 units), so the column is 8 wide.
  expect(columnWidths({ columns: ['id', 'name'], rows: [['1', '漢字漢字']] }, 100)).toEqual([3, 8])
  // A CJK header counts in cells too.
  expect(columnWidths({ columns: ['名前名前', 'b'], rows: [['x', 'y']] }, 100)).toEqual([8, 3])
})

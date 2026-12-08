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

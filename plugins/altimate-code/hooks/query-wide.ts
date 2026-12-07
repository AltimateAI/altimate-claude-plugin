const flat = (value: unknown) => (value === null || value === undefined ? 'NULL' : typeof value === 'object' ? JSON.stringify(value) : String(value)).replace(/\s+/g, ' ')

/** Terminal cells a character takes: 2 for CJK, full-width forms and emoji, 0 for combining marks and joiners. */
function charCells(code: number): number {
  if (code === 0x200d || (code >= 0x300 && code <= 0x36f) || (code >= 0xfe00 && code <= 0xfe0f) || (code >= 0x1f3fb && code <= 0x1f3ff)) return 0
  if ((code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f300 && code <= 0x1faff) || (code >= 0x20000 && code <= 0x3fffd)) return 2
  return 1
}
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
/** The characters a person sees: an emoji sequence or a letter with its marks is one. */
const clusters = (text: string) => [...segmenter.segment(text)].map(one => one.segment)
function clusterCells(cluster: string): number {
  // A variation selector asks for the emoji form, which is two cells; otherwise the widest part sets it.
  if (cluster.includes('\ufe0f')) return 2
  // A flag is two regional indicators.
  if (/^[\u{1f1e6}-\u{1f1ff}]{2}$/u.test(cluster)) return 2
  return Math.max(...[...cluster].map(ch => charCells(ch.codePointAt(0)!)))
}
export const cells = (text: string) => clusters(text).reduce((sum, one) => sum + clusterCells(one), 0)

/** A value on one line, cut to `width` terminal cells with …, and padded to it when `pad` is set. */
export function cellFit(value: unknown, width: number, pad = false): string {
  const text = flat(value)
  let out = text
  if (cells(text) > width) {
    out = ''
    let used = 0
    for (const ch of clusters(text)) {
      const w = clusterCells(ch)
      if (used + w > Math.max(0, width - 1)) break
      out += ch
      used += w
    }
    out += '…'
  }
  return pad ? out + ' '.repeat(Math.max(0, width - cells(out))) : out
}

export const WIDE_MIN = 6
export const WIDE_MAX = 24
const GAP = 3

type Shape = { columns: string[]; rows: unknown[][] }

/** One column's readable width: its header or widest value, no narrower than 6 and no wider than 24. */
export function wideWidths(result: Shape, room = Infinity): number[] {
  // A pane that cannot hold two columns at 24 narrows them, so the pinned column and one scrolling column always fit.
  const cap = Math.max(1, Math.min(WIDE_MAX, Math.floor((room - GAP) / 2)))
  return result.columns.map((name, i) => {
    const longest = Math.max(cells(name), ...result.rows.slice(0, 50).map(row => cells(flat(row[i]))))
    return Math.min(cap, Math.max(Math.min(WIDE_MIN, cap), longest))
  })
}

const span = (widths: number[], from: number, to: number) => {
  let used = 0
  for (let i = from; i < to; i++) used += widths[i]! + (i > from ? GAP : 0)
  return used
}

/** The table is scrolled by column when its columns at a readable width do not all fit; otherwise it is drawn as it always was. */
export function scrollsByColumn(result: Shape, room: number): boolean {
  const widths = wideWidths(result)
  return widths.length > 1 && span(widths, 0, widths.length) > room
}

/** The first scrolling column that still shows the last column in full: the scroll never goes past it. */
export function lastOffset(widths: number[], room: number): number {
  let from = widths.length - 1
  while (from > 1 && widths[0]! + GAP + span(widths, from - 1, widths.length) <= room) from--
  return Math.max(1, from)
}

export const clampOffset = (offset: number, widths: number[], room: number) => Math.min(Math.max(1, offset), lastOffset(widths, room))

/** The columns drawn: the pinned first one, then those from `offset` on while they fit. */
export function visibleColumns(widths: number[], room: number, offset: number): number[] {
  const shown = [0]
  let used = widths[0]!
  for (let i = clampOffset(offset, widths, room); i < widths.length; i++) {
    if (shown.length > 1 && used + GAP + widths[i]! > room) break
    used += GAP + widths[i]!
    shown.push(i)
  }
  return shown
}

/** "columns 1–8 of 50", or "columns 1, 5–11 of 50" once scrolled. */
export function columnsLabel(shown: number[], total: number): string {
  const rest = shown.slice(1)
  if (!rest.length) return `columns 1 of ${total}`
  const range = rest.length === 1 ? `${rest[0]! + 1}` : `${rest[0]! + 1}–${rest.at(-1)! + 1}`
  return rest[0] === 1 ? `columns 1–${rest.at(-1)! + 1} of ${total}` : `columns 1, ${range} of ${total}`
}

/** The cells of a row for the columns shown, each cut to its width with … and padded, never wrapped. */
export function drawRow(values: unknown[], widths: number[], shown: number[]): string {
  return shown.map(i => cellFit(values[i], widths[i]!, true)).join(' │ ')
}

/** The record view: one `column · value` line per column, the value cut to what is left of the width. */
export function recordLines(result: Shape, row: number, room: number): string[] {
  const names = Math.max(1, Math.min(WIDE_MAX, Math.max(...result.columns.map(name => cells(name))), Math.max(1, room >= 14 ? room - 3 - 8 : Math.floor((room - 3) / 2))))
  const values = result.rows[row] ?? []
  return result.columns.map((name, i) => `${cellFit(name, names, true)} · ${cellFit(values[i], Math.max(1, room - names - 3))}`)
}

/** Rows drawn at once in the terminal table; the window follows the selected row. */
export const ROW_WINDOW = 20
/** The two cells at the left of every row: the selected row carries the mark. */
export const SELECT_GUTTER = 2
export const SELECT_MARK = '▸ '
/** The first row drawn: the selected row stays inside the window, centred once the table is longer than it. */
export const rowWindowTop = (picked: number, total: number) => Math.max(0, Math.min(picked - Math.floor(ROW_WINDOW / 2), total - ROW_WINDOW))

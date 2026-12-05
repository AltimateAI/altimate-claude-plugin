import { cellText } from './dbt-mods-core'

export const WIDE_MIN = 6
export const WIDE_MAX = 24
const GAP = 3

type Shape = { columns: string[]; rows: unknown[][] }

/** One column's readable width: its header or widest value, no narrower than 6 and no wider than 24. */
export function wideWidths(result: Shape): number[] {
  return result.columns.map((name, i) => {
    const longest = Math.max(name.length, ...result.rows.slice(0, 50).map(row => cellText(row[i], 200).length))
    return Math.min(WIDE_MAX, Math.max(WIDE_MIN, longest))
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
export function drawRow(values: string[], widths: number[], shown: number[]): string {
  return shown.map(i => cellText(values[i], widths[i]!).padEnd(widths[i]!)).join(' │ ')
}

/** The record view: one `column · value` line per column, the value cut to what is left of the width. */
export function recordLines(result: Shape, row: number, room: number): string[] {
  const names = Math.min(WIDE_MAX, Math.max(...result.columns.map(name => name.length)))
  const values = result.rows[row] ?? []
  return result.columns.map((name, i) => `${cellText(name, names).padEnd(names)} · ${cellText(values[i], Math.max(1, room - names - 3))}`)
}

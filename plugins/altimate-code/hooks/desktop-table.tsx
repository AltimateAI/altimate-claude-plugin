type Ui = { Box: any; Text: any }

/** A cell is plain text, or an element (a Button) with the text it stands for, which sets the column's width. */
export type Cell = string | { node: unknown; text: string }

const MAX_CELL = 40
const BUTTON_CHROME = 4

const textOf = (cell: Cell) => (typeof cell === 'string' ? cell : cell.text)
const cut = (text: string, width: number) => (text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text)

/**
 * A table for the desktop app, whose text is proportional: it is drawn on the monospaced cell so the columns stay
 * lined up, and scrolls sideways when wider than the pane. A bold header and a rule are always drawn.
 */
export function desktopTable(ui: Ui, table: { key: string; headers: string[]; rows: Cell[][]; max?: number | number[] }) {
  const { Box, Text } = ui
  const { key, headers, rows } = table
  const widths = headers.map((header, i) => {
    const cap = Array.isArray(table.max) ? (table.max[i] ?? MAX_CELL) : (table.max ?? MAX_CELL)
    const room = Math.max(1, Math.min(cap, Math.max(header.length, ...rows.map(row => textOf(row[i] ?? '').length))))
    // A button's chrome is wider than its label.
    return rows.some(row => typeof row[i] === 'object') ? room + BUTTON_CHROME : room
  })
  const total = widths.reduce((sum, one) => sum + one, 0) + 2 * Math.max(0, widths.length - 1)
  return (
    <Box key={key} mono overflowX="scroll" flexDirection="column">
      <Box flexDirection="row" columnGap={2}>
        {headers.map((header, i) => (
          <Box key={`${key}-h-${i}`} width={widths[i]}>
            <Text bold>{cut(header, widths[i]!)}</Text>
          </Box>
        ))}
      </Box>
      <Text dimColor>{'-'.repeat(total)}</Text>
      {rows.map((row, r) => (
        <Box key={`${key}-r-${r}`} flexDirection="row" columnGap={2}>
          {widths.map((width, i) => {
            const cell = row[i] ?? ''
            return (
              <Box key={`${key}-r-${r}-${i}`} width={width}>
                {typeof cell === 'string' ? <Text>{cut(cell, width)}</Text> : cell.node}
              </Box>
            )
          })}
        </Box>
      ))}
    </Box>
  ) as any
}

type Ui = { Box: any; Text: any }

/** A cell is plain text, or an element (a Button) with the text it stands for, which sets the column's width. */
export type Cell = string | { node: unknown; text: string }

const MAX_CELL = 40
const BUTTON_CHROME = 4

const textOf = (cell: Cell) => (typeof cell === 'string' ? cell : cell.text)
const cut = (text: string, width: number) => (text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text)

/**
 * A table for an app surface: each column a fixed-width cell, so rows line up in the app's proportional font, a
 * dim bold header row that is always drawn, cells cut with … rather than wrapped, and a sideways scroll when the
 * table is wider than the pane. `right` sets the columns drawn flush right, for numbers. `mono` draws the cells in the code face, for data such as query results.
 */
export function desktopTable(ui: Ui, table: { key: string; headers: string[]; rows: Cell[][]; max?: number | number[]; mono?: boolean; right?: boolean[] }) {
  const { Box, Text } = ui
  const { key, headers, rows } = table
  const widths = headers.map((header, i) => {
    const cap = Array.isArray(table.max) ? (table.max[i] ?? MAX_CELL) : (table.max ?? MAX_CELL)
    const room = Math.max(1, Math.min(cap, Math.max(header.length, ...rows.map(row => textOf(row[i] ?? '').length))))
    // A button's chrome is wider than its label.
    return rows.some(row => typeof row[i] === 'object') ? room + BUTTON_CHROME : room
  })
  return (
    <Box key={key} mono={table.mono || undefined} overflowX="scroll" flexDirection="column" rowGap={0}>
      <Box flexDirection="row" columnGap={2}>
        {headers.map((header, i) => (
          <Box key={`${key}-h-${i}`} width={widths[i]} justifyContent={table.right?.[i] ? 'flex-end' : undefined}>
            <Text size="footnote" weight="bold" dimColor wrap="truncate-end">
              {header}
            </Text>
          </Box>
        ))}
      </Box>
      {rows.map((row, r) => (
        <Box key={`${key}-r-${r}`} flexDirection="row" columnGap={2} alignItems="center">
          {widths.map((width, i) => {
            const cell = row[i] ?? ''
            return (
              <Box key={`${key}-r-${r}-${i}`} width={width} justifyContent={table.right?.[i] ? 'flex-end' : undefined}>
                {typeof cell === 'string' ? <Text wrap="truncate-end">{cut(cell, width)}</Text> : cell.node}
              </Box>
            )
          })}
        </Box>
      ))}
    </Box>
  ) as any
}

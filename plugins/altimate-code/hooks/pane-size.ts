// The size a pane that draws wide content (query results, lineage) asks for when it opens. Claude Code seats
// a pane itself (docked beside a fullscreen transcript, else above the prompt), so a size is only the
// `columns` (dock) and `rows` (inline) requested; the terminal and the person's own drag decide the rest.

/** What a pane keeps of its own: the rows it asks for inline by default. Its width is the dock's, whatever the terminal. */
export type PaneSpec = { rows: number }

// The most a dock takes of the terminal, the least a request can name, and a width no terminal's 45% reaches.
const DOCK_CAP = 0.45
const DOCK_FLOOR = 24
const WIDEST = 240
// The terminal's width as the last terminal drawing or command saw it; null until one has.
let terminalColumns: number | null = null

/** Records the terminal's width, read from a terminal drawing's viewport or a command's presentation. */
export const noteTerminal = (columns: number | undefined) => {
  if (typeof columns === 'number' && columns > 0) terminalColumns = columns
}

/** A new session has not seen a terminal yet. */
export const forgetTerminal = () => {
  terminalColumns = null
}

/**
 * The terminal's width as a pane's drawing knows it. A viewport's columns are the conversation's: the whole
 * terminal only while the pane is inline; docked, they are what the dock leaves the transcript, so that width
 * says nothing of the terminal and must not set the next dock's size.
 */
export const paneTerminalColumns = (e: { surface?: string; viewport?: { columns: number }; props?: unknown }): number | undefined =>
  e.surface === 'terminal' && (e.props as { placement?: string } | undefined)?.placement === 'inline' ? e.viewport?.columns : undefined

/**
 * What a pane asks for when it opens: the widest dock (the 45% the surface allows, or, before the width is
 * known, a request wide enough that the surface caps it to the same), so it does not change when the width
 * becomes known, and the pane's own rows.
 */
export function paneRequest(spec: PaneSpec): { columns: number; rows: number } {
  const columns = terminalColumns ? Math.max(DOCK_FLOOR, Math.floor(terminalColumns * DOCK_CAP)) : WIDEST
  return { columns, rows: spec.rows }
}

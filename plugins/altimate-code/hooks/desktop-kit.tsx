// The shared shape of a pane in an app surface (Claude Desktop and the other non-terminal clients): a header with
// the pane's title, its state and its actions, then titled sections, notices with their action, and designed
// empty states. The terminal keeps each pane's own layout.

type Ui = { Box: any; Text: any }
export type Tone = 'success' | 'warning' | 'error' | 'neutral'

/** Whether a render is for an app (proportional text, native controls) rather than the terminal. */
export const isApp = (e: { surface?: string | null }) => !!e.surface && e.surface !== 'terminal'

const toneColor = (tone: Tone | undefined) => (tone === 'success' ? 'success' : tone === 'warning' ? 'warning' : tone === 'error' ? 'error' : undefined)

/**
 * Title, then a state line, then a one-line explanation, with the pane's actions on the title's row: the primary
 * action first (a Button with variant="primary"), secondary ones after it.
 */
export function paneHeader(
  ui: Ui,
  header: { key: string; title: string; subtitle?: string; status?: { text: string; tone?: Tone }; note?: string; actions?: unknown[] },
) {
  const { Box, Text } = ui
  const actions = (header.actions ?? []).filter(Boolean)
  return (
    <Box key={header.key} flexDirection="column" rowGap={0} marginBottom={1}>
      <Box flexDirection="row" justifyContent="space-between" alignItems="center" columnGap={2} flexWrap="wrap">
        <Text size="heading" weight="bold">
          {header.title}
        </Text>
        {actions.length > 0 && (
          <Box flexDirection="row" columnGap={1} flexWrap="wrap">
            {actions}
          </Box>
        )}
      </Box>
      {header.subtitle && <Text dimColor>{header.subtitle}</Text>}
      {header.status && <Text color={toneColor(header.status.tone)}>{header.status.text}</Text>}
      {header.note && <Text dimColor>{header.note}</Text>}
    </Box>
  ) as any
}

/** A titled group: a small bold caption with an optional count, then its content. */
export function section(ui: Ui, group: { key: string; title: string; count?: number; children: unknown }) {
  const { Box, Text } = ui
  return (
    <Box key={group.key} flexDirection="column" marginTop={1}>
      <Text size="footnote" weight="bold" dimColor>
        {group.title.toUpperCase()}
        {group.count !== undefined ? ` · ${group.count}` : ''}
      </Text>
      {group.children as any}
    </Box>
  ) as any
}

/** One short line saying what is wrong or worth knowing, and the Button that deals with it. */
export function notice(ui: Ui, note: { key: string; tone?: Tone; text: string; action?: unknown }) {
  const { Box, Text } = ui
  return (
    <Box key={note.key} flexDirection="row" alignItems="center" columnGap={2} flexWrap="wrap">
      <Text color={toneColor(note.tone ?? 'warning')}>{note.text}</Text>
      {note.action as any}
    </Box>
  ) as any
}

/** What a pane shows with nothing to show: what is missing, how it gets filled, and the action that fills it. */
export function emptyState(ui: Ui, empty: { key: string; title: string; body?: string; action?: unknown }) {
  const { Box, Text } = ui
  return (
    <Box key={empty.key} flexDirection="column" rowGap={0} marginTop={1}>
      <Text weight="bold">{empty.title}</Text>
      {empty.body && <Text dimColor>{empty.body}</Text>}
      {empty.action && <Box marginTop={1}>{empty.action as any}</Box>}
    </Box>
  ) as any
}

/** Label: value pairs on one wrapped line, for a pane's summary facts. */
export function facts(ui: Ui, list: { key: string; items: Array<{ label: string; value: string; tone?: Tone } | false | null | undefined> }) {
  const { Box, Text } = ui
  const items = list.items.filter(Boolean) as Array<{ label: string; value: string; tone?: Tone }>
  return (
    <Box key={list.key} flexDirection="row" columnGap={3} flexWrap="wrap">
      {items.map((item, i) => (
        <Text key={`${list.key}-${i}`}>
          <Text dimColor>{item.label} </Text>
          <Text color={toneColor(item.tone)}>{item.value}</Text>
        </Text>
      ))}
    </Box>
  ) as any
}

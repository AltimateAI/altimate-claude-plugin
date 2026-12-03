import type { EngineInterface } from 'claude-code'

/**
 * A routine trace line: in the transcript for a terminal, in the debug log when the session draws only in an app
 * (where each one would be a row of the conversation). Warnings the person must act on do not go through here.
 */
export async function traceLog($: EngineInterface, text: string) {
  const surfaces = await $.session.surfaces().catch(() => [] as readonly string[])
  if (surfaces.length > 0 && !surfaces.includes('terminal')) $.ui.log(text, { to: 'debug' })
  else $.ui.log(text)
}

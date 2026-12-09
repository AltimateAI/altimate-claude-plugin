import type { EngineInterface } from 'claude-code'

/** A routine trace line: always the debug log, never a row of the conversation. Warnings the person must act on do not go through here. */
export async function traceLog($: EngineInterface, text: string) {
  $.ui.log(text, { to: 'debug' })
}

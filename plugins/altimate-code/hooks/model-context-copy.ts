// The one-line toast shown when Claude is given a model's context: the terminal's line, and the shorter one an app shows.

export type ModelContextToast = {
  name: string
  materialized: string | null
  columns: number
  tests: number
  upstreamDepth: number
  downstreamDepth: number
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** The toast for a model's context: a terminal line with depth words, and a shorter one in plain words for an app. */
export function modelContextToastText(view: ModelContextToast, app: boolean): string {
  if (!app) {
    // The columns schema.yml lists, not the columns the model returns: said so, so a short list never reads as the model's.
    const levels = (n: number, side: string) => (n === 0 ? `none ${side}` : `${count(n, 'level')} ${side}`)
    return `◆ model context · ${view.name}: ${view.materialized ?? 'model'} · ${count(view.columns, 'column')} in schema.yml · ${count(view.tests, 'test')} · ${levels(view.upstreamDepth, 'up')}, ${levels(view.downstreamDepth, 'down')}`
  }
  const upstream = view.upstreamDepth === 0 ? 'no upstream models' : `${count(view.upstreamDepth, 'level')} upstream`
  return `◆ ${view.name}: ${view.materialized ?? 'model'} · ${count(view.columns, 'column')} in schema.yml · ${count(view.tests, 'test')} · ${upstream}`
}

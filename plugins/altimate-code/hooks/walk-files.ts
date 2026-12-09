// One breadth-first walk of project folders, for the readers that look for files under a few folders and must stop
// after a fixed number of entries: each caller says what uses up its budget and which folders it does not enter.
import type { EngineInterface } from 'claude-code'

export type WalkOptions = {
  /** How many entries the walk may count in all. */
  budget: number
  /** Whether an entry uses up the budget; every entry does unless this says otherwise. */
  counts?: (entry: { name: string; kind: string }) => boolean
  /** Whether a folder, by name, is left unentered (it still uses up the budget when it counts). */
  skipDir?: (name: string) => boolean
}

/** The files under the absolute `folders`, folder by folder, as paths. A folder that cannot be listed holds nothing. */
export async function walkFiles($: EngineInterface, folders: string[], { budget, counts = () => true, skipDir = () => false }: WalkOptions): Promise<string[]> {
  const found: string[] = []
  const queue = [...folders]
  let left = budget
  while (queue.length > 0 && left > 0) {
    const dir = queue.shift()!
    for (const entry of await $.fs.list(dir).catch(() => [])) {
      if (!counts(entry)) continue
      if (--left < 0) break
      const path = `${dir}/${entry.name}`
      if (entry.kind !== 'dir') found.push(path)
      else if (!skipDir(entry.name)) queue.push(path)
    }
  }
  return found
}

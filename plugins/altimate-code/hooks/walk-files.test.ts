import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import { walkFiles } from './integrations'

type Listing = Record<string, { name: string; kind: 'file' | 'dir' }[]>

/** An engine whose folders list as `tree` (a folder not in it cannot be listed). */
const over = (tree: Listing) =>
  ({
    fs: {
      list: async (path: string) => {
        if (!(path in tree)) throw new Error('ENOENT')
        return tree[path]
      },
    },
  }) as unknown as EngineInterface

const file = (name: string) => ({ name, kind: 'file' as const })
const dir = (name: string) => ({ name, kind: 'dir' as const })

test('files are found folder by folder, a folder that cannot be listed holds nothing', async () => {
  const $ = over({ '/p/a': [file('x.sql'), dir('deep')], '/p/a/deep': [file('y.sql')], '/p/c': [file('z.sql')] })
  expect(await walkFiles($, ['/p/a', '/p/missing', '/p/c'], { budget: 100 })).toEqual(['/p/a/x.sql', '/p/c/z.sql', '/p/a/deep/y.sql'])
})

test('every entry counts against the budget unless the caller says which do', async () => {
  const $ = over({ '/p': [file('a'), file('b'), dir('d'), file('c')], '/p/d': [file('e')] })
  expect(await walkFiles($, ['/p'], { budget: 3 })).toEqual(['/p/a', '/p/b'])
  expect(await walkFiles($, ['/p'], { budget: 3, counts: entry => entry.name !== 'a' && entry.name !== 'b' })).toEqual(['/p/c', '/p/d/e'])
})

test('a folder the caller skips is counted but not entered', async () => {
  const $ = over({ '/p': [dir('target'), dir('models')], '/p/target': [file('manifest.json')], '/p/models': [file('m.sql')] })
  expect(await walkFiles($, ['/p'], { budget: 10, skipDir: name => name === 'target' })).toEqual(['/p/models/m.sql'])
  expect(await walkFiles($, ['/p'], { budget: 1, skipDir: name => name === 'target' })).toEqual([])
})

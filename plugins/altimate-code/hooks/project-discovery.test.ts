import { expect, test } from 'claude-code/testing'

import { forgetProjects, projectsBelow } from './integrations'

/** An engine whose only files are `files`: folders are every parent of a file. */
function tree(files: string[]) {
  const dirs = new Set(files.flatMap(path => path.split('/').slice(1, -1).map((_, i, all) => `/${all.slice(0, i + 1).join('/')}`)))
  const fs = {
    exists: async (path: string) => files.includes(path) || dirs.has(path),
    list: async (path: string) => {
      const below = [...files, ...dirs].filter(one => one.startsWith(`${path}/`)).map(one => one.slice(path.length + 1))
      return [...new Set(below.map(one => one.split('/')[0]!))].map(name => ({ name, kind: dirs.has(`${path}/${name}`) ? 'dir' : 'file' }))
    },
  }
  return { fs } as any
}

test('a shallow walk of a folder does not answer a deeper walk of it, nor the other way round', async () => {
  forgetProjects()
  const $ = tree(['/p/sub/a/b/c/dbt_project.yml', '/p/sub/a/b/c/models/orders.sql'])

  expect(await projectsBelow($, '/p/sub', 2)).toEqual([])
  expect(await projectsBelow($, '/p/sub', 4)).toEqual(['/p/sub/a/b/c'])

  forgetProjects()
  expect(await projectsBelow($, '/p/sub', 4)).toEqual(['/p/sub/a/b/c'])
  expect(await projectsBelow($, '/p/sub', 2)).toEqual([])
  expect(await projectsBelow($, '/p/sub')).toEqual(['/p/sub/a/b/c'])
  forgetProjects()
})

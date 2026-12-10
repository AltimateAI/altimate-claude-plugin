import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { resolveModelFile } from './integrations'

/** A session folder /repo whose file system holds only `present`; every call that looks around for projects is counted. */
function session(present: string[]) {
  const looked: string[] = []
  const engine = {
    session: { cwd: async () => (looked.push('cwd'), '/repo'), root: async () => (looked.push('root'), '/repo') },
    fs: {
      exists: async (path: string) => present.includes(path),
      list: async (path: string) => (looked.push(`list:${path}`), []),
      read: async (path: string) => (looked.push(`read:${path}`), ''),
      stat: async () => {
        throw new Error('ENOENT')
      },
    },
  } as unknown as EngineInterface
  return { engine, looked }
}

test('an absolute path that is there is the model file without looking for a project', async () => {
  const { engine, looked } = session(['/repo/models/orders.sql'])
  expect(await resolveModelFile(engine, 'orders', '/repo/models/orders.sql')).toBe('/repo/models/orders.sql')
  expect(looked).toEqual([])
})

test('an explicit absolute .sql path that is there is returned without looking for a project', async () => {
  const { engine, looked } = session(['/repo/models/orders.sql'])
  expect(await resolveModelFile(engine, '/repo/models/orders.sql')).toBe('/repo/models/orders.sql')
  expect(looked).toEqual([])
})

test('an absolute path that is not there goes on to look for the project', async () => {
  const { engine, looked } = session([])
  expect(await resolveModelFile(engine, 'orders', '/repo/models/orders.sql')).toBeNull()
  expect(looked).toContain('cwd')
})

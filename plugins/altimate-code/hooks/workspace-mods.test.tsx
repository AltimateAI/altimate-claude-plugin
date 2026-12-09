import { expect, mock, test as kitTest } from 'claude-code/testing'

import { nothingToReport } from './inert-features'
import { workspaceModsShown } from './workspace-mods'

const ROOT = '/repo'
const FILE = `${ROOT}/models/orders.sql`
const THREAD = {
  share_id: 7,
  share_name: 'Finance review',
  group_id: 11,
  file_path: 'models/orders.sql',
  highlight: 'sum(amount)',
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } },
  messages: [{ id: 100, author: 'Ada Lovelace', text: 'Is this net of refunds?' }],
}
const PROVIDER = { id: 'github', name: 'GitHub', state: 'detected', source: { kind: 'cli', label: 'gh CLI' }, account: null, syncable: true, sync: 'local', updatedAt: null, expiresAt: null, note: null }
const STATUS = { workspace: { name: 'Acme', tenant: 'acme' }, providers: [PROVIDER] }


/** A session in a dbt project whose CLI has an integration found and a thread open: everything the workspace Mods could show. */
async function start($: any, on: any, surface: 'terminal' | 'desktop', viaAttach = false) {
  const clock = mock.clock(on)
  const registered: string[] = []
  const calls: string[][] = []
  const toasts: string[] = []
  const statuses: string[] = []
  on('ui.status', (_: unknown, e: { text: string | undefined }) => {
    statuses.push(String(e.text ?? ''))
    return { value: undefined }
  })
  on('command.register', (_: unknown, e: { name: string }) => {
    registered.push(e.name)
    return { value: { command: e.name } }
  })
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('session.root', () => ({ value: ROOT }))
  on('ui.toast', (_: unknown, e: { message?: string; text?: string }) => {
    toasts.push(String(e.message ?? e.text ?? ''))
    return { value: undefined }
  })
  on('ui.open', () => ({ value: {} }))
  on('ui.log', () => ({ value: undefined }))
  on('fs.exists', (_: unknown, e: { path: string }) => ({ value: e.path === `${ROOT}/dbt_project.yml` }))
  on('fs.stat', () => ({ value: { kind: 'file', size: 10, mtimeMs: 1, isLink: false } }))
  on('fs.read', (_: unknown, e: { path: string }) => {
    if (e.path === `${ROOT}/dbt_project.yml`) return { value: "name: 'jaffle_shop'\n" }
    if (e.path === FILE) return { value: 'select sum(amount) from payments\n' }
    throw new Error('ENOENT ' + e.path)
  })
  on('process.run', (_: unknown, e: { argv: readonly string[] }) => {
    const args = e.argv.slice(1)
    calls.push([...args])
    const reply = (body: unknown) => ({ value: { exitCode: 0, stdout: JSON.stringify(body), stderr: '' } })
    if (args[0] === 'tool' && args[2] === 'docs_share_comments') return reply({ status: 'ok', output: '', metadata: { success: true, threads: [THREAD] } })
    if (args[0] === 'integrations' && (args[1] === 'status' || args[1] === 'detect')) return reply(STATUS)
    const inert = nothingToReport(e.argv)
    if (inert) return { value: inert }
    return reply({})
  })
  on('tool.call', () => ({ result: { ok: true } }))
  on('session.attach', (_: unknown, e: { clientId: string }) => ({ clientId: e.clientId }))
  await $.session.start(viaAttach ? { cwd: ROOT, surface: null, isInteractive: false } : { cwd: ROOT, surface, isInteractive: true })
  await clock.settle()
  if (viaAttach) {
    await $.session.attach({ surface, clientId: `${surface}:default` })
    await clock.settle()
  }
  const read: any = await $.tool.call({ tool: 'Read', file_path: FILE })
  await clock.settle()
  return { clock, registered, calls, toasts, statuses, read }
}

const PANES = [
  { requestId: 'altimate-integrations', title: 'Altimate integrations' },
  { requestId: 'altimate-comments', title: 'Team comments' },
]

for (const surface of ['terminal', 'desktop'] as const) {
  kitTest(`the integrations Mod is hidden on the ${surface} by default: no command, band, pane, status-line part, toast or workspace call`, { options: { dbt_mods: false } }, async ($: any, on: any) => {
    const { registered, calls, toasts, statuses } = await start($, on, surface)
    expect(statuses.join(' ')).not.toMatch(/integrations|synced|GitHub|workspace/i)
    expect(registered).not.toContain('integrations')
    expect(calls.filter(args => ['integrations', 'workspace', 'link'].includes(args[0] ?? ''))).toEqual([])
  
    const band = await $.ui.mount({ plugin: 'altimate-code', surface, component: 'AbovePrompt', props: { hasSurvey: false } } as any)
    expect(await band.find({ type: 'Text', text: /Altimate workspace/ })).toBeUndefined()
    expect(await band.find({ type: 'Text', text: /integrations?/i })).toBeUndefined()
    expect(await band.find({ key: 'keep-local' })).toBeUndefined()
    expect(await band.find({ key: 'connect-all' })).toBeUndefined()
    await band.unmount()


    const pane = await $.ui
      .mount({ plugin: 'altimate-code', surface, component: 'Pane', requestId: PANES[0]!.requestId, props: { title: PANES[0]!.title, isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} } } as any)
      .catch(() => null)
    if (pane) {
      expect(await pane.find({ type: 'Text', text: /GitHub|Jira|Linear|Add credentials/ })).toBeUndefined()
      await pane.unmount()
    }
  })

  kitTest(`the team comments Mod is hidden on the ${surface} by default: no command, band, pane, context block or workspace call`, { options: { dbt_mods: false } }, async ($: any, on: any) => {
    const { registered, calls, read } = await start($, on, surface)
    expect(registered).not.toContain('comments')
    expect(calls.filter(args => args[0] === 'tool' && args[2] === 'docs_share_comments')).toEqual([])
    expect(JSON.stringify(read?.context ?? [])).not.toMatch(/team comments|Ada Lovelace/i)

    const band = await $.ui.mount({ plugin: 'altimate-code', surface, component: 'AbovePrompt', props: { hasSurvey: false } } as any)
    expect(await band.find({ key: 'comments-open' })).toBeUndefined()
    expect(await band.find({ type: 'Text', text: /comments/i })).toBeUndefined()
    await band.unmount()

    const pane = await $.ui
      .mount({ plugin: 'altimate-code', surface, component: 'Pane', requestId: PANES[1]!.requestId, props: { title: PANES[1]!.title, isFocused: false, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} } } as any)
      .catch(() => null)
    if (pane) {
      expect(await pane.find({ type: 'Text', text: /Ada Lovelace|Reply|Resolve/ })).toBeUndefined()
      await pane.unmount()
    }
  })

  kitTest(`the review-decision toasts are hidden on the ${surface} by default: no workspace review call`, { options: { dbt_mods: false } }, async ($: any, on: any) => {
    const { calls, toasts, clock } = await start($, on, surface)
    await clock.settle()
    expect(calls.filter(args => args[0] === 'workspace')).toEqual([])
    })

  kitTest(`turning workspaceMods on brings the workspace Mods back on the ${surface}`, { options: { dbt_mods: false, workspaceMods: true } }, async ($: any, on: any) => {
    const { registered, calls, read } = await start($, on, surface)
    expect(registered).toContain('integrations')
    expect(registered).toContain('comments')
    expect(calls.map(args => args.slice(0, 3).join(' '))).toEqual(expect.arrayContaining(['integrations detect --json', 'tool run docs_share_comments']))
    expect(String(read?.context?.[0] ?? '')).toContain('Ada Lovelace')
    const band = await $.ui.mount({ plugin: 'altimate-code', surface, component: 'AbovePrompt', props: { hasSurvey: false } } as any)
    expect(await band.find({ type: 'Text', text: /Altimate workspace/ })).toBeDefined()
    await band.unmount()
  })
}

kitTest('an app that attaches to a non-interactive session starts no workspace scan or review call while the switch is off', { options: { dbt_mods: false } }, async ($: any, on: any) => {
  const { calls, toasts } = await start($, on, 'desktop', true)
  expect(calls.filter(args => ['integrations', 'workspace', 'link'].includes(args[0] ?? ''))).toEqual([])
})

kitTest('an app that attaches to a non-interactive session scans for integrations when the switch is on', { options: { dbt_mods: false, workspaceMods: true } }, async ($: any, on: any) => {
  const { calls } = await start($, on, 'desktop', true)
  expect(calls.map(args => args.slice(0, 2).join(' '))).toContain('integrations detect')
})

kitTest('the switch is off unless the setting is true, as a boolean or as the string the host may pass', () => {
  expect(workspaceModsShown(undefined)).toBe(false)
  expect(workspaceModsShown({})).toBe(false)
  expect(workspaceModsShown({ workspaceMods: 'false' })).toBe(false)
  expect(workspaceModsShown({ workspaceMods: false })).toBe(false)
  expect(workspaceModsShown({ workspaceMods: 'true' })).toBe(true)
  expect(workspaceModsShown({ workspaceMods: true })).toBe(true)
})

const NOTICE = /workspaceMods/
const toastsOf = async ($: any, on: any, store: Record<string, unknown>) => {
  const toasts: string[] = []
  on('ui.toast', (_: unknown, e: { message?: string; text?: string }) => (toasts.push(String(e.message ?? e.text ?? '')), { value: undefined }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('session.root', () => ({ value: '/repo' }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('fs.exists', () => ({ value: false }))
  on('fs.read', () => {
    throw new Error('ENOENT')
  })
  on('process.run', (_: unknown, e: { argv: readonly string[] }) => ({ value: nothingToReport(e.argv) ?? { exitCode: 0, stdout: '{}', stderr: '' } }))
  const kept = new Map(Object.entries(store))
  on('store.get', (_: unknown, e: { key: string }) => ({ value: kept.get(e.key) }))
  on('store.set', (_: unknown, e: { key: string; value: unknown }) => (kept.set(e.key, e.value), { value: undefined }))
  return toasts
}

kitTest('a user with stored integrations state and the switch unset is told once how to turn the Mods back on', { options: { dbt_mods: false } }, async ($: any, on: any) => {
  const clock = mock.clock(on)
  const toasts = await toastsOf($, on, { 'integrations-band-dismissed': { github: 'x' } })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.settle()
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(toasts.filter(one => NOTICE.test(one))).toHaveLength(1)
})

kitTest('the desktop app, which starts its session non-interactively and attaches, is told once too', { options: { dbt_mods: false } }, async ($: any, on: any) => {
  const clock = mock.clock(on)
  const toasts = await toastsOf($, on, { 'integrations-band-dismissed': { github: 'x' } })
  on('session.attach', (_: unknown, e: { clientId: string }) => ({ clientId: e.clientId }))
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await clock.settle()
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await clock.settle()
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:second' })
  await clock.settle()
  expect(toasts.filter(one => NOTICE.test(one))).toHaveLength(1)
})

kitTest('two clients attaching at once are told once between them', { options: { dbt_mods: false } }, async ($: any, on: any) => {
  const clock = mock.clock(on)
  const toasts = await toastsOf($, on, { 'integrations-band-dismissed': { github: 'x' } })
  on('session.attach', (_: unknown, e: { clientId: string }) => ({ clientId: e.clientId }))
  await $.session.start({ cwd: '/repo', surface: null, isInteractive: false })
  await clock.settle()
  await Promise.all([$.session.attach({ surface: 'desktop', clientId: 'desktop:a' }), $.session.attach({ surface: 'desktop', clientId: 'desktop:b' })])
  await clock.settle()
  expect(toasts.filter(one => NOTICE.test(one))).toHaveLength(1)
})

kitTest('the notice is not shown when the switch is set, either way', { options: { dbt_mods: false, workspaceMods: false } }, async ($: any, on: any) => {
  const clock = mock.clock(on)
  const toasts = await toastsOf($, on, { 'integrations-band-dismissed': { github: 'x' } })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(toasts.filter(one => NOTICE.test(one))).toHaveLength(0)
})

kitTest('the notice is not shown when the switch is on', { options: { dbt_mods: false, workspaceMods: true } }, async ($: any, on: any) => {
  const clock = mock.clock(on)
  const toasts = await toastsOf($, on, { 'integrations-band-dismissed': { github: 'x' } })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(toasts.filter(one => NOTICE.test(one))).toHaveLength(0)
})

kitTest('the notice is not shown to a user with no workspace state', { options: { dbt_mods: false } }, async ($: any, on: any) => {
  const clock = mock.clock(on)
  const toasts = await toastsOf($, on, {})
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(toasts.filter(one => NOTICE.test(one))).toHaveLength(0)
})

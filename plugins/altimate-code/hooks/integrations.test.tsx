import { expect, mock, test as kitTest } from 'claude-code/testing'

// These tests are about this half of the plugin: the dbt helpers, which run the project's own dbt, are
// off here and tested in dbt-mods.test.tsx.
const test = (name: string, body: Parameters<typeof kitTest>[1]) => kitTest(name, { options: { dbt_mods: false, workspaceMods: true } }, body as any)

import { register } from './integrations'
import { STATUS_ORDER } from './integrations'
import { playsClear } from './clear-state.testkit'

const PANE = {
  plugin: 'altimate-code',
  component: 'Pane',
  requestId: 'altimate-integrations',
  props: {
    title: 'Altimate integrations',
    isFocused: false,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const provider = (id: string, name: string, state: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  state,
  source: null,
  account: null,
  syncable: true,
  sync: 'local',
  updatedAt: null,
  expiresAt: null,
  note: null,
  ...extra,
})

const STATUS = {
  workspace: { name: 'Acme', tenant: 'acme' },
  providers: [
    provider('github', 'GitHub', 'rejected', { account: 'octo', note: 'Token rejected, update it' }),
    provider('jira', 'Jira', 'not_found'),
    provider('linear', 'Linear', 'available', { source: { kind: 'mcp-remote', label: 'Claude MCP (linear)' }, syncable: false }),
  ],
}

const field = (name: string, label: string, secret: boolean, extra: Record<string, unknown> = {}) => ({
  name,
  label,
  secret,
  required: true,
  value: null,
  hasValue: false,
  masked: null,
  ...extra,
})

/** The timeout the plugin gave each command, by the command's arguments. */
const timeouts: Record<string, unknown> = {}
/** Answers each `altimate integrations …` call the way the CLI does, and remembers the calls. */
function fakeCli(on: any, answers: { connect: { exitCode: number; body: Record<string, unknown> }; sync?: Record<string, unknown>; status?: unknown; discardFails?: boolean }) {
  const calls: string[][] = []
  let secretSet = false
  on('process.run', (_: unknown, e: { readonly argv: readonly string[] }) => {
    const args = e.argv.slice(2)
    calls.push(args)
    timeouts[args.join(' ')] = (e as any).init?.timeoutMs
    const reply = (body: unknown, exitCode = 0) => ({ value: { exitCode, stdout: JSON.stringify(body), stderr: '' } })
    switch (args[0]) {
      case 'status':
      case 'detect':
        return reply(answers.status ?? STATUS)
      case 'fields':
        return reply({
          provider: 'jira',
          variant: 'cloud',
          variants: ['cloud', 'server'],
          fields: [
            field('jiraDomain', 'Site', false, { value: 'acme', hasValue: true }),
            field('jiraEmail', 'Email', false),
            field('jiraApiToken', 'API token', true, secretSet ? { hasValue: true, masked: '••••a1b2' } : {}),
          ],
          tokenUrl: 'https://id.atlassian.com/manage-profile/security/api-tokens',
        })
      case 'set-secret':
        secretSet = true
        return reply({ provider: 'jira', field: 'jiraApiToken', masked: '••••a1b2' })
      case 'set':
        return reply({ provider: 'jira', field: args[2] })
      case 'open-token-page':
        return reply({ provider: 'jira', variant: 'cloud', tokenUrl: 'https://id.atlassian.com/manage-profile/security/api-tokens' })
      case 'discard':
        if (answers.discardFails) return reply({ status: 'failed', message: 'store locked' }, 1)
        secretSet = false
        return reply({ provider: 'jira', status: 'discarded' })
      case 'connect':
      case 'update':
        // A refused secret is not kept: the form shows it as not set again.
        if (answers.connect.exitCode !== 0) secretSet = false
        return reply(answers.connect.body, answers.connect.exitCode)
      case 'sync':
        return reply(answers.sync ?? {})
      default:
        return reply({})
    }
  })
  return calls
}

test('rows offer Add credentials or Update, never a browser sign-in', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  fakeCli(on, { connect: { exitCode: 0, body: {} } })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ key: 'github-update' })).toBeDefined()
    expect(await ui.find({ key: 'jira-add' })).toBeDefined()
    expect(await ui.find({ key: 'linear-add' })).toBeDefined()
    if (surface === 'terminal') expect(await ui.find({ type: 'Text', text: /Token rejected · Update/ })).toBeDefined()
    else expect(await ui.find({ type: 'Button', text: 'Reconnect' })).toBeDefined()
    expect(await ui.find({ type: 'Button', text: /browser/ })).toBeUndefined()
    await ui.unmount()
  }
})

test('the form shows a secret as a masked tail and keeps the form open on a refusal', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const calls = fakeCli(on, { connect: { exitCode: 1, body: { status: 'rejected', sync: 'local', message: 'Jira rejected the credentials (401)' } } })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'jira-add' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /API token: not set/ })).toBeDefined()
  expect((await ui.find({ key: 'jira-jiraDomain' }))?.text).toContain('acme')

  await ui.press({ key: 'jira-jiraApiToken-paste' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /API token: ✓ ••••a1b2/ })).toBeDefined()
  expect(calls.some(args => args[0] === 'set-secret' && args.includes('--from-clipboard'))).toBe(true)

  await ui.press({ key: 'jira-jiraApiToken-create' })
  await clock.settle()
  // The press is what opens the browser, so the CLI is asked to open it.
  expect(calls.some(args => args[0] === 'open-token-page' && args.includes('--open'))).toBe(true)

  await ui.press({ key: 'jira-submit' })
  await clock.settle()
  expect(calls.some(args => args[0] === 'connect' && args[1] === 'jira' && !args.includes('--local-only'))).toBe(true)
  expect(await ui.find({ type: 'Text', text: /Jira rejected the credentials \(401\)/ })).toBeDefined()
  expect(await ui.find({ key: 'jira-submit' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /API token: not set/ })).toBeDefined()

  await ui.press({ key: 'jira-keep-local' })
  await clock.settle()
  expect(calls.some(args => args[0] === 'connect' && args.includes('--local-only'))).toBe(true)

  const before = calls.filter(args => args[0] === 'discard').length
  await ui.press({ key: 'jira-cancel' })
  await clock.settle()
  expect(calls.filter(args => args[0] === 'discard').length).toBe(before + 1)
  expect(calls.filter(args => args[0] === 'discard').every(args => args[1] === 'jira')).toBe(true)
  await ui.unmount()
})

/** A CLI that answers `status`/`detect` with the given providers and everything else with `reply`. */
function cliWith(on: any, providers: unknown[], reply: (args: string[]) => { exitCode: number; stdout: string; stderr?: string } | undefined) {
  const calls: string[][] = []
  on('process.run', (_: unknown, e: { readonly argv: readonly string[] }) => {
    const args = e.argv.slice(2)
    calls.push(args)
    timeouts[args.join(' ')] = (e as any).init?.timeoutMs
    const custom = reply(args)
    if (custom) return { value: { stderr: '', ...custom } }
    return { value: { exitCode: 0, stdout: JSON.stringify({ workspace: { name: 'Acme', tenant: 'acme', linked: true, id: 1, signedIn: true }, providers }), stderr: '' } }
  })
  return calls
}

test('a synced row cannot be blocked, and a hand-made one is only replaced by adding credentials', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  cliWith(
    on,
    [
      provider('github', 'GitHub', 'connected', { sync: 'synced' }),
      provider('jira', 'Jira', 'rejected', { sync: 'synced', managed: false }),
      provider('linear', 'Linear', 'connected', { sync: 'blocked' }),
    ],
    () => undefined,
  )
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'github-block' })).toBeUndefined()
  expect(await ui.find({ key: 'github-off' })).toBeDefined()
  expect(await ui.find({ key: 'jira-add' })).toBeDefined()
  expect(await ui.find({ key: 'jira-update' })).toBeUndefined()
  expect(await ui.find({ key: 'jira-off' })).toBeUndefined()
  expect(await ui.find({ key: 'linear-allow' })).toBeDefined()
  await ui.unmount()
})

test('a row showing a newer hand-made connection still offers Update and Disconnect for the one this tool made', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  cliWith(
    on,
    [
      provider('github', 'GitHub', 'connected', { sync: 'synced' }),
      provider('jira', 'Jira', 'connected', { sync: 'synced', managed: false }),
      provider('linear', 'Linear', 'not_found', { sync: 'local' }),
    ],
    () => undefined,
  )
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'github-update' })).toBeDefined()
  expect(await ui.find({ key: 'github-off' })).toBeDefined()
  expect(await ui.find({ key: 'jira-update' })).toBeUndefined()
  expect(await ui.find({ key: 'jira-off' })).toBeUndefined()
  await ui.unmount()
})

test('Keep local shows the notes the CLI returned', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  fakeCli(on, { connect: { exitCode: 0, body: { status: 'connected', sync: 'local', message: 'Could not detach it from the linked workspace: boom' } } })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'jira-add' })
  await clock.settle()
  await ui.press({ key: 'jira-keep-local' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /kept local · Could not detach it from the linked workspace: boom/ })).toBeDefined()
  await ui.unmount()
})

test('a failed action shows the reason the CLI printed on stdout, and a disconnect says what it removed', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  let disconnect: { exitCode: number; stdout: string } = { exitCode: 1, stdout: JSON.stringify({ status: 'failed', message: 'Sign in to Altimate to remove it' }) }
  cliWith(on, [provider('github', 'GitHub', 'connected', { sync: 'synced' })], args => (args[0] === 'disconnect' ? disconnect : undefined))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'github-off' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /Sign in to Altimate to remove it/ })).toBeDefined()

  disconnect = { exitCode: 0, stdout: JSON.stringify({ provider: 'github', status: 'disconnected', removed: true, removedFromWorkspace: 1 }) }
  await ui.press({ key: 'github-off' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /GitHub disconnected · removed from your Altimate workspace/ })).toBeDefined()

  disconnect = { exitCode: 0, stdout: JSON.stringify({ provider: 'github', status: 'disconnected', removed: true, removedFromWorkspace: 1, detached: false, message: 'Could not detach it from the linked workspace: boom' }) }
  await ui.press({ key: 'github-off' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /removed from your Altimate workspace · Could not detach it from the linked workspace: boom/ })).toBeDefined()
  await ui.unmount()
})

test('a sync with a failed provider shows its reason, and a timeout is not reported as a missing CLI', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  cliWith(on, [provider('github', 'GitHub', 'detected')], args =>
    args[0] === 'sync'
      ? { exitCode: 1, stdout: JSON.stringify({ results: [{ id: 'github', result: 'failed', reason: 'connection test failed', steps: [] }] }) }
      : undefined,
  )
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'sync-everything' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /GitHub: connection test failed/ })).toBeDefined()
  await ui.unmount()
})

test('Sync all makes one call per provider with the per-provider timeout, and a failing provider does not stop the rest', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const calls = cliWith(on, [provider('github', 'GitHub', 'detected')], args => {
    if (args[0] !== 'sync') return undefined
    if (args[1] === 'jira') return { exitCode: 1, stdout: JSON.stringify({ results: [{ id: 'jira', result: 'failed', reason: 'connection test failed', steps: [] }] }) }
    return { exitCode: 0, stdout: JSON.stringify({ results: [{ id: args[1], result: 'synced', steps: [] }] }) }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'sync-everything' })
  await clock.settle()
  expect(calls.filter(args => args[0] === 'sync')).toEqual([
    ['sync', 'github', '--keep-synced', '--json'],
    ['sync', 'jira', '--keep-synced', '--json'],
    ['sync', 'linear', '--keep-synced', '--json'],
  ])
  expect(calls.some(args => args.includes('--all'))).toBe(false)
  for (const id of ['github', 'jira', 'linear']) expect(timeouts[`sync ${id} --keep-synced --json`]).toBe(300_000)
  expect(await ui.find({ type: 'Text', text: /GitHub synced · Jira: connection test failed · Linear synced/ })).toBeDefined()
  await ui.unmount()
})

test('the band connects what was found, after dropping what an earlier form left behind', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const found = { ...STATUS, providers: [provider('github', 'GitHub', 'detected', { source: { kind: 'cli', label: 'gh CLI' } }), STATUS.providers[1], STATUS.providers[2]] }
  const cli = fakeCli(on, { status: found, connect: { exitCode: 0, body: { status: 'connected', sync: 'local' } } })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const band = await $.ui.mount({ plugin: 'altimate-code', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false } } as any)
  await band.press({ key: 'keep-local' })
  await clock.settle()
  const order = cli.map(args => args[0]).filter(verb => verb === 'discard' || verb === 'connect')
  expect(order).toEqual(['discard', 'connect'])
  expect(cli).toContainEqual(['discard', 'github', '--json'])
  await band.unmount()
})

test('the band does not connect when dropping earlier input fails', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const found = { ...STATUS, providers: [provider('github', 'GitHub', 'detected', { source: { kind: 'cli', label: 'gh CLI' } }), STATUS.providers[1], STATUS.providers[2]] }
  const cli = fakeCli(on, { status: found, discardFails: true, connect: { exitCode: 0, body: { status: 'connected', sync: 'local' } } })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const band = await $.ui.mount({ plugin: 'altimate-code', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false } } as any)
  await band.press({ key: 'keep-local' })
  await clock.settle()
  expect(cli.some(args => args[0] === 'connect')).toBe(false)
  await band.unmount()
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await pane.find({ type: 'Text', text: /GitHub: could not clear earlier input: store locked/ })).toBeDefined()
  await pane.unmount()
})

test('a credential found here is offered next to a hand-made connection', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  cliWith(
    on,
    [
      provider('github', 'GitHub', 'connected', { sync: 'synced', managed: false, found: { source: { kind: 'cli', label: 'gh CLI' }, account: 'octo' } }),
      provider('jira', 'Jira', 'not_found'),
      provider('linear', 'Linear', 'not_found'),
    ],
    () => undefined,
  )
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ key: 'github-use' })).toBeDefined()
  expect(await ui.find({ key: 'github-local' })).toBeDefined()
  expect(await ui.find({ key: 'github-off' })).toBeUndefined()
  await ui.unmount()
})

test('a session without a person at the prompt does not scan the machine', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const cli = fakeCli(on, { connect: { exitCode: 0, body: {} } })
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  await clock.settle()
  expect(cli).toEqual([])
})

test('a status refresh that times out does not tell the user to install the CLI', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', () => ({ deny: 'timed out while the command was still running' }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Could not run altimate/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /not found: install it/ })).toBeUndefined()
  await ui.unmount()
})

test('connecting a found credential kept local shows the notes the CLI returned', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const found = { ...STATUS, providers: [provider('github', 'GitHub', 'detected', { account: 'octo' }), STATUS.providers[1], STATUS.providers[2]] }
  const cli = fakeCli(on, { status: found, connect: { exitCode: 0, body: { status: 'connected', sync: 'local', message: 'Sync is blocked for this provider, kept local.' } } })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'github-local' })
  await clock.settle()
  expect(cli).toContainEqual(['connect', 'github', '--local-only', '--json'])
  expect(await ui.find({ type: 'Text', text: /GitHub connected · kept local · Sync is blocked for this provider, kept local\./ })).toBeDefined()
  await ui.unmount()
})

test('a connect that is not linked to a workspace says so', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  fakeCli(on, { connect: { exitCode: 0, body: { status: 'connected', sync: 'synced', account: null, message: 'Not linked to a workspace: run altimate link' } } })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'jira-add' })
  await clock.settle()
  await ui.press({ key: 'jira-submit' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /Jira saved · Not linked to a workspace: run altimate link/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /synced to your Altimate workspace/ })).toBeUndefined()
  await ui.unmount()
})

test('a sync the CLI skipped shows its reason, not synced', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  fakeCli(on, {
    connect: { exitCode: 0, body: {} },
    sync: { workspace: { name: 'Acme', tenant: 'acme' }, results: [{ id: 'github', result: 'skipped', reason: 'Not linked to a workspace', steps: [] }] },
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'sync-everything' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /GitHub: Not linked to a workspace/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /synced to your Altimate workspace/ })).toBeUndefined()
  await ui.unmount()
})

const LINK_NOTICE_LINES = [
  'What is shared: what altimate-code learns while running delegated tasks here (project facts, conventions, corrections) and any memory you ask Claude to save. Memory already on this machine is not uploaded.',
  'Who sees it: everyone in this workspace, in the CLI, the IDE and Studio.',
  'How to turn it off: set ALTIMATE_DISABLE_MEMORY=1 in the environment Claude Code starts in.',
]

/** The notice lines the pane shows, in the order it shows them. */
async function noticeLines(view: { findAll: (q: any) => Promise<any[]> }) {
  return (await view.findAll({ type: 'Text' })).map(one => String(one.text)).filter(text => /^(What is shared|Who sees it|How to turn it off):/.test(text))
}

test('an unlinked folder offers Link workspace; choosing one links, then syncs', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const calls: string[][] = []
  let linked = false
  let linkEnv: Record<string, string> | undefined
  on('process.run', (_: unknown, e: { readonly argv: readonly string[]; readonly init?: { readonly env?: Record<string, string> } }) => {
    const argv = e.argv.slice(1)
    calls.push(argv)
    const reply = (body: unknown) => ({ value: { exitCode: 0, stdout: JSON.stringify(body), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (argv[0] === 'workspace') return reply({ ok: true, workspaces: [{ id: 7, name: 'Analytics' }, { id: 9, name: 'Finance' }] })
    if (argv[0] === 'link') {
      linkEnv = e.init?.env
      linked = true
      return reply({})
    }
    if (argv[1] === 'sync') return reply({ results: [{ id: 'github', result: 'synced', steps: [{ label: 'Attached to workspace', ok: true }] }] })
    return reply({ ...STATUS, workspace: { name: linked ? 'Analytics' : 'acme', tenant: 'acme', linked, id: linked ? 7 : null } })
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Workspace: not linked/ })).toBeDefined()
  await ui.press({ key: 'link-workspace' })
  await clock.settle()
  expect(calls).toContainEqual(['workspace', 'list', '--json'])
  expect(await ui.find({ key: 'link-9' })).toBeDefined()
  expect(await ui.find({ key: 'link-cancel' })).toBeDefined()
  expect(await noticeLines(ui)).toEqual(LINK_NOTICE_LINES)
  expect(calls.some(argv => argv[0] === 'link')).toBe(false)

  await ui.press({ key: 'link-7' })
  await clock.settle()
  expect(linkEnv).toEqual({ ALTIMATE_DISABLE_MEMORY: '1' })
  const run = calls.filter(argv => argv[0] === 'link' || argv[1] === 'sync')
  expect(run).toEqual([
    ['link', '--workspace', '7', '-y'],
    ['integrations', 'sync', 'github', '--keep-synced', '--json'],
    ['integrations', 'sync', 'jira', '--keep-synced', '--json'],
    ['integrations', 'sync', 'linear', '--keep-synced', '--json'],
  ])
  expect(await ui.find({ type: 'Text', text: /Linked to Analytics · GitHub synced/ })).toBeDefined()
  expect(await ui.find({ key: 'link-workspace' })).toBeUndefined()
  await ui.unmount()
})

test('a timed-out command is not rerun against the second binary', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const bins: string[] = []
  on('process.run', (_: unknown, e: { readonly argv: readonly string[] }) => {
    bins.push(String(e.argv[0]))
    return { deny: 'timed out while the command was still running' }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(new Set(bins)).toEqual(new Set(['altimate']))
})

test('signed out: the band and pane offer Sign in to sync and no sync control; the click runs the browser sign-in', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const calls: string[][] = []
  let signedIn = false
  on('process.run', (_: unknown, e: { readonly argv: readonly string[] }) => {
    calls.push([...e.argv])
    const reply = (body: unknown) => ({ value: { exitCode: 0, stdout: JSON.stringify(body), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (e.argv[1] === 'auth') {
      signedIn = true
      return reply({})
    }
    return reply({
      workspace: { name: signedIn ? 'Acme' : 'not signed in', tenant: signedIn ? 'acme' : '', linked: signedIn, id: null, signedIn },
      providers: [
        provider('github', 'GitHub', 'detected', { source: { kind: 'cli', label: 'gh CLI' } }),
        provider('jira', 'Jira', 'connected', { sync: 'local' }),
        provider('linear', 'Linear', 'not_found'),
      ],
    })
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()

  const band = await $.ui.mount({ plugin: 'altimate-code', surface: 'terminal', component: 'AbovePrompt', props: { hasSurvey: false } } as any)
  expect(await band.find({ key: 'sign-in' })).toBeDefined()
  expect(await band.find({ key: 'keep-local' })).toBeDefined()
  expect(await band.find({ key: 'connect-all' })).toBeUndefined()
  await band.unmount()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Workspace: not signed in/ })).toBeDefined()
  expect(await ui.find({ key: 'link-workspace' })).toBeUndefined()
  expect(await ui.find({ key: 'sync-everything' })).toBeUndefined()
  expect(await ui.find({ key: 'jira-sync' })).toBeUndefined()
  expect(await ui.find({ key: 'github-use' })).toBeUndefined()
  expect(await ui.find({ key: 'github-local' })).toBeDefined()
  expect(calls.some(argv => argv[1] === 'auth')).toBe(false)

  await ui.press({ key: 'sign-in' })
  await clock.settle()
  expect(calls).toContainEqual(['altimate', 'auth', 'login', '-p', 'altimate-backend', '--method', 'Altimate LLM Gateway'])
  expect(await ui.find({ key: 'sign-in' })).toBeUndefined()
  expect(await ui.find({ key: 'sync-everything' })).toBeDefined()
  await ui.unmount()
})

test('a failed discard is reported on open and cancel, next to the CLI\'s own failure reason', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_: unknown, e: { readonly argv: readonly string[] }) => {
    const args = e.argv.slice(2)
    const reply = (body: unknown, exitCode = 0) => ({ value: { exitCode, stdout: JSON.stringify(body), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (args[0] === 'fields') return reply({ status: 'failed', message: 'catalog unavailable' }, 1)
    if (args[0] === 'discard') return reply({ status: 'failed', message: 'store locked' }, 1)
    return reply(STATUS)
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'jira-add' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /Could not clear earlier input: store locked · catalog unavailable/ })).toBeDefined()
  await ui.press({ key: 'jira-cancel' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /Jira: could not clear what was entered: store locked/ })).toBeDefined()
  await ui.unmount()
})

test('a form without variants loads, and a refused connect that answers with an error field shows that reason', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('process.run', (_: unknown, e: { readonly argv: readonly string[] }) => {
    const args = e.argv.slice(2)
    const reply = (body: unknown, exitCode = 0) => ({ value: { exitCode, stdout: JSON.stringify(body), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (args[0] === 'fields') return reply({ provider: 'jira', fields: [field('jiraDomain', 'Site', false, { value: 'acme', hasValue: true })] })
    if (args[0] === 'connect') return reply({ error: 'backend unavailable' }, 1)
    if (args[0] === 'discard') return reply({ provider: 'jira', status: 'discarded' })
    return reply(STATUS)
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'jira-add' })
  await clock.settle()
  expect((await ui.find({ key: 'jira-jiraDomain' }))?.text).toContain('acme')
  await ui.press({ key: 'jira-submit' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /backend unavailable/ })).toBeDefined()
  await ui.unmount()
})

test('a refused connect with no usable reason keeps the friendly fallback', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  fakeCli(on, { connect: { exitCode: 1, body: { status: 'failed', message: ' ', error: { code: 1 } } } })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'jira-add' })
  await clock.settle()
  await ui.press({ key: 'jira-submit' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /Jira could not be connected\./ })).toBeDefined()
  await ui.unmount()
})

test("a new session's start clears the status line an earlier session drew before drawing its own", async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  fakeCli(on, { connect: { exitCode: 0, body: {} } })
  const drawn: (string | undefined)[] = []
  on('ui.status', (_: unknown, e: { text: string | undefined }) => {
    drawn.push(e.text)
    return { value: undefined }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const first = drawn.splice(0)
  expect(first.at(-1)).toBeDefined()

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  expect(drawn[0]).toBeUndefined()
  expect(drawn.at(-1)).toBe(first.at(-1))
})

/** A session start whose `altimate --version` prints `version` (the one on PATH is at /opt/bin/altimate); everything else is unknown to it. */
async function startWithVersion($: any, on: any, answer: (argv: readonly string[]) => { exitCode: number; stdout: string; stderr?: string } | 'missing', isInteractive = true) {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  const runs: string[][] = []
  on('process.run', (_: unknown, e: { readonly argv: readonly string[]; init?: { env?: Record<string, string> } }) => {
    // /savings asks the version for itself, in assessment mode, before listing connections: not this check.
    if (e.init?.env?.ALTIMATE_ASSESSMENT_MODE !== 'true') runs.push([...e.argv])
    const got = answer(e.argv)
    return got === 'missing' ? { deny: 'spawn ENOENT' } : { value: { stderr: '', ...got } }
  })
  const drawn: (string | undefined)[] = []
  on('ui.status', (_: unknown, e: { text: string | undefined }) => {
    drawn.push(e.text)
    return { value: undefined }
  })
  const toasts: string[] = []
  on('ui.toast', (_: unknown, e: { text: string }) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive })
  await clock.settle()
  return { drawn, toasts, runs, clock }
}

const versionOnly = (version: string) => (argv: readonly string[]) =>
  argv[1] === '--version' ? { exitCode: 0, stdout: `${version}\n` } : argv[0] === 'which' ? { exitCode: 0, stdout: `/opt/bin/${argv[1]}\n` } : { exitCode: 1, stdout: '' }

test('a session start with an altimate-code older than the plugin needs keeps a line on the status line with the version, the binary and the install command', async ($, on) => {
  const { drawn, toasts } = await startWithVersion($, on, versionOnly('0.12.9'))
  const line = drawn.filter(Boolean).join('\n')
  expect(line).toContain('altimate 0.12.9 found at /opt/bin/altimate; this plugin needs ≥ 0.12.12: npm i -g @altimateai/altimate-code@0.12.14')
  expect(toasts).toEqual([])
})

test('a session start with altimate-code 0.12.11 asks for the upgrade to 0.12.12', async ($, on) => {
  const { drawn, toasts } = await startWithVersion($, on, versionOnly('altimate-code 0.12.11'))
  expect(drawn.filter(Boolean).join('\n')).toContain('altimate 0.12.11 found at /opt/bin/altimate; this plugin needs ≥ 0.12.12: npm i -g @altimateai/altimate-code@0.12.14')
  expect(toasts).toEqual([])
})

test('a session start with a current altimate-code leaves the status line without the line', async ($, on) => {
  const { drawn } = await startWithVersion($, on, versionOnly('altimate-code 0.12.12'))
  expect(drawn.filter(Boolean).join('\n')).not.toContain('npm i -g')
})

test('a session start with no altimate-code on PATH says it is not installed on the status line', async ($, on) => {
  const { drawn } = await startWithVersion($, on, () => 'missing')
  expect(drawn.filter(Boolean).join('\n')).toContain('altimate-code is not installed; this plugin needs ≥ 0.12.12: npm i -g @altimateai/altimate-code@0.12.14')
})

test('with no `altimate` on PATH the version of `altimate-code` is the one checked and named', async ($, on) => {
  const { drawn, runs } = await startWithVersion($, on, argv => (argv[0] === 'altimate' ? 'missing' : versionOnly('0.12.8')(argv)))
  expect(drawn.filter(Boolean).join('\n')).toContain('altimate-code 0.12.8 found at /opt/bin/altimate-code; this plugin needs ≥ 0.12.12')
  expect(runs.filter(argv => argv[1] === '--version')).toEqual([['altimate', '--version'], ['altimate-code', '--version']])
})

test('a --version that exits non-zero leaves the status line alone', async ($, on) => {
  const failed = await startWithVersion($, on, argv => (argv[1] === '--version' ? { exitCode: 1, stdout: '0.12.8' } : { exitCode: 1, stdout: '' }))
  expect(failed.drawn.filter(Boolean).join('\n')).not.toContain('npm i -g')
})

test('with nobody at the prompt the version is not checked', async ($, on) => {
  const { runs, drawn } = await startWithVersion($, on, versionOnly('0.12.8'), false)
  expect(runs.filter(argv => argv[1] === '--version')).toEqual([])
  expect(drawn.filter(Boolean).join('\n')).not.toContain('npm i -g')
})

test('the version is read from stdout: a runtime note on stderr does not hide an old altimate-code', async ($, on) => {
  const { drawn } = await startWithVersion($, on, argv => (argv[1] === '--version' ? { exitCode: 0, stdout: '0.12.8\n', stderr: 'Using node v22.1.0\n' } : versionOnly('0.12.8')(argv)))
  expect(drawn.filter(Boolean).join('\n')).toContain('altimate 0.12.8 found at /opt/bin/altimate; this plugin needs ≥ 0.12.12')
})

test('a version printed only on stderr is still read', async ($, on) => {
  const { drawn } = await startWithVersion($, on, argv => (argv[1] === '--version' ? { exitCode: 0, stdout: '', stderr: '0.12.8\n' } : versionOnly('0.12.8')(argv)))
  expect(drawn.filter(Boolean).join('\n')).toContain('altimate 0.12.8 found at /opt/bin/altimate; this plugin needs ≥ 0.12.12')
})

test('a preview build of altimate-code leaves the status line alone', async ($, on) => {
  const { drawn } = await startWithVersion($, on, versionOnly('0.0.0-main-202611191200'))
  expect(drawn.filter(Boolean).join('\n')).not.toContain('npm i -g')
})

test('the version notice comes after every other part, so it never hides them', () => {
  expect(STATUS_ORDER.at(-1)).toBe('altimateCode')
})

test('a version answer nobody can read leaves the status line alone', async ($, on) => {
  const { drawn } = await startWithVersion($, on, argv => (argv[1] === '--version' ? { exitCode: 0, stdout: 'local build' } : { exitCode: 1, stdout: '' }))
  expect(drawn.filter(Boolean).join('\n')).not.toContain('npm i -g')
})

test("a status line that cannot be drawn is logged and does not stop the rest of the session's start", async () => {
  // The test engine drops a failed $.ui.status call, so the hook is run against a small stand-in for $.
  const hooks: { event: string; matcher: unknown; handler: any }[] = []
  const on: any = (event: string, ...rest: any[]) => {
    hooks.push({ event, matcher: rest.length > 1 ? rest[0] : undefined, handler: rest[rest.length - 1] })
    // A registration is a promise in the host: the gating hooks end it with a catch.
    return Promise.resolve()
  }
  register(on, { workspaceMods: true } as any)
  const start = hooks.find(hook => hook.event === 'session.start')!.handler
  const store = new Map<string, unknown>()
  const logged: string[] = []
  const $ = {
    command: { register: async () => {} },
    state: {
      get: async (key: unknown) => ({ value: store.get(JSON.stringify(key)) }),
      set: async (key: unknown, value: unknown) => (store.set(JSON.stringify(key), value), { isSet: true }),
    },
    ui: {
      status: () => {
        throw new Error('no status line')
      },
      log: (text: string) => void logged.push(text),
    },
  }
  const result = await start($, { cwd: '/', isInteractive: false }, async () => 'started')
  expect(result).toBe('started')
  expect(logged.filter(text => text.startsWith('status line · could not clear'))).toHaveLength(1)
  // The busy state was reset after the clearing: the rest of the start ran.
  expect([...store.keys()].some(key => key.includes('busy'))).toBe(true)
})

const BAND_PROPS = { plugin: 'altimate-code', component: 'AbovePrompt', props: { hasSurvey: false } } as const

/** A session whose CLI finds the given providers, with the plugin store kept in `kept` across sessions. */
async function offerSession($: any, on: any, providers: unknown[], kept: Map<string, unknown>, storeFails = false, workspace: Record<string, unknown> = { name: 'Acme', tenant: 'acme', linked: true, signedIn: true }, now?: number) {
  const clock = now === undefined ? mock.clock(on) : mock.clock(on, { now })
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('store.get', (_: unknown, e: { key: string }) => ({ value: kept.get(e.key) }))
  on('store.set', (_: unknown, e: { key: string; value: unknown }) => {
    if (storeFails) throw new Error('read-only')
    kept.set(e.key, JSON.parse(JSON.stringify(e.value)))
    return { value: undefined }
  })
  on('process.run', (_: unknown, e: { readonly argv: readonly string[] }) => ({
    value: { exitCode: 0, stdout: JSON.stringify({ workspace, providers }), stderr: '' },
  }))
  const start = async () => {
    await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
    await clock.settle()
  }
  return { clock, start }
}

const FOUND = [
  provider('github', 'GitHub', 'detected', { source: { kind: 'cli', label: 'gh' } }),
  provider('jira', 'Jira', 'not_found'),
  provider('linear', 'Linear', 'available', { source: { kind: 'mcp-remote', label: 'Claude MCP (linear)' }, syncable: false }),
]

test('desktop: a newly found integration is offered as an Altimate workspace connection, with Dismiss', async ($, on) => {
  const { start } = await offerSession($, on, FOUND, new Map())
  await start()
  const band = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await band.find({ type: 'Text', text: /Altimate workspace/ })).toBeDefined()
  expect(await band.find({ type: 'Text', text: /Found a GitHub key from the GitHub CLI\. Connect it to your Altimate workspace\?/ })).toBeDefined()
  expect(await band.find({ key: 'connect-all' })).toMatchObject({ props: { label: 'Connect', variant: 'primary' } })
  expect(await band.find({ key: 'keep-local' })).toMatchObject({ props: { label: 'Keep on this machine', variant: 'secondary' } })
  expect(await band.find({ key: 'details' })).toMatchObject({ props: { label: 'Review', variant: 'secondary' } })
  expect(await band.find({ key: 'hide' })).toMatchObject({ props: { label: 'Later', plain: true } })
  expect(await band.find({ key: 'dismiss' })).toMatchObject({ props: { label: 'Dismiss', role: 'dismiss' } })
  await band.unmount()
})

test('a /clear keeps the offer for what was found: the machine did not change', async ($, on) => {
  const clear = playsClear($, on)
  on('session.end', () => ({ sessionId: 'test' }))
  const { clock, start } = await offerSession($, on, FOUND, new Map())
  await start()
  const before = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  if (!(await before.find({ key: 'connect-all' }))) throw new Error('BEFORE_MISSING')
  await before.unmount()
  await clear()
  await clock.settle()
  const after = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await after.find({ key: 'connect-all' })).toBeDefined()
  await after.unmount()
  const reply: any = await $.command.run({ command: 'integrations', args: 'dismiss', origin: { kind: 'composer' } } as any)
  expect(String(reply.text)).not.toMatch(/Nothing is offered/)
})

test('a /clear keeps what was dismissed and the pane and /integrations dismiss still see the offer', async ($, on) => {
  const clear = playsClear($, on)
  on('session.end', () => ({ sessionId: 'test' }))
  const kept = new Map<string, unknown>()
  const { clock, start } = await offerSession($, on, FOUND, kept)
  await start()
  const band = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  await band.press({ key: 'dismiss' })
  await clock.settle()
  await band.unmount()
  await clear()
  await clock.settle()
  const after = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await after.find({ key: 'connect-all' })).toBeUndefined()
  await after.unmount()
  const reply: any = await $.command.run({ command: 'integrations', args: 'restore', origin: { kind: 'composer' } } as any)
  expect(reply.text).toBe('Showing 1 integration found: GitHub · answer the offer above')
})

test('Dismiss hides the offer in every later session, until the provider is found anew or the offers are restored', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, start } = await offerSession($, on, FOUND, kept)
  await start()
  const band = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  await band.press({ key: 'dismiss' })
  await clock.settle()
  expect(await band.find({ key: 'connect-all' })).toBeUndefined()
  await band.unmount()
  expect(kept.get('integrations-band-dismissed')).toEqual({ github: 'detected|gh|' })

  // The next session finds the same GitHub again and stays quiet.
  await start()
  const later = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await later.find({ key: 'connect-all' })).toBeUndefined()
  await later.unmount()

  // The pane says what was dismissed and how to bring it back.
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ type: 'Button', text: 'Show dismissed offers (1)' })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /\/integrations restore/ })).toBeUndefined()
  await pane.press({ key: 'restore-offers' })
  await clock.settle()
  expect(kept.get('integrations-band-dismissed')).toEqual({})
  await pane.unmount()
  const back = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await back.find({ key: 'connect-all' })).toBeDefined()
  await back.unmount()
})

test('/integrations restore brings a dismissed offer back without opening the pane', async ($, on) => {
  const kept = new Map<string, unknown>([['integrations-band-dismissed', { github: 'detected|gh|' }]])
  const { clock, start } = await offerSession($, on, FOUND, kept)
  await start()
  const hidden = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await hidden.find({ key: 'connect-all' })).toBeUndefined()
  await hidden.unmount()
  const reply: any = await $.command.run({ command: 'integrations', args: 'restore', origin: { kind: 'composer' } } as any)
  await clock.settle()
  expect(reply.text).toBe('Showing 1 integration found: GitHub · answer the offer above')
  expect(kept.get('integrations-band-dismissed')).toEqual({})
  const shown = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await shown.find({ key: 'connect-all' })).toBeDefined()
  await shown.unmount()
})

test('/integrations restore says why when the status could not be read, not that it is still looking', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: undefined }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: 'altimate broke\n', isStdoutTruncated: false, isStderrTruncated: false } }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  const reply: any = await $.command.run({ command: 'integrations', args: 'restore', origin: { kind: 'composer' } } as any)
  await clock.settle()
  expect(reply.text).not.toMatch(/Still looking/)
  expect(reply.text).toMatch(/altimate broke/)
})

test('a dismissed provider found in another place or account is a new offer', async ($, on) => {
  const kept = new Map<string, unknown>([['integrations-band-dismissed', { github: 'detected|gh|' }]])
  const { start } = await offerSession($, on, [provider('github', 'GitHub', 'detected', { source: { kind: 'env', label: 'GITHUB_TOKEN' } }), provider('jira', 'Jira', 'not_found')], kept)
  await start()
  const band = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await band.find({ key: 'connect-all' })).toBeDefined()
  await band.unmount()
})

test('nothing found, or only what Claude reaches over MCP: no band', async ($, on) => {
  const { start } = await offerSession($, on, [provider('github', 'GitHub', 'connected', { sync: 'synced' }), provider('jira', 'Jira', 'not_found'), FOUND[2]], new Map())
  await start()
  const band = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await band.find({ key: 'details' })).toBeUndefined()
  expect(await band.find({ type: 'Text', text: /Altimate workspace/ })).toBeUndefined()
  await band.unmount()
})

kitTest('the "Offer found integrations" setting off keeps the band away', { options: { dbt_mods: false, workspaceMods: true, integrationsBand: false } }, async ($: any, on: any) => {
  const { start } = await offerSession($, on, FOUND, new Map())
  await start()
  const band = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await band.find({ key: 'connect-all' })).toBeUndefined()
  await band.unmount()
})

for (const setting of [false, 'false']) {
  test(`/integrations restore reads the plugin setting ${JSON.stringify(setting)} as offers off`, async () => {
    // The host can hand a boolean setting over as text, which the test engine would refuse, so the command is run against a small stand-in for $.
    const hooks: { event: string; handler: any }[] = []
    const on: any = (event: string, ...rest: any[]) => {
      hooks.push({ event, handler: rest[rest.length - 1] })
      return Promise.resolve()
    }
    register(on, { workspaceMods: true, integrationsBand: setting } as any)
    const run = hooks.find(hook => hook.event === 'command.run')!.handler
    const store = new Map<string, unknown>()
    const $ = {
      state: {
        get: async (key: unknown) => ({ value: store.get(JSON.stringify(key)) }),
        set: async (key: unknown, value: unknown) => (store.set(JSON.stringify(key), value), { isSet: true }),
      },
      ui: { log: () => {} },
    }
    const result = await run($, { command: 'integrations', args: 'restore' }, async () => ({}))
    expect(result.text).toBe('Offers are off, so no offer shows. Turn offers on (the "Offer found integrations" plugin setting, or Settings in the desktop pane), then run /integrations restore.')
  })
}

/** The pane's drawing for a plugin setting the host handed over as it is (the test engine refuses a text one), against a small stand-in for $ that holds one found provider the person dismissed. */
async function paneWithSetting(setting: unknown, surface: 'desktop' | 'terminal') {
  const hooks: { event: string; matcher: any; handler: any }[] = []
  const on: any = (event: string, ...rest: any[]) => (hooks.push({ event, matcher: rest.length > 1 ? rest[0] : undefined, handler: rest[rest.length - 1] }), Promise.resolve())
  register(on, { workspaceMods: true, integrationsBand: setting } as any)
  const render = hooks.find(hook => hook.event === 'ui.render' && hook.matcher?.component === 'Pane')!.handler
  const kept: Record<string, unknown> = {
    status: { workspace: { name: 'Acme', tenant: 'acme', linked: true, signedIn: true }, providers: [provider('github', 'GitHub', 'detected', { source: { kind: 'cli', label: 'gh' } })] },
    dismissed: { github: 'detected|gh|' },
  }
  const $: any = {
    // A shaped atom (the status) is stored with its shape; the others as they are.
    state: { get: async (key: { key: string }) => ({ value: key.key === 'status' ? { value: kept.status, shape: 'integrations-status-4' } : kept[key.key] }), set: async () => ({ isSet: true }) },
    clock: { now: async () => 0 },
    ui: { resolve: () => ({ Box: 'Box', Text: 'Text', Button: 'Button', Select: 'Select' }) },
  }
  return render($, { component: 'Pane', requestId: PANE.requestId, surface })
}

/** Every element of a drawing with its key and its text. */
function elementsOf(node: any): { key?: string; props: any; text: string }[] {
  if (node == null || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(elementsOf)
  const kids = [...(Array.isArray(node.children) ? node.children : []), ...(node.props?.children === undefined ? [] : [node.props.children])]
  const text = kids.filter(one => typeof one === 'string').join('')
  return [{ key: node.props?.key ?? node.key, props: node.props ?? {}, text }, ...kids.flatMap(elementsOf)]
}

// The host can hand a boolean setting over as text. The pane reads it the way the band does, so Off shows as Off.
for (const setting of [false, 'false'] as const) {
  test(`the /integrations pane on the desktop shows the Select Off for the plugin setting ${JSON.stringify(setting)}`, async () => {
    const drawn = elementsOf(await paneWithSetting(setting, 'desktop'))
    expect(drawn.find(one => one.key === 'band-offers')?.props.value).toBe('off')
    expect(drawn.some(one => one.key === 'restore-offers')).toBe(false)
  })
  test(`the /integrations pane in the terminal says offers are off for the plugin setting ${JSON.stringify(setting)}`, async () => {
    const drawn = elementsOf(await paneWithSetting(setting, 'terminal'))
    expect(drawn.some(one => one.text.startsWith('Offers are off, so it stays hidden.'))).toBe(true)
    expect(drawn.some(one => one.key === 'restore-offers')).toBe(false)
  })
}

test('the /integrations pane shows the Select On for the plugin setting true held as text or as a boolean', async () => {
  for (const setting of [true, 'true', undefined]) expect(elementsOf(await paneWithSetting(setting, 'desktop')).find(one => one.key === 'band-offers')?.props.value).toBe('on')
})

test('a connected provider with no credential source on this machine is not said to be missing from it', async ($, on) => {
  const { start } = await offerSession($, on, [provider('github', 'GitHub', 'connected', { sync: 'synced', account: 'octo' }), provider('jira', 'Jira', 'not_found'), provider('linear', 'Linear', 'not_found')], new Map())
  await start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ type: 'Text', text: /Shared with acme/ })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /synced to workspace/ })).toBeUndefined()
  await pane.unmount()
})

test('a dismissal holds against the account a found credential carries, and a new account is a new offer', async ($, on) => {
  const kept = new Map<string, unknown>([['integrations-band-dismissed', { github: 'detected|gh|octo' }]])
  const found = (account: string) => provider('github', 'GitHub', 'detected', { source: { kind: 'cli', label: 'gh' }, found: { source: { kind: 'cli', label: 'gh' }, account } })
  const same = await offerSession($, on, [found('octo'), provider('jira', 'Jira', 'not_found')], kept)
  await same.start()
  const quiet = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await quiet.find({ key: 'connect-all' })).toBeUndefined()
  await quiet.unmount()
})

test('a found credential for another account than the dismissed one is a new offer', async ($, on) => {
  const kept = new Map<string, unknown>([['integrations-band-dismissed', { github: 'detected|gh|octo' }]])
  const { start } = await offerSession($, on, [provider('github', 'GitHub', 'detected', { source: { kind: 'cli', label: 'gh' }, found: { source: { kind: 'cli', label: 'gh' }, account: 'other' } }), provider('jira', 'Jira', 'not_found')], kept)
  await start()
  const again = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await again.find({ key: 'connect-all' })).toBeDefined()
  await again.unmount()
})

test('the pane says what was dismissed, and offers to show it again, while the dismissal holds', async ($, on) => {
  const kept = new Map<string, unknown>([['integrations-band-dismissed', { github: 'detected|gh|' }]])
  const { start } = await offerSession($, on, [provider('github', 'GitHub', 'detected', { source: { kind: 'cli', label: 'gh' } }), provider('jira', 'Jira', 'not_found')], kept)
  await start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ type: 'Button', text: 'Show dismissed offers (1)' })).toBeDefined()
  expect(await pane.find({ key: 'restore-offers' })).toBeDefined()
  await pane.unmount()
})

test('Dismiss is offered only beside something found; a stopped connection has no Dismiss', async ($, on) => {
  const { start } = await offerSession($, on, [provider('github', 'GitHub', 'rejected', { account: 'octo', note: 'Token rejected' }), provider('jira', 'Jira', 'not_found')], new Map())
  await start()
  const band = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await band.find({ key: 'details' })).toBeDefined()
  expect(await band.find({ key: 'dismiss' })).toBeUndefined()
  await band.unmount()
})

test('the pane mentions a dismissal only while it still holds', async ($, on) => {
  const kept = new Map<string, unknown>([['integrations-band-dismissed', { github: 'detected|GITHUB_TOKEN|' }]])
  const { start } = await offerSession($, on, [provider('github', 'GitHub', 'detected', { source: { kind: 'cli', label: 'gh' } }), provider('jira', 'Jira', 'not_found')], kept)
  await start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ type: 'Button', text: /Show dismissed offers/ })).toBeUndefined()
  expect(await pane.find({ key: 'restore-offers' })).toBeUndefined()
  await pane.unmount()
})

test('a choice that cannot be kept for later sessions says so', async ($, on) => {
  const { clock, start } = await offerSession($, on, FOUND, new Map(), true)
  const toasts: string[] = []
  on('ui.toast', (_: unknown, e: { text: string }) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  await start()
  const band = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  await band.press({ key: 'dismiss' })
  await clock.settle()
  expect(toasts.join(' ')).toMatch(/Could not save this choice/)
  await band.unmount()
})

test('an app session that is not interactive at start scans when an app attaches, once', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock } = await offerSession($, on, FOUND, kept)
  on('session.attach', (_: unknown, e: { clientId: string }) => ({ clientId: e.clientId }))
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  await clock.settle()
  const before = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await before.find({ key: 'connect-all' })).toBeUndefined()
  await before.unmount()
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await clock.settle()
  const band = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await band.find({ key: 'connect-all' })).toBeDefined()
  await band.unmount()
})

test('a second app attaching does not scan again, and a session with no attach does no scan', async ($, on) => {
  let scans = 0
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('session.attach', (_: unknown, e: { clientId: string }) => ({ clientId: e.clientId }))
  on('store.get', () => ({ value: undefined }))
  on('process.run', (_, e) => {
    if (e.argv.includes('detect')) scans++
    return { value: { exitCode: 0, stdout: JSON.stringify({ workspace: { name: 'Acme', tenant: 'acme', linked: true, signedIn: true }, providers: FOUND }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  await clock.settle()
  expect(scans).toBe(0)
  await Promise.all([$.session.attach({ surface: 'desktop', clientId: 'desktop:a' }), $.session.attach({ surface: 'desktop', clientId: 'desktop:b' })])
  await clock.settle()
  await $.session.attach({ surface: 'vscode', clientId: 'vscode:a' })
  await clock.settle()
  expect(scans).toBe(1)
})

// ---------------------------------------------------------------- desktop pane

const OPEN = 'Show dismissed offers'
const texts = async (ui: any, pattern: RegExp) => (await ui.find({ type: 'Text', text: pattern })) !== undefined

test('desktop header: signed in to a tenant with the project not linked says exactly that, with Link workspace as the one primary', async ($, on) => {
  const { start } = await offerSession($, on, FOUND, new Map(), false, { name: 'Acme', tenant: 'acme', linked: false, signedIn: true })
  await start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await texts(pane, /^Signed in to acme · this project isn't linked to a workspace$/)).toBe(true)
  expect(await texts(pane, /^Link it so Claude can use your team's knowledge, rules and warehouse connections here\.$/)).toBe(true)
  expect(await pane.find({ key: 'link-workspace' })).toMatchObject({ props: { label: 'Link workspace', variant: 'primary' } })
  expect(await pane.find({ key: 'refresh' })).toMatchObject({ props: { label: 'Rescan', variant: 'secondary' } })
  expect(await pane.find({ type: 'Text', text: /not signed in/i })).toBeUndefined()
  await pane.unmount()
})

test('desktop: the workspace list says what linking shares before one is picked, and the link keeps local memory out', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const calls: string[][] = []
  let linkEnv: Record<string, string> | undefined
  on('process.run', (_: unknown, e: { readonly argv: readonly string[]; readonly init?: { readonly env?: Record<string, string> } }) => {
    const argv = e.argv.slice(1)
    calls.push(argv)
    const reply = (body: unknown) => ({ value: { exitCode: 0, stdout: JSON.stringify(body), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    if (argv[0] === 'workspace') return reply({ ok: true, workspaces: [{ id: 7, name: 'Analytics' }] })
    if (argv[0] === 'link') {
      linkEnv = e.init?.env
      return reply({})
    }
    if (argv[1] === 'sync') return reply({ results: [] })
    return reply({ ...STATUS, workspace: { name: 'acme', tenant: 'acme', linked: false, id: null, signedIn: true } })
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await pane.press({ key: 'link-workspace' })
  await clock.settle()
  expect(await pane.find({ key: 'link-7' })).toBeDefined()
  expect(await noticeLines(pane)).toEqual(LINK_NOTICE_LINES)
  expect(calls.some(argv => argv[0] === 'link')).toBe(false)

  await pane.press({ key: 'link-7' })
  await clock.settle()
  expect(linkEnv).toEqual({ ALTIMATE_DISABLE_MEMORY: '1' })
  await pane.unmount()
})

test('desktop header: linked says which workspace and has no Link button; signed out says so and offers Sign in', async ($, on) => {
  const linked = await offerSession($, on, FOUND, new Map())
  await linked.start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await texts(pane, /^Linked to Acme$/)).toBe(true)
  expect(await pane.find({ key: 'link-workspace' })).toBeUndefined()
  expect(await pane.find({ key: 'sign-in' })).toBeUndefined()
  await pane.unmount()
})

test('desktop header: signed out says so and offers Sign in, with no Sync all', async ($, on) => {
  const { start } = await offerSession($, on, [provider('github', 'GitHub', 'connected', { sync: 'local' }), provider('jira', 'Jira', 'not_found')], new Map(), false, { name: 'Acme', tenant: null, linked: false, signedIn: false })
  await start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await texts(pane, /^Not signed in to Altimate$/)).toBe(true)
  expect(await pane.find({ key: 'sign-in' })).toMatchObject({ props: { label: 'Sign in', variant: 'primary' } })
  expect(await pane.find({ key: 'sync-everything' })).toBeUndefined()
  expect(await pane.find({ key: 'link-workspace' })).toBeUndefined()
  await pane.unmount()
})

test('desktop: Sync all is a header action only while something is unshared', async ($, on) => {
  const local = await offerSession($, on, [provider('github', 'GitHub', 'connected', { sync: 'local' }), provider('jira', 'Jira', 'not_found')], new Map())
  await local.start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ key: 'sync-everything' })).toMatchObject({ props: { label: 'Sync all', variant: 'secondary' } })
  await pane.unmount()
})

const MIXED = [
  provider('github', 'GitHub', 'rejected', { account: 'octo', source: { kind: 'env', label: 'GITHUB_TOKEN' }, note: 'Token rejected, update it' }),
  provider('jira', 'Jira', 'connected', { account: 'me@acme.io', sync: 'synced', source: { kind: 'env', label: 'JIRA_API_TOKEN' } }),
  provider('linear', 'Linear', 'detected', { source: { kind: 'env', label: 'LINEAR_API_KEY' } }),
]

test('desktop: Needs attention, Connected and Available sections with their counts, in one row layout', async ($, on) => {
  const { start } = await offerSession($, on, MIXED, new Map())
  await start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await texts(pane, /^NEEDS ATTENTION · 1$/)).toBe(true)
  expect(await texts(pane, /^CONNECTED · 1$/)).toBe(true)
  expect(await texts(pane, /^AVAILABLE · 1$/)).toBe(true)
  expect(await texts(pane, /^SETTINGS$/)).toBe(true)
  for (const name of ['attention', 'connected', 'available']) expect(await pane.find({ key: name })).toBeDefined()
  expect(await pane.find({ key: 'github-update' })).toMatchObject({ props: { label: 'Reconnect', variant: 'primary' } })
  expect(await pane.find({ key: 'jira-update' })).toMatchObject({ props: { label: 'Update', variant: 'secondary' } })
  expect(await pane.find({ key: 'jira-off' })).toMatchObject({ props: { label: 'Disconnect', plain: true } })
  expect(await pane.find({ key: 'linear-use' })).toMatchObject({ props: { label: 'Connect', variant: 'primary' } })
  expect(await pane.find({ key: 'linear-local' })).toMatchObject({ props: { label: 'Keep on this machine', variant: 'secondary' } })
  expect(await texts(pane, /^from your environment · Shared with acme$/)).toBe(true)
  expect(await texts(pane, /^from your environment$/)).toBe(false)
  expect(await texts(pane, /GITHUB_TOKEN|JIRA_API_TOKEN|via /)).toBe(false)
  await pane.unmount()
})

test('desktop: a variable name shows only inside Details', async ($, on) => {
  const { start } = await offerSession($, on, MIXED, new Map())
  await start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  for (const name of ['GITHUB_TOKEN', 'JIRA_API_TOKEN', 'LINEAR_API_KEY']) expect(await texts(pane, new RegExp(name))).toBe(false)
  await pane.press({ key: 'jira-details' })
  expect(await texts(pane, /^Credential: JIRA_API_TOKEN environment variable$/)).toBe(true)
  expect(await texts(pane, /GITHUB_TOKEN|LINEAR_API_KEY/)).toBe(false)
  await pane.press({ key: 'jira-details' })
  expect(await texts(pane, /JIRA_API_TOKEN/)).toBe(false)
  await pane.unmount()
})

test('desktop: a connected row\'s Details name its own credential, not the one found beside it', async ($, on) => {
  const { start } = await offerSession(
    $,
    on,
    [provider('github', 'GitHub', 'connected', { sync: 'synced', managed: false, source: { kind: 'browser', label: 'altimate sign-in' }, found: { source: { kind: 'env', label: 'GITHUB_TOKEN' }, account: 'other' } })],
    new Map(),
  )
  await start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await pane.press({ key: 'github-details' })
  expect(await texts(pane, /^Credential: from Altimate sign-in$/)).toBe(true)
  expect(await texts(pane, /GITHUB_TOKEN/)).toBe(false)
  await pane.unmount()
})

test('desktop: a rejected token about to expire reads as stopped working, not as an expiry', async ($, on) => {
  const now = Date.parse('2026-12-03T00:00:00Z')
  const soon = new Date(now + 12 * 86_400_000 - 3_600_000).toISOString()
  const { start } = await offerSession($, on, [provider('github', 'GitHub', 'rejected', { account: 'octo', expiresAt: soon, note: 'Token rejected' })], new Map(), false, undefined, now)
  await start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await texts(pane, /Credentials stopped working/)).toBe(true)
  expect(await texts(pane, /Expires in/)).toBe(false)
  await pane.unmount()
})

test('desktop: choosing what the plugin setting already says clears the saved choice, and a different one is kept', async ($, on) => {
  const kept = new Map<string, unknown>([['integrations-band-offer', false]])
  const { clock, start } = await offerSession($, on, FOUND, kept)
  await start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await pane.select({ key: 'band-offers', value: 'on' })
  await clock.settle()
  expect(kept.get('integrations-band-offer')).toBeNull()
  await pane.select({ key: 'band-offers', value: 'off' })
  await clock.settle()
  expect(kept.get('integrations-band-offer')).toBe(false)
  await pane.unmount()
})

test('desktop: expiry shows only under 30 days, as "in N days", and an expired one in Needs attention', async ($, on) => {
  const now = Date.parse('2026-12-03T00:00:00Z')
  const clock = mock.clock(on, { now })
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('store.get', () => ({ value: undefined }))
  const soon = new Date(now + 12 * 86_400_000 - 3_600_000).toISOString()
  const far = new Date(now + 90 * 86_400_000).toISOString()
  const past = new Date(now - 3 * 86_400_000 - 3_600_000).toISOString()
  const providers = [
    provider('github', 'GitHub', 'connected', { sync: 'synced', expiresAt: soon }),
    provider('jira', 'Jira', 'connected', { sync: 'synced', expiresAt: far }),
    provider('linear', 'Linear', 'expired', { expiresAt: past }),
  ]
  on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify({ workspace: { name: 'Acme', tenant: 'acme', linked: true, signedIn: true }, providers }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await texts(pane, /Expires in 12 days/)).toBe(true)
  expect(await texts(pane, /Expired 3 days ago/)).toBe(true)
  expect(await texts(pane, /Expires in (89|90|91)/)).toBe(false)
  await pane.unmount()
})

test('desktop: the sharing wording follows the row, and never says synced to workspace', async ($, on) => {
  const { start } = await offerSession(
    $,
    on,
    [provider('github', 'GitHub', 'connected', { sync: 'local' }), provider('jira', 'Jira', 'connected', { sync: 'pending' }), provider('linear', 'Linear', 'connected', { sync: 'blocked', note: 'workspace policy' })],
    new Map(),
    false,
    { name: 'Acme', tenant: 'acme', linked: false, signedIn: true },
  )
  await start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  for (const line of [/Only on this machine$/, /Sharing…$/, /Can't share: workspace policy$/]) expect(await texts(pane, line)).toBe(true)
  expect(await texts(pane, /synced to workspace/)).toBe(false)
  await pane.unmount()
})

test('desktop: Disconnect asks first; Cancel changes nothing and Disconnect disconnects', async ($, on) => {
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  let answer = 'Cancel'
  const asked: { question: string; options: unknown }[] = []
  on('tool.call', (_: unknown, e: any) => {
    if (e.tool !== 'AskUserQuestion') return undefined
    asked.push({ question: e.questions[0].question, options: e.questions[0].options.map((one: { label: string }) => one.label) })
    return { result: { questions: e.questions, answers: { [e.questions[0].question]: answer } } } as any
  })
  const calls = cliWith(on, [provider('github', 'GitHub', 'connected', { sync: 'synced' })], args =>
    args[0] === 'disconnect' ? { exitCode: 0, stdout: JSON.stringify({ provider: 'github', status: 'disconnected', removed: true }) } : undefined,
  )
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'github-off' })
  await clock.settle()
  expect(asked).toEqual([{ question: 'Disconnect GitHub? Claude will no longer use it in this workspace.', options: ['Disconnect', 'Cancel'] }])
  expect(calls.some(args => args[0] === 'disconnect')).toBe(false)
  answer = 'Disconnect'
  await ui.press({ key: 'github-off' })
  await clock.settle()
  expect(calls.filter(args => args[0] === 'disconnect')).toEqual([['disconnect', 'github', '--json']])
  await ui.unmount()
})

test('desktop: the Select turns the offer band off and on, over the plugin setting, and the choice is kept', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, start } = await offerSession($, on, FOUND, kept)
  await start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ key: 'band-offers' })).toMatchObject({ props: { label: 'Offer new integrations when a session starts', value: 'on' } })
  await pane.select({ key: 'band-offers', value: 'off' })
  await clock.settle()
  expect(kept.get('integrations-band-offer')).toBe(false)
  const off = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await off.find({ key: 'connect-all' })).toBeUndefined()
  await off.unmount()
  await pane.select({ key: 'band-offers', value: 'on' })
  await clock.settle()
  expect(kept.get('integrations-band-offer')).toBeNull()
  const on_ = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await on_.find({ key: 'connect-all' })).toBeDefined()
  await on_.unmount()
  await pane.unmount()
})

test('desktop: a kept Off holds in the next session, even with the plugin setting on', async ($, on) => {
  const kept = new Map<string, unknown>([['integrations-band-offer', false]])
  const { start } = await offerSession($, on, FOUND, kept)
  await start()
  const band = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await band.find({ key: 'connect-all' })).toBeUndefined()
  await band.unmount()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ key: 'band-offers' })).toMatchObject({ props: { value: 'off' } })
  await pane.unmount()
})

test('desktop: Show dismissed offers carries the count and is absent at zero', async ($, on) => {
  const kept = new Map<string, unknown>([['integrations-band-dismissed', { github: 'detected|gh|', linear: 'detected|LINEAR|' }]])
  const { start } = await offerSession($, on, [provider('github', 'GitHub', 'detected', { source: { kind: 'cli', label: 'gh' } }), provider('linear', 'Linear', 'detected', { source: { kind: 'env', label: 'LINEAR' } })], kept)
  await start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ key: 'restore-offers' })).toMatchObject({ props: { label: `${OPEN} (2)`, variant: 'secondary' } })
  await pane.unmount()
})

test('desktop: with nothing dismissed there is no Show dismissed offers button', async ($, on) => {
  const none = await offerSession($, on, [provider('jira', 'Jira', 'not_found')], new Map())
  await none.start()
  const bare = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await bare.find({ key: 'restore-offers' })).toBeUndefined()
  await bare.unmount()
})

test('/integrations posts no transcript line on an app', async ($, on) => {
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.surfaces', () => ({ value: ['desktop'] }))
  const app = await offerSession($, on, FOUND, new Map())
  await app.start()
  const quiet: any = await $.command.run({ command: 'integrations', args: '', origin: { kind: 'composer' } } as any)
  expect(quiet.text).toBeUndefined()
  await app.clock.settle()
})

test('/integrations does not say its pane opened when Claude Code could not place it', async ($, on) => {
  on('ui.open', () => ({ value: { isPlaced: false, reason: 'no room for a pane' } }))
  on('session.surfaces', () => ({ value: ['terminal'] }))
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  fakeCli(on, { connect: { exitCode: 0, body: {} } })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const reply: any = await $.command.run({ command: 'integrations', args: '', origin: { kind: 'composer' } } as any)
  expect(reply.text).toBe('Could not open Altimate integrations: Error: no room for a pane')
  await clock.settle()
})

test('/integrations on the terminal keeps its transcript line', async ($, on) => {
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.surfaces', () => ({ value: ['terminal'] }))
  const clock = mock.clock(on)
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  fakeCli(on, { connect: { exitCode: 0, body: {} } })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  const reply: any = await $.command.run({ command: 'integrations', args: '', origin: { kind: 'composer' } } as any)
  expect(reply.text).toBe('Altimate integrations opened in the side pane.')
  await clock.settle()
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`the ${surface} status line counts what is connected, found and needing attention, and never what is not found`, async ($, on) => {
    const drawn: (string | undefined)[] = []
    const clock = mock.clock(on)
    on('command.register', () => ({ value: { command: 'integrations' } }))
    on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
    on('ui.status', (_: unknown, e: { text: string | undefined }) => {
      drawn.push(e.text)
      return { value: undefined }
    })
    on('process.run', () => ({
      value: {
        exitCode: 0,
        stdout: JSON.stringify({
          workspace: { name: 'Acme', tenant: 'acme', linked: true, signedIn: true },
          providers: [provider('github', 'GitHub', 'connected', { sync: 'synced' }), provider('jira', 'Jira', 'rejected'), provider('linear', 'Linear', 'detected')],
        }),
        stderr: '', isStdoutTruncated: false, isStderrTruncated: false,
      },
    }))
    await $.session.start({ cwd: '/', surface, isInteractive: true })
    await clock.settle()
    expect(drawn.filter(Boolean).at(-1)).toBe('⚡ Altimate · 1 connected · 1 found · 1 needs attention')
  })
}

test('desktop: Show dismissed offers also brings back a band hidden with Later', async ($, on) => {
  const kept = new Map<string, unknown>([['integrations-band-dismissed', { github: 'detected|gh|' }]])
  const { clock, start } = await offerSession($, on, [provider('github', 'GitHub', 'detected', { source: { kind: 'cli', label: 'gh' } }), provider('linear', 'Linear', 'detected', { source: { kind: 'env', label: 'LINEAR' } })], kept)
  await start()
  const band = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  await band.press({ key: 'hide' })
  await clock.settle()
  expect(await band.find({ key: 'connect-all' })).toBeUndefined()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await pane.press({ key: 'restore-offers' })
  await clock.settle()
  const back = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await back.find({ key: 'connect-all' })).toBeDefined()
  await back.unmount()
  await pane.unmount()
  await band.unmount()
})

test('desktop: with offers Off there is no Show dismissed offers button, and the pane says why', async ($, on) => {
  const kept = new Map<string, unknown>([['integrations-band-dismissed', { github: 'detected|gh|' }], ['integrations-band-offer', false]])
  const { start } = await offerSession($, on, [provider('github', 'GitHub', 'detected', { source: { kind: 'cli', label: 'gh' } }), provider('jira', 'Jira', 'not_found')], kept)
  await start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ key: 'restore-offers' })).toBeUndefined()
  expect(await texts(pane, /^Offers are off, so 1 dismissed offer stays hidden\./)).toBe(true)
  await pane.unmount()
})

test('desktop: a connection is never shared with a tenant while signed out', async ($, on) => {
  const synced = [provider('github', 'GitHub', 'connected', { sync: 'synced', source: { kind: 'env', label: 'GITHUB_TOKEN' } })]
  const out = await offerSession($, on, synced, new Map(), false, { name: 'acme', tenant: 'acme', linked: false, signedIn: false })
  await out.start()
  const signedOut = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await texts(signedOut, /Shared with acme/)).toBe(false)
  expect(await texts(signedOut, /Saved in your account$/)).toBe(true)
  expect(await texts(signedOut, /Shared with/)).toBe(false)
  expect(await texts(signedOut, /^Sign in to share these connections with your team\.$/)).toBe(true)
  expect(await texts(signedOut, /Link it so/)).toBe(false)
  await signedOut.unmount()
})

test('desktop: a connection is never shared with an unnamed tenant', async ($, on) => {
  const synced = [provider('github', 'GitHub', 'connected', { sync: 'synced', source: { kind: 'env', label: 'GITHUB_TOKEN' } })]
  const unnamed = await offerSession($, on, synced, new Map(), false, { name: '', tenant: '', linked: true, signedIn: true })
  await unnamed.start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await texts(pane, /Shared with your workspace$/)).toBe(true)
  expect(await texts(pane, /Shared with $/)).toBe(false)
  await pane.unmount()
})

test('desktop: a synced connection reads saved in your account, not on this machine, while the workspace is not linked', async ($, on) => {
  const synced = [provider('github', 'GitHub', 'connected', { sync: 'synced', source: { kind: 'cli', label: 'gh' } })]
  const unlinked = await offerSession($, on, synced, new Map(), false, { name: 'acme', tenant: 'acme', linked: false, signedIn: true })
  await unlinked.start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await texts(pane, /^from gh · Saved in your account$/)).toBe(true)
  expect(await texts(pane, /Shared with|synced to workspace/)).toBe(false)
  await pane.unmount()
})

test('terminal: an expiry shows only when expired or within 30 days, and the source is not a variable name', async ($, on) => {
  const now = Date.parse('2026-12-03T00:00:00Z')
  const at = (days: number) => new Date(now + days * 86_400_000 - 3_600_000).toISOString()
  const rows = [
    provider('github', 'GitHub', 'connected', { sync: 'synced', expiresAt: at(90), source: { kind: 'env', label: 'GITHUB_TOKEN' } }),
    provider('jira', 'Jira', 'connected', { sync: 'synced', expiresAt: at(12) }),
  ]
  const session = await offerSession($, on, rows, new Map(), false, { name: 'acme', tenant: 'acme', linked: false, signedIn: true }, now)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await session.clock.settle()
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await texts(pane, /expires in 12d/)).toBe(true)
  expect(await texts(pane, /expires in (89|90)d/)).toBe(false)
  expect(await texts(pane, /from your environment · saved in your account/)).toBe(true)
  expect(await texts(pane, /GITHUB_TOKEN|synced to workspace/)).toBe(false)
  await pane.unmount()
})

test('terminal: a date already past on a connection whose state has not caught up reads expired, not "expires in"', async ($, on) => {
  const now = Date.parse('2026-12-03T00:00:00Z')
  const rows = [provider('jira', 'Jira', 'connected', { sync: 'synced', expiresAt: new Date(now - 3 * 86_400_000).toISOString() })]
  const session = await offerSession($, on, rows, new Map(), false, { name: 'acme', tenant: 'acme', linked: false, signedIn: true }, now)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await session.clock.settle()
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await texts(pane, /Expired · 3d ago/)).toBe(true)
  expect(await texts(pane, /expires in/)).toBe(false)
  await pane.unmount()
})

test('desktop: a credential expiring in 29 days and 12 hours shows its expiry, one past 30 days does not', async ($, on) => {
  const now = Date.parse('2026-12-03T00:00:00Z')
  const clock = mock.clock(on, { now })
  on('command.register', () => ({ value: { command: 'integrations' } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('store.get', () => ({ value: undefined }))
  const edge = new Date(now + 29.5 * 86_400_000).toISOString()
  const beyond = new Date(now + 30.5 * 86_400_000).toISOString()
  const providers = [
    provider('github', 'GitHub', 'connected', { sync: 'synced', expiresAt: edge }),
    provider('jira', 'Jira', 'connected', { sync: 'synced', expiresAt: beyond }),
  ]
  on('process.run', () => ({ value: { exitCode: 0, stdout: JSON.stringify({ workspace: { name: 'Acme', tenant: 'acme', linked: true, signedIn: true }, providers }), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await clock.settle()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await texts(pane, /Expires in 30 days/)).toBe(true)
  expect(await texts(pane, /Expires in 31 days/)).toBe(false)
  await pane.unmount()
})

test('/integrations dismiss is the band\'s Dismiss from the keyboard, and restore says what is offered', async ($, on) => {
  const kept = new Map<string, unknown>()
  const { clock, start } = await offerSession($, on, FOUND, kept)
  await start()
  const dismissed: any = await $.command.run({ command: 'integrations', args: 'dismiss', origin: { kind: 'composer' } } as any)
  await clock.settle()
  expect(dismissed.text).toMatch(/^Dismissed the offer to connect GitHub/)
  expect(Object.keys(kept.get('integrations-band-dismissed') as object)).toEqual(['github'])
  const again: any = await $.command.run({ command: 'integrations', args: 'dismiss', origin: { kind: 'composer' } } as any)
  expect(again.text).toBe('Nothing is offered to dismiss.')
  const restored: any = await $.command.run({ command: 'integrations', args: 'restore', origin: { kind: 'composer' } } as any)
  expect(restored.text).toBe('Showing 1 integration found: GitHub · answer the offer above')
})

test('/integrations restore with offers Off changes nothing and does not say an offer is showing', async ($, on) => {
  const kept = new Map<string, unknown>([['integrations-band-dismissed', { github: 'detected|gh|' }], ['integrations-band-offer', false]])
  const { clock, start } = await offerSession($, on, FOUND, kept)
  await start()
  const reply: any = await $.command.run({ command: 'integrations', args: 'restore', origin: { kind: 'composer' } } as any)
  await clock.settle()
  expect(reply.text).toMatch(/^Offers are off, so no offer shows\./)
  expect(kept.get('integrations-band-dismissed')).toEqual({ github: 'detected|gh|' })
})

test('terminal: Show offers again also brings back a band hidden with Later', async ($, on) => {
  const kept = new Map<string, unknown>([['integrations-band-dismissed', { github: 'detected|gh|' }]])
  const { clock, start } = await offerSession($, on, [provider('github', 'GitHub', 'detected', { source: { kind: 'cli', label: 'gh' } }), provider('linear', 'Linear', 'detected', { source: { kind: 'env', label: 'LINEAR' } })], kept)
  await start()
  const band = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  await band.press({ key: 'hide' })
  await clock.settle()
  const pane = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await pane.press({ key: 'restore-offers' })
  await clock.settle()
  const back = await $.ui.mount({ ...BAND_PROPS, surface: 'desktop' } as any)
  expect(await back.find({ key: 'connect-all' })).toBeDefined()
  await back.unmount()
  await pane.unmount()
  await band.unmount()
})

test('terminal: with offers Off the pane has no Show offers again, and says why', async ($, on) => {
  const { start } = await offerSession($, on, FOUND, new Map<string, unknown>([['integrations-band-dismissed', { github: 'detected|gh|' }], ['integrations-band-offer', false]]))
  await start()
  const off = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await off.find({ key: 'restore-offers' })).toBeUndefined()
  expect(await texts(off, /^Offers are off, so it stays hidden\./)).toBe(true)
  await off.unmount()
})

test('desktop: a connected provider with a credential found here shows its Add credentials form once, under the connected row', async ($, on) => {
  const { clock, start } = await offerSession($, on, [provider('github', 'GitHub', 'connected', { sync: 'synced', managed: false, found: { source: { kind: 'cli', label: 'gh CLI' }, account: 'octo' } }), provider('jira', 'Jira', 'not_found')], new Map())
  await start()
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await pane.press({ key: 'github-add' })
  await clock.settle()
  expect(await pane.find({ key: 'form-connected-github' })).toBeDefined()
  expect(await pane.find({ key: 'form-available-github' })).toBeUndefined()
  await pane.unmount()
})

for (const state of ['expired', 'rejected']) {
  test(`desktop: a ${state} unmanaged provider with a credential found here opens its form once, under the attention row`, async ($, on) => {
    const { clock, start } = await offerSession($, on, [provider('github', 'GitHub', state, { managed: false, found: { source: { kind: 'cli', label: 'gh CLI' }, account: 'octo' } })], new Map())
    await start()
    const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
    await pane.press({ key: 'github-add' })
    await clock.settle()
    expect(await pane.find({ key: 'form-attention-github' })).toBeDefined()
    expect(await pane.find({ key: 'form-available-github' })).toBeUndefined()
    await pane.unmount()
  })
}

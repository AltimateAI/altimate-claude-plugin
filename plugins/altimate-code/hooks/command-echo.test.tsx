import { expect, mock, test } from 'claude-code/testing'

// Every command the plugin serves, typed with an argument.
const COMMANDS = ['lineage', 'dbt-show', 'dbt-doctor', 'sql-graph', 'profile-ctes', 'target', 'defer', 'propagate', 'lineage-report', 'runs', 'integrations', 'comments', 'health', 'to-model', 'scan-cost', 'allow-scan', 'altimate-feedback']

// Claude Code records a typed command with no arguments when a hook answers it without the engine's own run, so
// `/lineage orders` reads as `/lineage` in the history. A hook that goes through `next` first keeps them.
test('every command goes through the engine run with the arguments as typed', async ($, on) => {
  const clock = mock.clock(on)
  const reached = new Map<string, string>()
  on('command.register', () => ({ value: { command: 'x' } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: 'not this test' } }))
  on('command.run', (_, e) => {
    reached.set(e.command, e.args)
    return { text: '' }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.settle()
  for (const command of COMMANDS) {
    const ran = $.command.run({ command, args: 'orders', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 200 } }).catch(() => undefined)
    await clock.settle()
    await Promise.race([ran, new Promise(done => setTimeout(done, 200))])
  }
  expect(Object.fromEntries(reached)).toEqual(Object.fromEntries(COMMANDS.map(command => [command, 'orders'])))
})

import { expect, mock, test } from 'claude-code/testing'

const ARGS = 'orders  "my model" --x'

// Every command the plugin serves, typed with an argument, in groups that each finish well inside a test's time.
const GROUPS = [
  ['lineage'],
  ['dbt-show', 'dbt-doctor', 'sql-graph'],
  ['profile-ctes', 'target'],
  ['defer', 'propagate', 'lineage-report', 'runs', 'integrations', 'comments'],
  ['health', 'to-model', 'scan-cost', 'allow-scan', 'altimate-feedback'],
]

// Claude Code records a typed command with no arguments when a hook answers it without the engine's own run, so
// `/lineage orders` reads as `/lineage` in the history. A hook that goes through `next` keeps them.
for (const [index, commands] of GROUPS.entries()) {
  test(`commands ${index + 1} of ${GROUPS.length} go through the engine run once, with the arguments as typed`, { options: { workspaceMods: true } }, async ($, on) => {
    const clock = mock.clock(on)
    const reached: string[] = []
    on('command.register', () => ({ value: { command: 'x' } }))
    on('ui.status', () => ({ value: undefined }))
    on('ui.log', () => ({ value: undefined }))
    on('process.run', () => ({ value: { exitCode: 1, stdout: '', stderr: 'not this test', isStdoutTruncated: false, isStderrTruncated: false } }))
    on('command.run', (_, e) => {
      reached.push(`${e.command} ${e.args}`)
      return { text: '' }
    })
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    await clock.settle()
    for (const command of commands) {
      const ran = $.command.run({ command, args: ARGS, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 200 } }).catch(() => undefined)
      await clock.settle()
      // Each command is awaited to its end, so a second engine run it makes later cannot slip past the count.
      await ran
      await clock.settle()
    }
    expect(reached).toEqual(commands.map(command => `${command} ${ARGS}`))
  })
}

import { expect, mock, test } from 'claude-code/testing'

import { PHASE_TIMEOUT_MS } from '../tool-chain'
import { statusRowShows } from '../clear-state.testkit'
import { DEFER_ON_NOTICE, deferEnvName, explainAdded, effective, rewriteDefer, rewriteDeferCommand, runsHere, runsInProject, statusText } from './defer'

const on = { stateDir: '/work/prod-state' }

test('dbt build -s x gets --defer --state right after the subcommand', () => {
  expect(rewriteDeferCommand('dbt build -s x', on)).toBe('dbt build --defer --state /work/prod-state -s x')
})

test('each dbt invocation in cd a && dbt run is rewritten, the rest of the line is left as it is', () => {
  expect(rewriteDeferCommand('cd a && dbt run', on)).toBe('cd a && dbt run --defer --state /work/prod-state')
  expect(rewriteDeferCommand('dbt run && dbt test | tee log', on)).toBe('dbt run --defer --state /work/prod-state && dbt test --defer --state /work/prod-state | tee log')
})

test('a quoted --directory or --project option is not followed', () => {
  expect(runsInProject('uv run "--directory=../b" dbt run', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject("uv run '--directory' ../b dbt run", '/repo/a', '/repo/a')).toBe(false)
})

test('uv run dbt test is rewritten after the subcommand, and --favor-state follows the setting', () => {
  expect(rewriteDeferCommand('uv run dbt test', { ...on, favorState: true })).toBe('uv run dbt test --defer --state /work/prod-state --favor-state')
})

test('a command with --state, --defer or --no-defer already is not changed', () => {
  expect(rewriteDeferCommand('dbt build --state ./old', on)).toBe('dbt build --state ./old')
  expect(rewriteDeferCommand('dbt build --no-defer', on)).toBe('dbt build --no-defer')
  expect(rewriteDeferCommand('DBT_STATE=./old dbt build', on)).toBe('DBT_STATE=./old dbt build')
})

test('defer off or no dbt command: no rewrite', () => {
  expect(rewriteDeferCommand('dbt build', {})).toBe('dbt build')
  expect(rewriteDeferCommand('dbt build', { stateDir: null })).toBe('dbt build')
  expect(rewriteDeferCommand('ls -la && echo dbt', on)).toBe('ls -la && echo dbt')
})

test('commands that do not defer are left without --defer, and the target goes to every command that takes one', () => {
  const both = { ...on, target: 'qa', defaultTarget: 'dev' }
  expect(rewriteDeferCommand('dbt ls -s x', on)).toBe('dbt ls -s x')
  expect(rewriteDeferCommand('dbt seed', on)).toBe('dbt seed')
  expect(rewriteDeferCommand('dbt snapshot -s x', on)).toBe('dbt snapshot --defer --state /work/prod-state -s x')
  expect(rewriteDeferCommand('dbt build -s x', on)).toBe('dbt build --defer --state /work/prod-state -s x')
  expect(rewriteDeferCommand('dbt deps', both)).toBe('dbt deps')
  expect(rewriteDeferCommand('dbt source freshness', both)).toBe('dbt source freshness')
  expect(rewriteDeferCommand('dbt docs generate', both)).toBe('dbt docs generate')
  expect(rewriteDeferCommand('dbt debug', both)).toBe('dbt debug --target qa')
  expect(rewriteDeferCommand('dbt retry', both)).toBe('dbt retry')
})

test('an inline DBT_TARGET keeps the target of that command only', () => {
  const options = { target: 'qa', defaultTarget: 'dev' }
  expect(rewriteDeferCommand('DBT_TARGET=ci dbt run', options)).toBe('DBT_TARGET=ci dbt run')
  expect(rewriteDeferCommand('DBT_TARGET=ci dbt run && dbt test', options)).toBe('DBT_TARGET=ci dbt run && dbt test --target qa')
})

test('a command for another project, by cd or --project-dir, is not rewritten', () => {
  expect(runsInProject('dbt run', '/repo/a', '/repo/a')).toBe(true)
  expect(runsInProject('cd models && dbt run', '/repo/a', '/repo/a')).toBe(true)
  expect(runsInProject('cd a && dbt run', '/repo', '/repo/a')).toBe(true)
  expect(runsInProject('cd ../b && dbt run', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('dbt run && cd ../b && dbt test', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('dbt run --project-dir ../b', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('DBT_PROJECT_DIR=../b dbt run', '/repo/a', '/repo/a')).toBe(false)
  // A folder below the project with a dbt project of its own is not this project.
  expect(runsInProject('cd nested && dbt build', '/repo/a', '/repo/a', dir => dir === '/repo/a/nested')).toBe(false)
  expect(runsInProject('dbt build', '/repo/a/nested/deeper', '/repo/a', dir => dir === '/repo/a/nested')).toBe(false)
  expect(runsInProject('cd models && dbt build', '/repo/a', '/repo/a', dir => dir === '/repo/a/nested')).toBe(true)
  // An escaped space ends the raw match early: `./a\ b` is not the project `./a`.
  expect(runsInProject('dbt run --project-dir ./a\\ b', '/repo', '/repo/a')).toBe(false)
  expect(runsInProject('dbt run', '/repo', '/repo/a')).toBe(false)
  expect(runsInProject('cd ~/other && dbt run', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('ls', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('{ cd ../b; dbt run; }', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('if cd ../b; then dbt run; fi', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('cd -P ../b && dbt run', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('cd ~/x && dbt run --project-dir /repo/a', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('pushd ../b && dbt run', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('uv run --directory ../b dbt run', '/repo/a', '/repo/a')).toBe(false)
  // The project named with --project-dir is this one when it resolves to it.
  expect(runsInProject('dbt run --project-dir a', '/repo', '/repo/a')).toBe(true)
  expect(runsInProject('dbt run --project-dir b', '/repo', '/repo/a')).toBe(false)
  expect(runsInProject('dbt run --project-dir nested', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('cd ../b; (cd ../a); dbt run', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('out=`cd ../b && dbt run`', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('cd a && dbt run --project-dir .', '/repo', '/repo/a')).toBe(true)
  expect(runsInProject('dbt run --project-dir ./models/..', '/repo/a', '/repo/a')).toBe(true)
})

test('a folder change or project named outside the dbt command itself is not trusted', () => {
  const run = (command: string) => runsInProject(command, '/repo/a', '/repo/a')
  // A project named by another command or in a comment does not vouch for a different dbt command.
  expect(run('cd ../b && dbt run --project-dir ../a && dbt test')).toBe(false)
  expect(run('cd ../b; echo --project-dir ../a; dbt run')).toBe(false)
  expect(run('dbt run # --project-dir ../a')).toBe(false)
  // Folder changes that are not followed leave the folder unknown.
  expect(run('cd && dbt run')).toBe(false)
  expect(run('popd && dbt run')).toBe(false)
  expect(run('command cd ../b && dbt run')).toBe(false)
  expect(run('env -C ../b dbt run')).toBe(false)
  expect(run('env --chdir=../b dbt run')).toBe(false)
  expect(run('cd ./$SUB && dbt run')).toBe(false)
  expect(run('cd `pwd`/../b && dbt run')).toBe(false)
  expect(run("command 'cd' ../b && dbt run")).toBe(false)
  expect(run('env "-C" ../b dbt run')).toBe(false)
  expect(run('dbt run "--project-dir" ../b')).toBe(false)
  expect(run('cd "\'.\'"/.. && dbt run')).toBe(false)
  expect(run('cd "a"/.. && dbt run')).toBe(false)
  expect(run('popd; dbt run')).toBe(false)
  expect(run('cd\ndbt run')).toBe(false)
  expect(run('cd ../b && dbt ls <(cd ../a; dbt ls)')).toBe(false)
  expect(run('cd models && dbt run')).toBe(true)
})

test('DBT_STATE or DBT_TARGET exported earlier in the line is left alone, and an inner invocation keeps its place', () => {
  expect(rewriteDeferCommand('export DBT_STATE=/mine && dbt build', on)).toBe('export DBT_STATE=/mine && dbt build')
  expect(rewriteDeferCommand('export OTHER=x DBT_STATE=/mine DBT_TARGET=prod && dbt build', { ...on, target: 'qa', defaultTarget: 'dev' })).toBe('export OTHER=x DBT_STATE=/mine DBT_TARGET=prod && dbt build')
  expect(rewriteDeferCommand('export OTHER="two words" DBT_STATE=/mine && dbt build', on)).toBe('export OTHER="two words" DBT_STATE=/mine && dbt build')
  expect(rewriteDeferCommand('export OTHER="a;b" DBT_STATE=/mine DBT_TARGET=prod && dbt build', { ...on, target: 'qa', defaultTarget: 'dev' })).toBe('export OTHER="a;b" DBT_STATE=/mine DBT_TARGET=prod && dbt build')
  expect(rewriteDeferCommand('export DBT_TARGET=prod && dbt build', { target: 'qa', defaultTarget: 'dev' })).toBe('export DBT_TARGET=prod && dbt build')
  // The outer one holds a process substitution, which the parser cannot read, so it is left as written; the inner keeps its place.
  expect(rewriteDeferCommand('dbt build <(dbt build)', on)).toBe('dbt build <(dbt build --defer --state /work/prod-state)')
})

test('a Windows session folder, with either slash, is the project it names', () => {
  expect(runsInProject('dbt run', 'C:\\repo', 'C:/repo')).toBe(true)
  expect(runsInProject('cd models && dbt run', 'C:/repo', 'C:\\repo')).toBe(true)
  expect(runsInProject('cd C:\\other && dbt run', 'C:/repo', 'C:/repo')).toBe(false)
  expect(runsInProject('cd a && dbt run', 'C:\\repo', 'C:/repo/a')).toBe(true)
})

test('a path with spaces is quoted', () => {
  expect(rewriteDeferCommand('dbt run', { stateDir: "/my state/o'k" })).toBe(`dbt run --defer --state '/my state/o'\\''k'`)
})

test('the session target is added when the command names none, even when it is the default, since the environment may name another', () => {
  const options = { target: 'prod', defaultTarget: 'dev' }
  expect(rewriteDeferCommand('dbt run -s x', options)).toBe('dbt run --target prod -s x')
  expect(rewriteDeferCommand('dbt run -t qa', options)).toBe('dbt run -t qa')
  expect(rewriteDeferCommand('dbt run', { target: 'dev', defaultTarget: 'dev' })).toBe('dbt run --target dev')
  expect(rewriteDeferCommand('dbt run', { ...on, ...options })).toBe('dbt run --defer --state /work/prod-state --target prod')
})

test('a favor-state option the command already has is not given a second one', () => {
  const options = { ...on, favorState: true }
  expect(rewriteDeferCommand('dbt --favor-state run', options)).toBe('dbt --favor-state run --defer --state /work/prod-state')
  expect(rewriteDeferCommand('dbt run --no-favor-state', options)).toBe('dbt run --defer --state /work/prod-state --no-favor-state')
  expect(rewriteDeferCommand('dbt run', options)).toBe('dbt run --defer --state /work/prod-state --favor-state')
})

test('a tab after --project-dir, an escaped folder word and a cd that may not run are not trusted', () => {
  const run = (command: string) => runsInProject(command, '/repo/a', '/repo/a')
  expect(run('dbt run --project-dir\t../b')).toBe(false)
  expect(run('dbt run --project-dir\t../a')).toBe(true)
  expect(run('cd nested\\ project && dbt run')).toBe(false)
  expect(run('cd ../b; if false; then cd ../a; fi; dbt run')).toBe(false)
  expect(run('false && cd ../a; dbt run')).toBe(false)
  expect(run('cd ../b || cd ../a; dbt run')).toBe(false)
  expect(run('cd models && cd .. && dbt run')).toBe(true)
})

test('DBT_FAVOR_STATE keeps its own choice and does not stop the deferral', () => {
  const options = { ...on, favorState: true }
  expect(rewriteDeferCommand('DBT_FAVOR_STATE=false dbt run', options)).toBe('DBT_FAVOR_STATE=false dbt run --defer --state /work/prod-state')
  expect(rewriteDeferCommand('export DBT_FAVOR_STATE=true; dbt run', options)).toBe('export DBT_FAVOR_STATE=true; dbt run --defer --state /work/prod-state')
})

test('a cd that control flow, a pipeline, a background job or a glob may skip or redirect is not trusted', () => {
  const run = (command: string) => runsInProject(command, '/repo/a', '/repo/a')
  expect(run('cd ../b\nif false; then\n  cd ../a\nfi\ndbt run')).toBe(false)
  expect(run('if false; then echo skip; cd ../a; fi; dbt run')).toBe(false)
  expect(run('for i in; do cd ../a; done; dbt run')).toBe(false)
  expect(run('cd ../b; cd ../a | cat; dbt run')).toBe(false)
  expect(run('cd ../b; cd ../a & dbt run')).toBe(false)
  expect(run('cd nested* && dbt run')).toBe(false)
  expect(run('cd models && dbt run')).toBe(true)
})

test('a cd with a redirection before a pipe or &, a cd inside quotes and a short directory option are not trusted', () => {
  const run = (command: string) => runsInProject(command, '/repo/a', '/repo/a')
  expect(run('cd ../b; cd ../a >/dev/null | cat; dbt run')).toBe(false)
  expect(run('cd ../b; cd ../a 2>/dev/null & wait; dbt run')).toBe(false)
  expect(run("cd ../b; echo 'example; cd ../a '; dbt run")).toBe(false)
  expect(run('poetry run -C ../b dbt run')).toBe(false)
  expect(run('cd models && dbt run | tee out')).toBe(true)
})

test('a cd is trusted only as the leading `cd a && cd b &&` chain, and option text inside quotes is no option', () => {
  const run = (command: string) => runsInProject(command, '/repo/a', '/repo/a')
  expect(run('cd ../b; false &&\ncd ../a; dbt run')).toBe(false)
  expect(run('cd ../b; # example; cd ../a\ndbt run')).toBe(false)
  expect(run('cd nonexistent; cd ..; dbt run')).toBe(false)
  expect(run('cd ../b && dbt run --vars \'{"example": "--project-dir /repo/a "}\'')).toBe(false)
  expect(run('cd models && cd .. && dbt run')).toBe(true)
})

test('a background cd chain, a pushd stack word, an option value that looks like --project-dir and a project at the root are handled', () => {
  const run = (command: string) => runsInProject(command, '/repo/b', '/repo/a')
  expect(run('cd ../a && dbt run & dbt test')).toBe(false)
  expect(runsInProject('pushd ../b && pushd ../a && pushd +1 && dbt run', '/repo/a', '/repo/a')).toBe(false)
  expect(run('dbt run --exclude=--project-dir=/repo/a')).toBe(false)
  expect(runsInProject('cd models && dbt run', '/', '/', () => false)).toBe(true)
  expect(runsInProject('cd models && dbt run', '/', '/', dir => dir === '/models')).toBe(false)
})

test('a chain that may have stopped half way, a hidden cd and an option value shaped like --project-dir are not trusted', () => {
  const run = (command: string) => runsInProject(command, '/repo/b', '/repo/a')
  expect(runsInProject('cd ../b && cd missing && cd ../../a && dbt run; dbt test', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('cd ../b && cd ../missing/../a && dbt run || dbt test', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject("$'cd' ../b && dbt run", '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('dbt run --project\\\n-dir ../b', '/repo/a', '/repo/a')).toBe(false)
  expect(run('dbt run --exclude --project-dir=/repo/a')).toBe(false)
  expect(runsInProject('cd models && dbt run -s x && dbt test', '/repo/a', '/repo/a')).toBe(true)
})

test('the override decides, and the status text shows target and defer', () => {
  const state: any = { projectDir: '/p', enabled: true, favorState: false, mode: 'local', stateDir: '/work/prod', reason: null, override: null, defaultTarget: 'dev', targets: ['dev', 'prod'], target: null, failedAt: null }
  expect(statusText(state)).toBe('target: dev · defer to prod')
  expect(effective(state).stateDir).toBe('/work/prod')
  expect(effective({ ...state, override: false }).stateDir).toBeNull()
  expect(statusText({ ...state, override: false, target: 'prod' })).toBe('target: prod (set by /target)')
  expect(statusText({ ...state, projectDir: null })).toBeNull()
})

test('the status line is label and value; defer is named by the environment it reads from', () => {
  const base: any = { projectDir: '/p', enabled: true, favorState: false, mode: 'local', stateDir: '/work/prod-state', reason: null, override: null, defaultTarget: 'dev', targets: ['dev', 'prod'], target: null, failedAt: null }
  expect(statusText(base)).toBe('target: dev · defer to prod')
  // Defer off shows nothing about defer; no override shows the default.
  expect(statusText({ ...base, enabled: false })).toBe('target: dev')
  expect(statusText({ ...base, override: false })).toBe('target: dev')
  // A /target equal to the default is just the target.
  expect(statusText({ ...base, target: 'dev' })).toBe('target: dev · defer to prod')
  expect(statusText({ ...base, target: 'prod' })).toBe('target: prod (set by /target) · defer to prod')
  expect(statusText({ ...base, stateEnv: 'staging' })).toBe('target: dev · defer to staging')
  expect(statusText(base)).not.toMatch(/session|\/work|dbt /)
})

test('the environment name: the manifest, else the folder without -state, else "state", never a path', () => {
  expect(deferEnvName('prod', '/work/other-state')).toBe('prod')
  expect(deferEnvName(null, '/work/prod-state')).toBe('prod')
  expect(deferEnvName(undefined, '/work/prod-state/')).toBe('prod')
  expect(deferEnvName(null, '/work/upstate')).toBe('upstate')
  expect(deferEnvName(null, '/work/estate')).toBe('estate')
  expect(deferEnvName(null, '/work/prod_state')).toBe('prod_state')
  expect(deferEnvName(null, '/work/state')).toBe('state')
  expect(deferEnvName(null, '/work/-state')).toBe('state')
  expect(deferEnvName(null, null)).toBe('state')
  expect(deferEnvName('/etc/passwd', '/work/qa-state')).toBe('qa')
  expect(deferEnvName(null, 'C:\\work\\prod-state')).toBe('prod')
})

test('the flags a command got are explained, defer by what it reads from', () => {
  expect(explainAdded('--defer --state prod-state --favor-state', 'prod')).toBe('--defer --state prod-state --favor-state (reads unselected models from prod, even if built locally)')
  expect(explainAdded('--defer --state prod-state; --target prod', 'prod')).toBe('--defer --state prod-state (reads unbuilt models from prod); --target prod')
  expect(explainAdded('--target prod', 'prod')).toBe('--target prod')
  expect(explainAdded("--defer --state '/my state/o'\\''k' --favor-state; --target prod", 'prod')).toBe("--defer --state '/my state/o'\\''k' --favor-state (reads unselected models from prod, even if built locally); --target prod")
  expect(DEFER_ON_NOTICE('prod')).toBe("Defer is on: models you haven't built in dev are read from prod. /defer off to stop.")
  expect(DEFER_ON_NOTICE('prod', 'staging', true)).toBe('Defer is on: models outside your selection are read from prod, even ones built in staging. /defer off to stop.')
  expect(DEFER_ON_NOTICE('prod', 'staging')).toBe("Defer is on: models you haven't built in staging are read from prod. /defer off to stop.")
})

const ROOT = '/repo'
/** The session's folder, answered by the fake host. */
let cwd = ROOT
/** Held while set: the project's defer setting read, and the Bash command itself. */
/** The toasts shown, and the files of the state folder the fake host holds. */
const toasts: string[] = []
let stateFiles: Record<string, string> = {}
let holdRead: Promise<void> | null = null
let holdBash: Promise<void> | null = null

/** A dbt project at /repo whose defer setting the CLI reports as `answer`; Bash commands are recorded. */
function start($: any, on: any, answer: Record<string, unknown>, fail: { times: number } = { times: 0 }, projects: string[] = [ROOT]) {
  const bash: string[] = []
  const statuses: (string | undefined)[] = []
  const reads: string[] = []
  toasts.length = 0
  const clock = mock.clock(on)
  on('command.register', (_: unknown, e: any) => ({ value: { command: e.name } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('session.root', () => ({ value: ROOT }))
  cwd = ROOT
  holdRead = null
  holdBash = null
  stateFiles = {}
  on('session.cwd', () => ({ value: cwd }))
  on('ui.toast', (_: unknown, e: { text: string }) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('fs.read', (_: unknown, e: { path: string }) => {
    if (!(e.path in stateFiles)) throw new Error('no such file')
    return { value: stateFiles[e.path] }
  })
  on('fs.exists', (_: unknown, e: { path: string }) => ({ value: projects.some(dir => e.path === `${dir}/dbt_project.yml`) }))
  on('process.run', async (_: unknown, e: { readonly argv: readonly string[] }) => {
    if (!e.argv.includes('dbt_defer_state')) return { value: { exitCode: 0, stdout: '{}', stderr: '' } }
    reads.push(e.argv.join(' '))
    await holdRead
    if (fail.times-- > 0) return { value: { exitCode: 1, stdout: '', stderr: 'not ready' } }
    return {
    value: { exitCode: 0, stdout: JSON.stringify({ status: 'success', output: '', metadata: { success: true, ...answer } }), stderr: '' },
  }
  })
  on('ui.status', (_: unknown, e: any) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('tool.call', async (_: unknown, e: any) => {
    bash.push(e.command)
    await holdBash
    return { result: { ok: true } }
  })
  return { bash, statuses, reads, clock }
}

const DEFER = { enabled: true, favorState: true, mode: 'local', stateDir: '/work/prod-state', defaultTarget: 'dev', targets: ['dev', 'prod'] }

test('through the plugin, Claude’s dbt commands run with --defer --state when the project setting is on', async ($, on) => {
  const seen = start($, on, DEFER)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'dbt build -s x' })
  await $.tool.call({ tool: 'Bash', command: 'dbt build --state ./mine' })
  expect(seen.bash).toEqual(['dbt build --defer --state /work/prod-state --favor-state -s x', 'dbt build --state ./mine'])
  expect(await statusRowShows($, /target: dev · defer to prod/)).toBe(true)
  expect(seen.statuses.filter(Boolean)).toEqual([])
})

test('a dbt project below the project, even under dbt_packages, keeps its own settings; the shell folder from an earlier cd counts', async ($, on) => {
  const seen = start($, on, DEFER, { times: 0 }, [ROOT, `${ROOT}/dbt_packages/pkg`, `${ROOT}/nested`])
  on('fs.list', (_: unknown, e: { path: string }) => ({ value: e.path === ROOT ? [{ name: 'nested', kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false }, { name: 'dbt_packages', kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false }] : e.path === `${ROOT}/dbt_packages` ? [{ name: 'pkg', kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false }] : [] }))
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'cd nested && dbt build' })
  cwd = `${ROOT}/dbt_packages/pkg`
  await $.tool.call({ tool: 'Bash', command: 'dbt build' })
  cwd = `${ROOT}/models`
  await $.tool.call({ tool: 'Bash', command: 'dbt build' })
  expect(seen.bash).toEqual(['cd nested && dbt build', 'dbt build', 'dbt build --defer --state /work/prod-state --favor-state'])
})

test('/defer off stops the rewrite for the session, /defer on brings it back, /target adds --target', async ($, on) => {
  const seen = start($, on, DEFER)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  const run = (command: string, args: string) => $.command.run({ command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })

  expect((await run('defer', 'off')).text).toContain('Defer: off')
  await $.tool.call({ tool: 'Bash', command: 'dbt run' })
  expect((await run('defer', 'on')).text).toContain('Defer: on, reading unbuilt models from prod')
  expect((await run('target', 'prod')).text).toContain('Target: prod (set by /target)')
  await $.tool.call({ tool: 'Bash', command: 'dbt run' })
  expect((await run('target', 'nope')).text).toContain('No target "nope"')
  expect((await run('defer', 'status')).text).toContain('(state in prod-state/), favoring it')
  expect(seen.bash).toEqual(['dbt run', 'dbt run --defer --state /work/prod-state --favor-state --target prod'])
})

test('the one-time notice waits for the first command to apply: /target as the first command names that target, /defer off announces nothing', async ($, on) => {
  start($, on, DEFER)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  const run = (command: string, args: string) => $.command.run({ command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  await run('defer', 'off')
  expect(toasts.filter(text => text.startsWith('Defer is on'))).toEqual([])
  await run('target', 'prod')
  await run('defer', 'on')
  expect(toasts.filter(text => text.startsWith('Defer is on'))).toEqual(['Defer is on: models outside your selection are read from prod, even ones built in prod. /defer off to stop.'])
})

test('a first command that answered without announcing leaves the notice to the next dbt command', async ($, on) => {
  start($, on, DEFER)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'target', args: 'nope', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  expect(toasts.filter(text => text.startsWith('Defer is on'))).toEqual([])
  await $.tool.call({ tool: 'Bash', command: 'dbt run' })
  expect(toasts.filter(text => text.startsWith('Defer is on')).length).toBe(1)
})

test('a first dbt command with a target of its own does not announce the session target', async ($, on) => {
  start($, on, DEFER)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'dbt run --target qa' })
  await $.tool.call({ tool: 'Bash', command: 'dbt run -tqa' })
  await $.tool.call({ tool: 'Bash', command: 'dbt run "--target" qa' })
  await $.tool.call({ tool: 'Bash', command: 'dbt run --target "$T"' })
  expect(toasts.filter(text => text.startsWith('Defer is on'))).toEqual([])
  await $.tool.call({ tool: 'Bash', command: 'dbt run' })
  expect(toasts.filter(text => text.startsWith('Defer is on')).length).toBe(1)
})

test('a first dbt command that turns defer off or names its own state does not announce defer', async ($, on) => {
  start($, on, DEFER)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'dbt run --no-defer' })
  await $.tool.call({ tool: 'Bash', command: 'dbt run --defer --state /work/qa-state' })
  expect(toasts.filter(text => text.startsWith('Defer is on'))).toEqual([])
  await $.tool.call({ tool: 'Bash', command: 'dbt run' })
  expect(toasts.filter(text => text.startsWith('Defer is on')).length).toBe(1)
})

test("the notice follows the command's own favor-state choice", async ($, on) => {
  start($, on, DEFER)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'dbt run -s child --no-favor-state' })
  expect(toasts.filter(text => text.startsWith('Defer is on'))).toEqual(["Defer is on: models you haven't built in dev are read from prod. /defer off to stop."])
})

test('an explicit --favor-state in the command gives the favoring notice', async ($, on) => {
  start($, on, { ...DEFER, favorState: false })
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'dbt run -s child --favor-state' })
  expect(toasts.filter(text => text.startsWith('Defer is on'))).toEqual(['Defer is on: models outside your selection are read from prod, even ones built in dev. /defer off to stop.'])
})

test('with defer off in the project nothing is rewritten and /defer on says why it cannot', async ($, on) => {
  const seen = start($, on, { enabled: false, mode: 'none', defaultTarget: 'dev', targets: ['dev'] })
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'dbt run' })
  const reply = await $.command.run({ command: 'defer', args: 'on', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  expect(reply.text).toContain('cannot be turned on')
  expect(seen.bash).toEqual(['dbt run'])
})

test('a configured but switched-off setting can be turned on for the session', async ($, on) => {
  const seen = start($, on, { ...DEFER, enabled: false })
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'dbt run' })
  const run = (command: string, args: string) => $.command.run({ command, args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  expect((await run('defer', 'on')).text).toContain('Defer: on, reading unbuilt models from prod')
  await $.tool.call({ tool: 'Bash', command: 'dbt run' })
  expect(seen.bash).toEqual(['dbt run', 'dbt run --defer --state /work/prod-state --favor-state'])
})

test('a dbt command for another project is left as it is', async ($, on) => {
  const seen = start($, on, DEFER)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'cd ../other && dbt run' })
  await $.tool.call({ tool: 'Bash', command: 'dbt run --project-dir ../other' })
  await $.tool.call({ tool: 'Bash', command: 'cd models && dbt run' })
  expect(seen.bash).toEqual(['cd ../other && dbt run', 'dbt run --project-dir ../other', 'cd models && dbt run --defer --state /work/prod-state --favor-state'])
})

test('the setting is read once, on the first dbt command, and a command without dbt reads nothing', async ($, on) => {
  const seen = start($, on, DEFER)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(seen.reads).toEqual([])
  await $.tool.call({ tool: 'Bash', command: 'dbt run' })
  await $.tool.call({ tool: 'Bash', command: 'dbt test' })
  expect(seen.reads.length).toBe(1)
})

test('a read that failed is tried again after a minute, not for the rest of the session', async ($, on) => {
  const seen = start($, on, DEFER, { times: 1 })
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'dbt run' })
  await $.tool.call({ tool: 'Bash', command: 'dbt run' })
  await seen.clock.advance(61_000)
  await $.tool.call({ tool: 'Bash', command: 'dbt run' })
  expect(seen.bash).toEqual(['dbt run', 'dbt run', 'dbt run --defer --state /work/prod-state --favor-state'])
  expect(seen.reads.length).toBe(2)
})

test('a new session clears the status line and the overrides of the one before', async ($, on) => {
  const seen = start($, on, DEFER)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'target', args: 'prod', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } })
  expect(await statusRowShows($, /target: prod \(set by \/target\)/)).toBe(true)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  expect(await statusRowShows($, /target: prod/)).toBe(false)
  await $.tool.call({ tool: 'Bash', command: 'dbt run' })
  expect(seen.bash.at(-1)).toBe('dbt run --defer --state /work/prod-state --favor-state')
})

test('a command that only mentions dbt does not read the setting', async ($, on) => {
  const seen = start($, on, DEFER)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.tool.call({ tool: 'Bash', command: 'cat dbt_project.yml' })
  await $.tool.call({ tool: 'Bash', command: 'git commit -m "dbt"' })
  expect(seen.reads).toEqual([])
  expect(seen.bash).toEqual(['cat dbt_project.yml', 'git commit -m "dbt"'])
})

test('an invocation with a word the parser cannot read is left as it is, however the word is written', () => {
  const both = { ...on, target: 'qa', defaultTarget: 'dev' }
  for (const command of ['dbt --target "$T" run', 'dbt run --target  "$T"', 'dbt run "--target" "$T"', 'dbt run $FLAGS', 'dbt run "${FLAGS[@]}"', 'dbt run `printf -- --no-defer`', 'dbt run -t $T', 'dbt run --profiles-dir ~/.dbt']) {
    expect(rewriteDeferCommand(command, both)).toBe(command)
  }
})

test('a project word that goes on after its quotes is not one the settings are judged for', () => {
  expect(runsInProject('dbt run --project-dir "."/../b', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('DBT_PROJECT_DIR="."/../b dbt run', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('dbt run --project-dir "."', '/repo/a', '/repo/a')).toBe(true)
})

/** An engine whose dbt projects are the given folders (a link counts: exists follows it). */
const withProjects = (...dirs: string[]): any => ({ fs: { exists: async (file: string) => dirs.some(dir => file === `${dir}/dbt_project.yml`) } })

test('a dbt project of its own below the project keeps its own settings, at any depth and through a link', async () => {
  const $ = withProjects('/repo', '/repo/examples/tutorials/dbt/shop', '/repo/linked')
  expect(await runsHere($, 'cd examples/tutorials/dbt/shop && dbt build', '/repo', '/repo')).toBe(false)
  expect(await runsHere($, 'cd linked && dbt build', '/repo', '/repo')).toBe(false)
  expect(await runsHere($, 'dbt build', '/repo/examples/tutorials/dbt/shop', '/repo')).toBe(false)
  expect(await runsHere($, 'cd models && dbt build', '/repo', '/repo')).toBe(true)
  expect(await runsHere($, 'dbt build', '/repo', '/repo')).toBe(true)
})

test('on a Windows project path a nested dbt project is found in the form the command is compared in', async () => {
  const $ = withProjects('C:/repo/nested')
  expect(await runsHere($, 'cd nested && dbt build', 'C:\\repo', 'C:\\repo')).toBe(false)
  expect(await runsHere($, 'cd models && dbt build', 'C:\\repo', 'C:\\repo')).toBe(true)
})

test('a Windows --project-dir with backslashes names the project; an escaped space still does not', () => {
  expect(runsInProject('dbt run --project-dir ".\\repo"', 'C:/repo', 'C:/repo/repo')).toBe(true)
  // Unquoted, the shell eats the backslash: `.\repo` is `.repo`.
  expect(runsInProject('dbt run --project-dir .\\repo', 'C:/repo', 'C:/repo/repo')).toBe(false)
  expect(runsInProject('dbt run --project-dir "C:\\other"', 'C:/repo', 'C:/repo')).toBe(false)
  expect(runsInProject('dbt run --project-dir ./a\\ b', '/repo', '/repo/a')).toBe(false)
})

test('a flag that takes no value before --project-dir leaves it a real option, and a wrapper keeps the assignment before it', () => {
  expect(runsInProject('dbt run --full-refresh --project-dir /repo/a', '/repo/b', '/repo/a')).toBe(true)
  expect(runsInProject('dbt run --full-refresh --project-dir ../b', '/repo/a', '/repo/a')).toBe(false)
  expect(runsInProject('dbt run --exclude --project-dir=/repo/a', '/repo/b', '/repo/a')).toBe(false)
  const options = { stateDir: '/work/prod-state', favorState: true }
  expect(rewriteDeferCommand('DBT_FAVOR_STATE=false command dbt run', options)).toBe('DBT_FAVOR_STATE=false command dbt run --defer --state /work/prod-state')
  expect(rewriteDeferCommand('DBT_FAVOR_STATE=false env dbt run', options)).toBe('DBT_FAVOR_STATE=false env dbt run --defer --state /work/prod-state')
  expect(rewriteDeferCommand('echo hi; dbt run', options)).toBe('echo hi; dbt run --defer --state /work/prod-state --favor-state')
})

test('the flags the plugin adds are told: rewriteDefer names each invocation\'s, the state folder relative to the project', () => {
  const { command, added } = rewriteDefer('dbt build -s x && dbt test', { stateDir: `${ROOT}/prod`, favorState: true, target: 'dev' }, ROOT)
  expect(command).toBe(`dbt build --defer --state ${ROOT}/prod --favor-state --target dev -s x && dbt test --defer --state ${ROOT}/prod --favor-state --target dev`)
  expect(added).toEqual(['dbt build --defer --state prod --favor-state --target dev', 'dbt test --defer --state prod --favor-state --target dev'])
  expect(rewriteDefer('ls', { stateDir: `${ROOT}/prod` }, ROOT).added).toEqual([])
})

const BAND = {
  plugin: 'altimate-code',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 10, bodyColumns: 120, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const

test('Claude is told in the result, and the person in the band until the next prompt, the flags its dbt command ran with', async ($, on) => {
  start($, on, DEFER)
  on('ui.render', ($$: any, e: any) => {
    const { Box } = $$.ui.resolve(e)
    return h(Box, { key: 'engine' }) as any
  })
  on('turn.start', (_: unknown, e: { turnId: string }) => ({ turnId: e.turnId }))
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  const ran: any = await $.tool.call({ tool: 'Bash', command: 'dbt build -s x' })
  expect(ran.context).toContain('◆ dbt · this command ran as dbt build --defer --state /work/prod-state --favor-state: /defer and /target added --defer --state /work/prod-state --favor-state (reads unselected models from prod, even if built locally) (the command shown is as written), so its results are from that target and state')
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await band.find({ type: 'Text', text: 'dbt build --defer --state /work/prod-state --favor-state (reads unselected models from prod, even if built locally)' })).toBeDefined()
  await band.unmount()
  // A command the plugin left as written says nothing.
  const own: any = await $.tool.call({ tool: 'Bash', command: 'dbt build --state ./mine' })
  expect((own.context ?? []).some((line: string) => line.startsWith('◆ dbt · this command ran as'))).toBe(false)
  await $.turn.start({ turnId: 't2', prompt: 'next' } as any)
  const after = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await after.find({ type: 'Text', text: /ran as/ })).toBeUndefined()
  await after.unmount()
})

test('each call gets the flags added to it: a concurrent call that wrote the same flags itself takes none of them', async ($, on) => {
  start($, on, DEFER)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  // Claude's own command already names the flags the rewrite would add, so it is not rewritten.
  const own: any = await $.tool.call({ tool: 'Bash', command: 'dbt build --defer --state /work/prod-state --favor-state -s x', tool_use_id: 'own' })
  expect((own.context ?? []).some((line: string) => line.startsWith('◆ dbt · this command ran as'))).toBe(false)
  const ran: any = await $.tool.call({ tool: 'Bash', command: 'dbt build -s x', tool_use_id: 'rewritten' })
  expect(ran.context).toContain('◆ dbt · this command ran as dbt build --defer --state /work/prod-state --favor-state: /defer and /target added --defer --state /work/prod-state --favor-state (reads unselected models from prod, even if built locally) (the command shown is as written), so its results are from that target and state')
})

test('a rewrite the chain gave up on, which finishes while the command runs as written, tells Claude nothing about flags it never added', async ($, on) => {
  const seen = start($, on, DEFER)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  let releaseRead!: () => void
  let releaseBash!: () => void
  holdRead = new Promise<void>(resolve => (releaseRead = resolve))
  holdBash = new Promise<void>(resolve => (releaseBash = resolve))
  const call = $.tool.call({ tool: 'Bash', command: 'dbt build -s x', tool_use_id: 'late' })
  // Past the phase deadline the command runs as written; the settings read then finishes while it runs.
  await seen.clock.advance(PHASE_TIMEOUT_MS + 100)
  releaseRead()
  await seen.clock.advance(10)
  releaseBash()
  const ran: any = await call
  expect(seen.bash.at(-1)).toBe('dbt build -s x')
  expect((ran.context ?? []).some((line: string) => line.startsWith('◆ dbt · this command ran as'))).toBe(false)
})

const composer = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 120 } }
const NO_DEFER = { enabled: false, mode: 'none', defaultTarget: 'dev', targets: ['dev', 'prod'] }

test('on an app the band says what the command ran with and offers Reset target, with no slash commands', async ($, on) => {
  const seen = start($, on, NO_DEFER)
  on('session.surfaces', () => ({ value: ['desktop'] }))
  on('ui.render', ($$: any, e: any) => {
    const { Box } = $$.ui.resolve(e)
    return h(Box, { key: 'engine' }) as any
  })
  on('turn.start', (_: unknown, e: { turnId: string }) => ({ turnId: e.turnId }))
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  await $.command.run({ command: 'target', args: 'prod', ...composer })
  await $.tool.call({ tool: 'Bash', command: 'dbt build -s x' })
  expect(seen.bash.at(-1)).toBe('dbt build --target prod -s x')
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ type: 'Text', text: 'Ran with --target prod' })).toBeDefined()
  expect(await band.find({ type: 'Text', text: /\/defer|\/target/ })).toBeUndefined()
  const reset: any = await band.find({ key: 'defer-reset-target' })
  expect([reset.props.label, reset.props.variant]).toEqual(['Reset target', 'secondary'])
  await band.press({ key: 'defer-reset-target' })
  await seen.clock.settle()
  // The session's target is gone: the next command is not given one.
  await $.tool.call({ tool: 'Bash', command: 'dbt build -s y' })
  expect(seen.bash.at(-1)).toBe('dbt build -s y')
  await band.unmount()
})

test('the replies are plain words on both surfaces, with the commands that change them', async ($, on) => {
  start($, on, DEFER)
  on('session.surfaces', () => ({ value: ['desktop'] }))
  await $.session.start({ cwd: ROOT, surface: 'desktop', isInteractive: true })
  const reply = async (command: string, args: string) => ((await $.command.run({ command, args, ...composer })) as any).text
  expect(await reply('defer', 'status')).toBe('Defer: on, reading unbuilt models from prod (state in prod-state/), favoring it. Target: dev (profile default). Other targets: prod. /defer off · /target <name>')
  expect(await reply('target', 'prod')).toBe('dbt commands now use target prod. Defer: on, reading unbuilt models from prod (state in prod-state/), favoring it. Target: prod (set by /target). Other targets: dev. /defer off · /target <name>')
  expect(await reply('defer', 'off')).toBe('Defer: off. Target: prod (set by /target). Other targets: dev. /defer on · /target <name>')
  expect(await reply('target', '')).toBe('Defer: off. Target: prod (set by /target). Other targets: dev. /defer on · /target <name>')
  expect(await reply('target', 'reset')).toContain('Target back to the profile default (dev).')
})

test('the status says what the state folder was built for, from its manifest, else the run it came from', async ($, on) => {
  start($, on, DEFER)
  stateFiles = { '/work/prod-state/manifest.json': JSON.stringify({ metadata: { env: 'production' } }) }
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'defer', args: 'status', ...composer })
  expect(await statusRowShows($, /target: dev · defer to production$/)).toBe(true)
})

test('the first time defer is on in a session, one line says what it does, once', async ($, on) => {
  start($, on, DEFER)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'defer', args: 'status', ...composer })
  await $.command.run({ command: 'defer', args: 'off', ...composer })
  await $.command.run({ command: 'defer', args: 'on', ...composer })
  expect(toasts).toEqual(['Defer is on: models outside your selection are read from prod, even ones built in dev. /defer off to stop.'])
})

test('defer off at the start says nothing until /defer on', async ($, on) => {
  start($, on, NO_DEFER)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'defer', args: 'status', ...composer })
  expect(toasts).toEqual([])
})

test('the terminal status is plain sentences, and says when a target was set with /target', async ($, on) => {
  start($, on, NO_DEFER)
  await $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
  const reply = async (command: string, args: string) => ((await $.command.run({ command, args, ...composer })) as any).text
  expect(await reply('defer', 'status')).toBe('Defer: off (no production run to compare with). Target: dev (profile default). Other targets: prod. /defer status · /target <name>')
  await reply('target', 'prod')
  expect(await reply('defer', 'status')).toBe('Defer: off (no production run to compare with). Target: prod (set by /target). Other targets: dev. /defer status · /target <name>')
})

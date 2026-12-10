#!/usr/bin/env bash
# The plugin directory's mods check (MOD_CAPABILITY_USE_NOT_PLAIN), run locally: `claude plugin validate` does not run it.
# Self-tests the checker on small modules that break each rule, then checks every hooks source file.
set -u
cd "$(dirname "$0")/.."
FAILURES=0
fail() { echo "FAIL: $*"; FAILURES=$((FAILURES + 1)); }

WORK="$(mktemp -d)" && [ -d "$WORK" ] || { echo "FAIL: could not create a temp dir"; exit 1; }
trap 'rm -rf "$WORK"' EXIT
TS="${MODS_CHECK_TYPESCRIPT:-}"
if [ -z "$TS" ]; then
  npm install --silent --no-save --no-audit --no-fund --prefix "$WORK/ts" typescript@5.6.3 >/dev/null 2>&1 \
    || { echo "FAIL: could not install typescript for the mods check"; exit 1; }
  TS="$WORK/ts/node_modules/typescript"
fi
check() { node tests/mods-capability-shape.mjs "$TS" "$@"; }

# Each fixture breaks one rule and must be reported; the last one follows every rule and must pass.
mkdir -p "$WORK/fx"
cat > "$WORK/fx/helper.ts" <<'EOF'
export async function helper($: any) { await $.fs.read('a') }
EOF
cat > "$WORK/fx/imported.ts" <<'EOF'
import { helper } from './helper'
export async function go($: any) { await helper($) }
EOF
cat > "$WORK/fx/nested.ts" <<'EOF'
export async function go($: any, f: (x: unknown) => void) { f(await $.fs.read('a')) }
EOF
cat > "$WORK/fx/chained.ts" <<'EOF'
export async function go($: any) { await $.fs.read('a').catch(() => '') }
EOF
cat > "$WORK/fx/alias.ts" <<'EOF'
export async function go($: any) { const engine = $; await engine.fs.read('a') }
EOF
cat > "$WORK/fx/destructure.ts" <<'EOF'
export async function go($: any) { const { fs } = $; await fs.read('a') }
EOF
cat > "$WORK/fx/index.ts" <<'EOF'
export async function go($: any) { await $['fs'].read('a') }
EOF
cat > "$WORK/fx/shadow.ts" <<'EOF'
async function work($: any) { await $.fs.read('a') }
export async function go($: any) { await work($); const work2 = 1; { const work = work2 } }
EOF
cat > "$WORK/fx/on-line.ts" <<'EOF'
export const register = (on: any) => { if (true) on('session.start', async () => {}); }
EOF
cat > "$WORK/fx/on-bound.ts" <<'EOF'
export const register = (on: any) => { const on2 = on; on2('session.start', async () => {}) }
EOF
cat > "$WORK/fx/reassigned.ts" <<'EOF'
import { imported } from './helper'
let work = (x: any) => {}
work = imported
export function go($: any) { work($) }
EOF
cat > "$WORK/fx/inner-function.ts" <<'EOF'
function work(x: any) {}
export const go = function work($: any) { work($) }
EOF
cat > "$WORK/fx/method-alias.ts" <<'EOF'
export function go($: any) { const read = $.fs.read; read('a') }
EOF
cat > "$WORK/fx/optional.ts" <<'EOF'
export function go($: any) { $.fs?.read('a') }
EOF
cat > "$WORK/fx/optional-call.ts" <<'EOF'
export function go($: any) { $.fs.read?.('a') }
EOF
cat > "$WORK/fx/assigned-inside.ts" <<'EOF'
export function go($: any, f: (x: unknown) => void) { let out; f(out = $.fs.read('a')) }
EOF
cat > "$WORK/fx/on-shared-line.ts" <<'EOF'
export const register = (on: any, f: () => void) => {
  on('session.start', async () => {}); f()
}
EOF
cat > "$WORK/fx/logical-assign.ts" <<'EOF'
import { helper } from './helper'
function work(x: any) {}
export function go($: any) { work &&= helper; work($) }
EOF
cat > "$WORK/fx/destructure-assign.ts" <<'EOF'
import { helper } from './helper'
function work(x: any) {}
export function go($: any) { ({ helper: work } = { helper }); work($) }
EOF
cat > "$WORK/fx/for-of.ts" <<'EOF'
import { helper } from './helper'
function work(x: any) {}
export function go($: any) { for (work of [helper]) work($) }
EOF
cat > "$WORK/fx/on-optional.ts" <<'EOF'
export function register(on: any) {
  on?.('session.start', () => {})
}
EOF
cat > "$WORK/fx/cast-assign.ts" <<'EOF'
import { helper } from './helper'
function work(x: any) {}
export function go($: any) { (work as any) = helper; work($) }
EOF
cat > "$WORK/fx/renamed-param.ts" <<'EOF'
function readFile(engine: any) { return engine.fs.read('a').catch(() => '') }
export function go($: any) { return readFile($) }
EOF
cat > "$WORK/fx/destructured-param.ts" <<'EOF'
function readFile({ fs }: any) { return fs.read('a') }
export function go($: any) { return readFile($) }
EOF
cat > "$WORK/fx/re-exports.ts" <<'EOF'
export { on, $, on as listen } from './events'
export * as subscribe from './events'
EOF
cat > "$WORK/fx/re-export-namespace.ts" <<'EOF'
export * as on from './events'
EOF
cat > "$WORK/fx/property-names.ts" <<'EOF'
import { on as subscribe, $ as capability } from './events'
export { subscribe, capability }
interface Options { on: boolean; $: number }
export const adapter = { on() {}, $: 1 }
export class Switch { on = false; get $() { return 1 } }
interface on<T = string> { enabled: boolean }
interface $ {}
export class Lamp implements on<string>, $ { enabled = true }
interface Hooks extends on {}
function register(on: any) {
  on('event', () => {})
}
export { register as on, adapter as $ }
export function go($: any, options: Options) { return options.on && adapter.$ }
export type Toggle = [on: boolean, $: string]
function work(this: void, $: any) { return $.fs.read('a') }
export function run($: any) { return work($) }
let later = ($: any) => { return $.fs.read('a') }
const wrapped = (($: any) => $.fs.read('b')) satisfies Function
const generic = (<T,>($: any): Promise<T> => $.fs.read('c'))<string>
const asserted = (($: any) => $.fs.read('d'))!
export async function more($: any) { later($); await generic($); await asserted($); return wrapped($) }
type Callback = (work: string) => void
interface Runner { start(work: string): void }
abstract class Base { abstract method(work: string): void }
export type { Runner as on, Runner as $ }
export { type Runner as Starter }
declare function external(work: string): void
declare const work2: (work: string) => void
export function overloaded(work: string): void
export function overloaded(value: string) {}
export function register(on: (event: string, hook: () => void) => void, $: any) {
  type Registration = typeof on
  type Capability = typeof $
  type Files = typeof $.fs
  type Handlers<Events> = { [on in keyof Events]: Events[on] }
  on('x', () => {})
}
EOF
cat > "$WORK/fx/after-closing.ts" <<'EOF'
export function go(on: any) {
  on('x', () => {}) } console.log('other work')
EOF
cat > "$WORK/fx/after-spread.ts" <<'EOF'
function work(options: any, $: any, engine: any) { engine.fs.read('a') }
export function go($: any) { const args = [1, 2] as const; work(...args, $) }
EOF
cat > "$WORK/fx/class-extends.ts" <<'EOF'
export function go(on: any) { class Hooks extends on {} }
EOF
cat > "$WORK/fx/types-only.ts" <<'EOF'
import type { on } from './hooks'
import { type $ } from './capability'
import type onAlias = require('./hooks')
export type { on, $ }
EOF
cat > "$WORK/fx/redeclared.ts" <<'EOF'
import { helper } from './helper'
var work = ($: any) => $.fs.read('a')
var work = helper
export function go($: any) { return work($) }
EOF
cat > "$WORK/fx/import-alias.ts" <<'EOF'
namespace Helpers { export function helper(engine: any) { return engine.fs.read('a') } }
function work($: any) { return $.fs.read('a') }
export namespace Runner {
  import work = Helpers.helper
  export function go($: any) { return work($) }
}
EOF
cat > "$WORK/fx/plain.ts" <<'EOF'
import { read } from 'claude-code'
async function work($: any) {
  const root = $.plugin.root
  const pending = $.fs.read(`${root}/a`)
  const text = await pending
  await read($, 'k')
  let chosen: unknown
  ;[chosen = work] = []
  ;({ chosen = work } = {})
  await work($)
  return text
}
export const register = (on: any) => {
  on('session.start', async ($: any) => {
    await work($)
  }) /* starts the work,
    on a second line too */
}
EOF
for bad in imported nested chained alias destructure index shadow on-line on-bound reassigned inner-function method-alias optional optional-call assigned-inside on-shared-line logical-assign destructure-assign for-of on-optional cast-assign renamed-param destructured-param after-closing after-spread class-extends redeclared import-alias; do
  check "$WORK/fx/$bad.ts" >/dev/null && fail "the checker misses a $bad module"
done
out="$(check "$WORK/fx/plain.ts")" || fail "the checker reports a plain module: $out"
out="$(check "$WORK/fx/re-exports.ts" "$WORK/fx/re-export-namespace.ts")" || fail "the checker reports re-exports from another module: $out"
out="$(check "$WORK/fx/types-only.ts")" || fail "the checker reports type-only imports and exports: $out"
out="$(check "$WORK/fx/property-names.ts")" || fail "the checker reports properties named on or \$: $out"

files="$(find plugins/altimate-code/hooks \( -name '*.ts' -o -name '*.tsx' \) ! -name '*.test.*' ! -name '*.testkit.*' ! -name '*.d.ts' ! -name '*.fixture.*' | sort)"
[ "$(printf '%s\n' "$files" | grep -c 'integrations.tsx')" -eq 1 ] || fail "the hooks module was not found"
# shellcheck disable=SC2086
out="$(check $files)" || fail "mods API use the directory flags as not plain:
$out"

[ "$FAILURES" -eq 0 ] && echo ok || exit 1

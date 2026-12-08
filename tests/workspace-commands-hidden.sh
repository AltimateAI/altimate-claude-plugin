#!/usr/bin/env bash
# The static workspace commands and their hooks are disabled: they are absent from the
# plugin's command and hook directories (so /rules and /refresh-skills are not offered
# and no hook runs them), and their files are kept in disabled-workspace/.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PLUGIN="$ROOT/plugins/altimate-code"
FAILURES=0
fail() { echo "FAIL: $*"; FAILURES=$((FAILURES + 1)); }

for f in commands/rules.md commands/refresh-skills.md hooks-handlers/workspace-rules.sh hooks-handlers/refresh-skills.sh; do
  [ ! -e "$PLUGIN/$f" ] || fail "$f is still active"
  [ -f "$PLUGIN/disabled-workspace/$f" ] || fail "$f is not kept in disabled-workspace/"
done
python3 -I - "$PLUGIN/hooks/hooks.json" <<'PY' || fail "hooks.json still wires a workspace hook"
import json, sys
d = json.load(open(sys.argv[1]))
cmds = [h["command"] for es in d["hooks"].values() for e in es for h in e["hooks"]]
assert cmds, "no hooks"
assert not any("workspace-rules" in c or "refresh-skills" in c for c in cmds), cmds
assert "UserPromptSubmit" not in d["hooks"] and "Stop" not in d["hooks"]
PY
grep -q 'refresh-skills\|workspace-rules' "$PLUGIN/hooks-handlers/session-start.sh" && fail "session-start.sh still runs a disabled script"
python3 -I - "$PLUGIN/.claude-plugin/plugin.json" <<'PY' || fail "plugin.json still promises the disabled team rules"
import json, sys
assert "team rules" not in json.load(open(sys.argv[1]))["description"].lower()
PY
bash -n "$PLUGIN/hooks-handlers/session-start.sh" || fail "session-start.sh does not parse"
[ "$FAILURES" -eq 0 ] && echo "workspace-commands-hidden: all checks passed"
exit "$FAILURES"

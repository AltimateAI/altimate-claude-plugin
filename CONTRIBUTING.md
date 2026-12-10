# Contributing

Thanks for taking the time to contribute. This plugin lives in one repo (`AltimateAI/altimate-claude-plugin`) and ships a single Claude Code plugin (`altimate-code`). It uses the [altimate-code](https://github.com/AltimateAI/altimate-code) data tools through MCP when the session has them, and through the model-free `altimate tool run` CLI when it does not (for example when an organisation disallows MCP servers). Long jobs are delegated to the CLI agent, which uses the CLI's separate configured LLM provider.

## Quick start

1. Fork this repo and clone your fork.
2. Make your change in a topic branch off `main`.
3. Validate BOTH the marketplace and the plugin:
   ```bash
   # Validate marketplace manifest (repo root)
   claude plugin validate --strict .
   # Validate the plugin (descends into skills, catches frontmatter errors)
   claude plugin validate --strict ./plugins/altimate-code
   ```
   Both must exit clean. **Validating the repo root alone is not sufficient** — the marketplace-level validator does not descend into skills, so skill-frontmatter parse errors go undetected unless you also validate the plugin path.

   Run the shell tests (CI runs them too, on Linux and macOS):
   ```bash
   bash tests/resolve-cli.sh         # the CLI resolver block: every copy identical, resolves in bash and zsh
   bash tests/workspace-commands-hidden.sh # the disabled workspace commands and hooks stay absent
   bash tests/versions.sh             # plugin.json, marketplace.json and the newest CHANGELOG release name one version
   bash tests/mods-capability-shape.sh # the plugin directory's mods check (MOD_CAPABILITY_USE_NOT_PLAIN), which plugin validate does not run
   ```
4. Open a PR against `AltimateAI/altimate-claude-plugin:main`.

## Repo layout

```
altimate-claude-plugin/
├── .claude-plugin/
│   └── marketplace.json     # marketplace descriptor (source: ./plugins/altimate-code)
├── .github/workflows/
│   └── tests.yml            # runs tests/*.sh on Linux and macOS
├── plugins/
│   └── altimate-code/
│       ├── .claude-plugin/
│       │   └── plugin.json      # plugin manifest
│       ├── .mcp.json             # local stdio MCP server registration
│       ├── skills/
│       │   └── altimate-code/
│       │       └── SKILL.md     # MCP/delegation routing and CLI invocation
│       ├── agents/
│       │   └── analyst.md       # read-only data analyst for the MCP tools
│       ├── hooks/
│       │   ├── hooks.json       # SessionStart and PreToolUse hook config
│       │   ├── integrations.tsx # the hooks module: every function handed `$` or `on`, one commented section per feature (integrations band and pane, lineage, task impact, dbt helpers, the dbt Power User features, feedback, usage, status line, tool chain)
│       │   ├── integrations.test.tsx # its tests (claude plugin test .)
│       │   ├── *-pure.ts(x)     # the helpers of a section that take no `$` or `on` (dbt-mods-pure, lineage-pure, feedback-pure, features/*-pure)
│       │   ├── dbt-mods-core.ts # what the dbt helpers read from dbt's output and files
│       │   ├── altimate-cli.ts  # CLI version and output helpers (the calls that run the CLI are in integrations.tsx)
│       │   └── dbt-mods.test.tsx # tests, one file per section; they import from ./integrations and the *-pure files
│       ├── types/
│       │   └── index.d.ts       # types for the mod
│       ├── hooks-handlers/
│       │   ├── session-start.sh # SessionStart: capability text, mode, skill copy
│       │   ├── data-mode.sh     # MCP or CLI mode, from PATH and MCP settings
│       │   ├── sync-workspace-skills.py # copies workspace skills into .claude/skills
│       │   ├── warehouse-guard.sh # opt-in PreToolUse warehouse-client guard
│       │   └── warehouse-guard.py # its command parser
│       ├── commands/
│       │   ├── altimate.md      # /altimate-code:altimate slash command
│       │   └── review.md        # /altimate-code:review slash command
│       ├── README.md            # plugin-specific docs
│       └── CHANGELOG.md         # plugin-specific changelog
├── tests/
│   ├── resolve-cli.sh           # CLI resolver block check
│   ├── versions.sh              # plugin, marketplace and CHANGELOG name one version
│   ├── workspace-commands-hidden.sh  # disabled workspace commands stay absent
│   └── disabled-workspace/      # tests of the disabled hooks, kept for when they return
├── README.md                # repo overview
├── PRIVACY.md
├── TERMS.md
├── SECURITY.md
├── CODE_OF_CONDUCT.md
├── CONTRIBUTING.md
└── LICENSE
```

## What to change where

- **Routing behavior** (when Claude picks up the skill): edit `plugins/altimate-code/skills/altimate-code/SKILL.md` frontmatter description and/or `plugins/altimate-code/hooks-handlers/session-start.sh` `additionalContext`.
- **Direct data-question analysis**: edit `plugins/altimate-code/agents/analyst.md` (the server instructions carry the method).
- **MCP server launch**: edit `plugins/altimate-code/.mcp.json` (`altimate-code mcp serve`, read-only by default).
- **Explicit-invocation UX** (what `/altimate-code:altimate <task>` does): edit `plugins/altimate-code/commands/altimate.md`.
- **CLI invocation details** (agent selection, flags, follow-up handling): edit the workflow section in `plugins/altimate-code/skills/altimate-code/SKILL.md`.

## Frontmatter — YAML gotcha

The `description:` field in `SKILL.md` is loaded as YAML frontmatter. If your description contains literal double quotes, wrap the value in a YAML folded block scalar (`>-`) so the parser doesn't trip on the embedded quotes:

```yaml
---
name: altimate-code
description: >-
  Delegates ... "altimate" ...
---
```

`claude plugin validate --strict .` will catch a broken frontmatter with an explicit error before you push.

## Testing changes

Manually:

```bash
# From the repo root, install the plugin as a local marketplace source
claude plugin marketplace add ./
claude plugin install altimate-code@altimate-claude-plugin
# Use claude to smoke the routing you changed
```

## Components

- **Routing skill** — `plugins/altimate-code/skills/altimate-code/SKILL.md` — use the MCP tools when available, otherwise `tool run` (after `tool context`); delegate long jobs with `run`.
- **Analyst agent** — `plugins/altimate-code/agents/analyst.md` — read-only data analyst that works in both modes.
- **MCP registration** — `plugins/altimate-code/.mcp.json` — launches the local stdio server; builds without `mcp serve` fail to start it; the session stays in MCP mode and the skill falls back to `tool run`.
- **Hooks** — `plugins/altimate-code/hooks/hooks.json`:
  - SessionStart (`hooks-handlers/session-start.sh`) describes the plugin's capabilities so Claude can route to it, adds the CLI guidance when `data-mode.sh` picks the CLI mode, and copies the linked workspace's skills (`sync-workspace-skills.py`).
  - The Stop skills refresh and the team rules hooks are disabled; their scripts and the `/rules` and `/refresh-skills` commands are kept in `plugins/altimate-code/disabled-workspace/`.
  - PreToolUse (`warehouse-guard.sh`) points direct warehouse clients at `tool run`, only with `ALTIMATE_ROUTE_GUARD=1`.
  - The hooks module (`hooks/integrations.tsx`) is the only file that handles `$` and `on`: pass them only as a whole argument to a function declared in that file, write each call as `$.noun.method(...)` plainly (a statement, `await`ed or not, the value of a `const`/`let` or an assignment, or a `return`; to chain `.catch` or `.then`, or to do arithmetic on the result, hold the call in a variable first), write each registration as `on('event', hook)` on a line of its own, and keep every other binding off the names of those functions. Helpers that take neither go in a plain module beside it.
  - `tests/mods-capability-shape.sh` checks these rules locally (it installs TypeScript 5.6.3 with npm for its parser). Declare each registration's command and pane name in `integrations.tsx` too: `claude plugin validate` does not follow an imported name and lists it as `?`.
- **Tests** — `tests/*.sh` and `python3 -m pytest tests/`; run them all before a PR.
- **Command** — `plugins/altimate-code/commands/altimate.md` — `/altimate-code:altimate` slash command follows the same routing with agent-persona selection for delegation.

## Reporting bugs / requesting features

Please open a GitHub issue on this repo. For security-sensitive reports, see [SECURITY.md](./SECURITY.md).

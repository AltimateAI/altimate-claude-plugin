# Altimate Claude Plugin

The **Altimate Code** plugin for Claude Code: data mods for dbt and warehouse work. Claude gets column-level lineage, impact analysis, compile-and-validate on every model edit, query results, dbt runs, SQL graphs, CTE profiling and more, as panes and checks beside the chat.

- **Browse the mods:** [Data Mods](https://altimateai.github.io/datamods-ai/)
- **Documentation:** [Claude Plugin docs](https://help.altimate.ai/code/claude-plugin/) · [Install and setup](https://help.altimate.ai/code/claude-plugin/setup/) · [Claude mods](https://help.altimate.ai/code/claude-plugin/mods/) · [Altimate Code getting started](https://help.altimate.ai/code/getting-started/)

## Install from GitHub

Install the plugin from this repository. The copy in Anthropic's plugin directory may be an older release without the latest mods.

**1. Install Altimate Code** (Node.js 20 or later). The command installs 0.12.14, the release this plugin version was tested with; any release from 0.12.12 on works, so if you already have 0.12.14 or later, keep it:

```bash
npm install -g @altimateai/altimate-code@0.12.14
altimate-code --version
```

**2. Add this repository as a marketplace and install the plugin:**

```bash
claude plugin marketplace add AltimateAI/altimate-claude-plugin
claude plugin install altimate-code@altimate-claude-plugin
claude plugin list
```

Inside a Claude Code session, the same steps are `/plugin marketplace add AltimateAI/altimate-claude-plugin` and `/plugin install altimate-code@altimate-claude-plugin`.

**3. Start a new Claude Code session** in your dbt project.

If `claude plugin list` shows an older copy from Anthropic's directory as well, uninstall that copy with `claude plugin uninstall altimate-code@anthropic-plugin-directory` (add `--scope local` or `--scope project` if the list shows that scope). Do not use the bare name `altimate-code`: it removes the new copy, `altimate-code@altimate-claude-plugin`, instead.

## Try it

1. Open the folder that contains `dbt_project.yml` in Claude Code.
2. Run `dbt compile` so lineage has compiled SQL (this can access your warehouse).
3. Run `/lineage <model>` to open the lineage pane on one of your models.
4. Run `/dbt-show <model>` to preview its rows (this runs a warehouse query).

Or ask Claude in plain language, for example: *"Trace the revenue column in fct_orders back to its sources and show which downstream models depend on it."*

By default, each model edit Claude makes runs `dbt show --limit 1` on your warehouse. Set `dbt_mods` to false in `/config` to disable the [dbt helpers](./plugins/altimate-code/README.md#dbt-helpers), including the per-edit checks, `/dbt-show`, the Query results pane, the session-start environment doctor, `/dbt-doctor`, model context on read and failed-run help. Separate features remain available when `dbt_mods` is false, including the project health check (`dbt_health`), cost estimates (`dbt_cost_estimate`), `/sql-graph` and `/profile-ctes`.

Altimate Code's source queries are read-only by default: database-enforced on Postgres, SQLite and DuckDB, classification-only elsewhere, so use a read-only database user. This enforcement does not apply to the automatic per-edit `dbt show --limit 1`, `/dbt-show`, or any dbt command you or Claude run with your dbt profile's own credentials. `dbt_health`, `dbt_cost_estimate`, `/profile-ctes` and, for a manifest over 4 MiB, `/sql-graph` start the project's dbt adapter, which can write (that `/sql-graph` path also sends the model's compiled SQL to the Altimate backend). Up to 4 MiB, `/sql-graph` builds its graph on this machine and only its own `dbt compile` reaches the warehouse; see [How it works](./plugins/altimate-code/README.md#how-it-works) and [Data handling](./plugins/altimate-code/README.md#data-handling).

## Before you use it

Read these in the [plugin README](./plugins/altimate-code/README.md):

- [Permission prompts and `--yolo`](./plugins/altimate-code/README.md#permission-prompts-and---yolo): delegated runs edit files inside the project without asking and refuse steps that ask permission, shell commands included; `--yolo` is off by default and is your choice for one run at a time.
- [What a linked workspace saves](./plugins/altimate-code/README.md#what-a-linked-workspace-saves): what an Altimate workspace keeps, that your team shares it, and how to turn memory off.
- [Telemetry: what is sent and where](./plugins/altimate-code/README.md#telemetry-what-is-sent-and-where): the usage events and the identifiers they carry, where they go, and `ALTIMATE_TELEMETRY_DISABLED=true` to turn them off. Altimate's privacy policy: [altimate.ai/privacy](https://www.altimate.ai/privacy).

## Update

```bash
claude plugin marketplace update altimate-claude-plugin
claude plugin update altimate-code@altimate-claude-plugin
altimate --version   # 0.12.14 or later needs nothing more
```

If `altimate --version` shows a release older than 0.12.14, run `npm install -g @altimateai/altimate-code@0.12.14`. On 0.12.14 or later, keep the version you have: installing the pinned release would move you back to it. Restart Claude Code after updating. Release notes are in the [CHANGELOG](./plugins/altimate-code/CHANGELOG.md).

## More

- [Plugin README](./plugins/altimate-code/README.md): how the plugin works, settings, data handling, troubleshooting.
- [Send feedback](./plugins/altimate-code/README.md#send-feedback): `/altimate-feedback <what happened>` from a session, or [open an issue](https://github.com/AltimateAI/altimate-claude-plugin/issues).
- [CONTRIBUTING.md](./CONTRIBUTING.md)

## License & legal

MIT, see [LICENSE](./LICENSE).
Privacy: [PRIVACY.md](./PRIVACY.md) · Terms: [TERMS.md](./TERMS.md) · Security: [SECURITY.md](./SECURITY.md)

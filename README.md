# Altimate Claude Plugin

The **Altimate Code** plugin for Claude Code: data mods for dbt and warehouse work. Claude gets column-level lineage, impact analysis, compile-and-validate on every model edit, query results, dbt runs, SQL graphs, CTE profiling and more, as panes and checks beside the chat.

- **Browse the mods:** [Data Mods](https://altimateai.github.io/datamods-ai/)
- **Documentation:** [Claude Plugin docs](https://help.altimate.ai/code/claude-plugin/) · [Install and setup](https://help.altimate.ai/code/claude-plugin/setup/) · [Claude mods](https://help.altimate.ai/code/claude-plugin/mods/) · [Altimate Code getting started](https://help.altimate.ai/code/getting-started/)

## Install from GitHub

Install the plugin from this repository. The copy in Anthropic's plugin directory may be an older release without the latest mods.

**1. Install Altimate Code** (Node.js 20 or later; Altimate Code 0.12.12 or later):

```bash
npm install -g @altimateai/altimate-code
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

If `claude plugin list` shows an older copy from Anthropic's directory as well, uninstall that copy with `claude plugin uninstall <plugin-id>`, using the ID and scope the list shows (add `--scope project` or `--scope local` for a copy installed at that scope).

## Try it

1. Open the folder that contains `dbt_project.yml` in Claude Code.
2. Run `dbt compile` so lineage has compiled SQL (this can access your warehouse).
3. Run `/lineage <model>` to open the lineage pane on one of your models.
4. Run `/dbt-show <model>` to preview its rows (this runs a warehouse query).

Or ask Claude in plain language, for example: *"Trace the revenue column in fct_orders back to its sources and show which downstream models depend on it."*

Source queries are read-only by default: database-enforced on Postgres, SQLite and DuckDB, classification-only elsewhere, so use a read-only database user. A few dbt helpers start the project's dbt adapter, which can write; see [How it works](./plugins/altimate-code/README.md#how-it-works) and [Data handling](./plugins/altimate-code/README.md#data-handling).

## Update

```bash
claude plugin marketplace update altimate-claude-plugin
claude plugin update altimate-code@altimate-claude-plugin
npm install -g @altimateai/altimate-code@latest
```

Restart Claude Code after updating. Release notes are in the [CHANGELOG](./plugins/altimate-code/CHANGELOG.md).

## More

- [Plugin README](./plugins/altimate-code/README.md): how the plugin works, settings, data handling, troubleshooting.
- [Send feedback](./plugins/altimate-code/README.md#send-feedback): `/altimate-feedback <what happened>` from a session, or [open an issue](https://github.com/AltimateAI/altimate-claude-plugin/issues).
- [CONTRIBUTING.md](./CONTRIBUTING.md)

## License & legal

MIT, see [LICENSE](./LICENSE).
Privacy: [PRIVACY.md](./PRIVACY.md) · Terms: [TERMS.md](./TERMS.md) · Security: [SECURITY.md](./SECURITY.md)

# Security Policy

## Reporting a vulnerability

If you discover a security vulnerability in this plugin, please report it privately to **security@altimate.ai**. Do not open a public GitHub issue for security matters.

Include in your report:
- A description of the issue and its impact.
- Steps to reproduce.
- The plugin version (`.claude-plugin/plugin.json` → `version`) and, if relevant, the Claude Code version.

We will acknowledge receipt within 3 business days and aim to provide a status update within 10 business days.

## Data handling — what leaves your machine

This plugin's skill forwards the user's task text to the [altimate-code](https://github.com/AltimateAI/altimate-code) CLI, which then contacts the Altimate LLM gateway (or the user-configured provider) to plan and execute the work. Concretely (a summary; [PRIVACY.md](./PRIVACY.md) lists every data flow, where it goes and what identifies it):

- **User task prompt** → passed verbatim to `altimate-code run` → forwarded to Altimate's LLM gateway.
- **Warehouse queries and dbt commands** → executed locally under your credentials by the CLI; not forwarded as written, with these exceptions:
  - a query or tool call that fails: the CLI's usage telemetry sends it in masked form (string literals and sensitive values removed, table and column names kept), unless telemetry is off; see [PRIVACY.md](./PRIVACY.md#usage-telemetry);
  - `/sql-graph` on a manifest over 4 MiB: the model's compiled SQL and its parents' column metadata go to the Altimate backend; see [PRIVACY.md](./PRIVACY.md#dbt-power-user-features);
  - queries you run through `workspace_execute` in a linked project: they run on your Altimate workspace's warehouse integrations, not locally; see [PRIVACY.md](./PRIVACY.md#data-flows-for-workspace-tools).
- **Query results and file edits** → produced locally; the CLI writes an output file which the plugin surfaces back to Claude. What the CLI's agent reads reaches its configured LLM provider, and output read back into Claude Code reaches Claude Code's model provider ([PRIVACY.md](./PRIVACY.md#data-flows-when-a-task-is-delegated)).
- **Other data that leaves the machine** → in a project linked to an Altimate workspace, what delegated runs learn, memory you ask Claude to save and `altimate workspace sync` uploads ([Workspace memory](./PRIVACY.md#workspace-memory)); knowledge questions to Altimate's backend models, team comment replies and the other dbt Power User features' calls ([workspace tools](./PRIVACY.md#data-flows-for-workspace-tools), [dbt Power User features](./PRIVACY.md#dbt-power-user-features)); feedback you confirm, as a public GitHub issue ([Feedback](./PRIVACY.md#feedback)); and usage telemetry with its identifiers, unless turned off ([Usage telemetry](./PRIVACY.md#usage-telemetry)).

If you do not want prompts to leave Claude Code's process, do not install this plugin. Adding the marketplace only makes it discoverable in `/plugin`; the plugin is not installed or runnable until you explicitly `/plugin install altimate-code@altimate-claude-plugin`.

For the complete privacy policy covering the plugin and the altimate-code CLI, see [PRIVACY.md](./PRIVACY.md).

## Supported versions

Only the latest published version receives security fixes.

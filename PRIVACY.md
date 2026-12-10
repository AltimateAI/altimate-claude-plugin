# Privacy Policy — Altimate Code plugin for Claude Code

**Effective date:** November 2, 2026
**Last revised:** December 10, 2026
**Applies to:** the `altimate-code` Claude Code plugin distributed from this repository, and the data flows it initiates through the [altimate-code](https://github.com/AltimateAI/altimate-code) MCP server and CLI.

This policy supplements the Altimate AI [Privacy Policy](https://www.altimate.ai/privacy) and [Terms](https://www.altimate.ai/terms), which govern Altimate services generally. Where this document is silent, the master policy applies. Questions: **info@altimate.ai**.

---

## The short version

- When the plugin is enabled, Claude Code launches a local `altimate-code mcp serve` process for direct data tools. This requires a build containing `mcp serve`; if the server cannot start or is disallowed, the same tools run through `altimate tool run`. These direct execution paths do not run a local planning model, but workspace services may use backend models as described below.
- MCP tool results, including sampled column values and query results, enter the Claude Code conversation and therefore reach your configured model provider. Workspace tools can send requests to Altimate services, including backend models used by `ask_knowledge_base`.
- When a task **is** delegated, your task text is passed to the altimate-code CLI, which sends it to an LLM provider to plan and execute the work — the Altimate LLM Gateway by default, or a provider you configure (BYOK).
- Warehouse queries, dbt commands, and file edits run **locally on your machine, under your credentials**. Your warehouse credentials are never sent to Altimate.
- In a project linked to an Altimate workspace, the plugin copies the workspace's team skills into the project's `.claude/skills/` at session start (the hourly background refresh is switched off). Their text loads into the Claude Code conversation like any project skill. `ALTIMATE_CLAUDE_SKILL_SYNC=0` turns this off and removes the copies at the next session start.
- The plugin's dbt Power User features (team comments, the dbt run history, the cost check, project health, the SQL graph, CTE timing and the rest) read your dbt project and warehouse on this machine through the altimate-code CLI. Team comment text and dbt's model and column descriptions are added to Claude's context and so reach your model provider; `/sql-graph` builds its graph on this machine from the model's compiled SQL when the project's manifest is up to 4 MiB (the `dbt compile` it runs when that SQL is missing or stale can reach your warehouse as any compile does), and for a larger manifest sends the model's compiled SQL and its parents' column metadata to the Altimate backend through altimate-code; the history of Claude's dbt runs is kept in the plugin's local store; and five of them run altimate-code's tools with `--allow-write` without asking you (a comment reply only when you press its button). See [dbt Power User features](#dbt-power-user-features).
- The plugin counts its own use anonymously, through the altimate-code CLI's usage telemetry: one event at each session start (plugin and altimate-code versions, OS, a random install id) and one each time a panel or command opens or a gate holds or allows a command (its name and outcome). No session id, project, model, column or file names, SQL or session text, and nothing that links them to your account or to the CLI's other telemetry. `ALTIMATE_TELEMETRY_DISABLED=true` turns it off. See [Plugin usage events](#plugin-usage-events).
- `/altimate-feedback` only drafts a GitHub issue and shows it to you; nothing is sent unless you then confirm with `--confirm` (see [Feedback](#feedback)).
- Installing the plugin is an explicit act — `/plugin marketplace add` does not install it, and `/plugin install` never auto-runs. Nothing is delegated until the plugin is installed and you send a task that matches the skill.

## What the plugin does and does not do

The plugin registers a local stdio MCP server through `.mcp.json`, provides routing skills and slash commands, and runs hooks: SessionStart prints a capability description and copies the linked workspace's skills into the project (see below); the workspace-rules hooks (UserPromptSubmit, Stop and the rules part of SessionStart) and the hourly skills refresh are switched off, so nothing starts the CLI for them; an opt-in PreToolUse guard checks Bash commands locally. The server reads configured connections and runs data tools under your local credentials. The plugin opens no network connection of its own for analytics: its anonymous usage events go through the altimate-code CLI's telemetry (see [Plugin usage events](#plugin-usage-events)), which is described below.

## Data flows through MCP tools

| Data | Where it goes | Retention |
|---|---|---|
| Database credentials and connection configuration | Read locally by the MCP server to connect to your databases | Local configuration; not included in tool results |
| Schema metadata, sampled column values, and query results returned by tools | Local MCP server → Claude Code conversation → your configured model provider | Governed by Claude Code and your model provider's policies |
| Scratch tables and spilled query results | Local session storage or spill files; any content Claude reads enters the conversation and reaches your model provider | Local artifacts; conversation copies follow Claude Code and provider policies |

## dbt helpers

In a dbt project the plugin's hooks module runs the project's own dbt on this machine (`dbt show`, `dbt parse`, `dbt --version`, and `dbt debug` when you ask): after Claude edits a model, at session start, and when you press a button. Those commands connect to your warehouse with your local profile. What the helpers give Claude (dbt's errors, column names, the manifest's facts about a model, the environment check) enters the Claude Code conversation and reaches your model provider. Rows from `dbt show` that the results pane keeps (up to 50 per query, long cells cut, and the last 20 queries) stay in Claude Code's local plugin store until you press **Clear history**; they are not sent anywhere by the plugin. Bookmarked queries (at most 50) are the exception: **Clear history** keeps them and their rows. They are kept with the plugin's other saved settings in Claude Code's plugin store under the Claude Code configuration directory, in files only your user can read, and turning `dbt_mods` off does not delete them; to delete one, un-bookmark it and press **Clear history**. Set the plugin's `dbt_mods` option to false to turn the helpers off.

Opening a dbt folder runs programs the repository supplies, with no action from you: at session start the plugin runs the project's own `.venv/bin/dbt --version` (a `venv` or `Scripts\dbt.exe` too) and the Python that dbt's launcher names. Secret values from the `profiles.yml` a dbt command reads (the one its `--profiles-dir` or `DBT_PROFILES_DIR` names, else the one in the folder it ran in, the project's, or `~/.dbt`'s: the string fields of its outputs, and the env vars it names with their defaults) are removed from dbt's messages (errors, logs, the doctor's details, the failure band, Explain and Fix, and the error text kept in the query history) that the helpers show, save or send, and dbt's errors about a `profiles.yml` it cannot read, validate or render are replaced with a fixed message. Identifiers such as schema, database, dataset, project, catalog, warehouse, role and user are not treated as secrets, nor are values under 6 characters or the `type`, `threads`, `method` and `port` fields; query results and manifest facts are shown as they are. The plugin reads those values locally, keeps them in memory only, and never logs, stores or sends them. Redaction is best effort, not a guarantee about every text dbt prints: it matches those values as written, JSON-escaped and in Python's string and byte forms, including values set for the command (`NAME=value dbt …`, `env`, `export`); it cannot catch a value dbt or an adapter prints in another form (encoded, transformed or split), or one the profile builds other than through `env_var`. Other dbt errors (a missing target or profile name, a model's own missing `env_var`) are kept, since they carry no secret. Claude's own dbt commands show their output to Claude unchanged; the plugin does not alter Claude's tool results.

## dbt Power User features

The rest of the dbt Power User features run beside the chat from the plugin's hooks module. They call altimate-code's dbt tools through `altimate tool run`, or through the plugin's MCP server when it is connected, and make no model-provider call of their own. What the plugin hands to Claude enters the Claude Code conversation and reaches your model provider. Only the helpers described under [dbt helpers](#dbt-helpers) (compile and validate, the failed-run band, the query results pane and history, the doctor, and the model context below) follow the plugin's `dbt_mods` option; the features in this section have no full off switch of their own, except team comments, which run only when the `workspaceMods` setting is on (it is off by default); two partial limits are named below (`commentsInContext`, which only keeps comments out of Claude's context, and `maxScanBytes`, which only stops the automatic cost check). Their usage events are listed under [Plugin usage events](#plugin-usage-events). The end-of-task impact summary and `/lineage-report`, including their saved reports and usage events, are described under [The lineage report](#the-lineage-report).

| Feature | What it reads or runs | Where it goes |
|---|---|---|
| **Model context** (a helper) | When Claude reads a model's `.sql` file, a note built from the project's `target/manifest.json`: the model's name, materialization and relation, its parents and children and how deep they go, its tags, its description (cut at 300 characters), its tests, and up to 40 columns with their type, tests and description (each cut at 160 characters). The descriptions are whatever your dbt docs say. The note is framed as data, not instructions. | It goes with the file once per model, manifest revision, turn and agent (a subagent has its own), each time Claude reads that `.sql` file again in a new turn, and reaches your model provider. With `info_toasts` on (the default), a toast on your screen shows the model's name and materialization, with the counts of columns and tests and the depth upstream and downstream. Nothing else is sent. |
| **Team comments** (`/comments`, the band, Claude's context); only when the `workspaceMods` setting is on (off by default; off, none of this runs) | The dbt project's name (the `name:` of `dbt_project.yml`) is passed to altimate-code's `docs_share_comments` tool, which asks the Altimate service you are signed in to for the open comment threads on your team's shared dbt docs. It asks at session start (or when Claude first reads a model of a project below the session folder) and, in an interactive session, every `commentsPollSeconds` (900 by default, 30 to 86400); a session with nobody at the prompt asks once. When the service answers that you are signed out or refused, it stops polling until you press Refresh or open `/comments`; reading a file of another dbt project still asks once for that project's threads. | When Claude reads or edits a file that has open threads (a model's `.sql`, `.yml`, `.yaml` or `.py`, a `.md` or a `.csv`), one block names each thread's line, column or field, highlighted text, and its last 6 messages with the authors' names and text (a message cut at 600 characters, at most 8 threads and about 6,000 characters), and tells Claude that other people wrote it. That text enters Claude's context and reaches your model provider. The plugin setting "Team comments in Claude's context" (`commentsInContext`) off keeps it out of Claude's context; the pane still shows it. The threads and your drafts are kept in the session only, not in the plugin's store. The plugin sends a reply or resolve when you press its button in the `/comments` pane: the reply text and the thread's ids go to the Altimate service, posted under your name. Claude can also post a reply or resolve through altimate-code's CLI (`docs_share_comments` with `--allow-write`) when you ask it to and approve the write; the plugin's MCP server refuses these writes. |
| **dbt runs** (`/runs`) | After a `dbt run`, `build`, `test`, `seed`, `snapshot`, `compile`, `retry` or `clone` Claude ran, the plugin reads the project's `target/run_results.json` through `dbt_run_results` (a local read) and records the run. | Kept locally, see below. Claude gets one line per run: the subcommand, the counts, and up to 5 failed node names, as plain identifiers. |
| **Cost check** | Before a `dbt run`, `build` or `show` Claude runs that names its query (`dbt show --inline <sql>` or one plain model name), the model name or the inline SQL goes to altimate-code's `dbt_cost_estimate`, which starts the project's dbt adapter, compiles the model or SQL, and asks your warehouse, with your local profile, what the query would scan, by a BigQuery dry run. The estimated query itself is not run and no rows are read, but compiling renders Jinja, so a macro in the model that runs a query (`run_query`) does run it, and a billed warehouse bills it. With `maxScanBytes` set to 0 the automatic check estimates nothing and holds nothing; `/scan-cost <model>` asks the same for a model, and still estimates then. On any warehouse other than BigQuery, Snowflake and Databricks included, the first command makes one such call to learn there is no estimate, and another when 10 minutes have passed or the project may have changed, and a line saying there is no estimate reaches Claude. | The estimate is not sent anywhere, but it reaches Claude: a held command's refusal states it, and a command that runs under the limit gets a line such as `cost · orders would scan 2.0 GiB` with its result, so it reaches your model provider. A command that is held, or that you allow with `/allow-scan`, sends the `cost_gate` usage event. |
| **Project health** (`/health`, the band, the push gate) | At session start (a baseline) and after each turn in which Claude changed a `.sql`, `.yml` or `.yaml` file of the project (a model, or a macro or test), `dbt_health` checks the project with DataPilot, using the config file named by `healthConfigPath` when set. It runs only in an interactive session, or with "Project health blocks git push" on, and only inside a dbt project. It starts the dbt adapter, which can run `dbt deps` and a parse; its artifacts go to `.altimate-plugin/health/` inside the project's target folder (`target/` by default), with a copy of the project's `catalog.json`, so with dbt Core the project's own `manifest.json` is left alone; with dbt Fusion or dbt Cloud, which read the project's own target folder whatever path is requested, the check writes there. Per altimate-code's documentation it runs no warehouse query; the adapter start can still open a connection. | The issues are shown in the band and pane. With the push gate on, a refused `git push` names the issues, and that text enters Claude's context. |
| **SQL graph** (`/sql-graph`) | Only when you run it. With a manifest up to 4 MiB the graph is built on this machine from the model's compiled SQL in `target/` and the names in `manifest.json`. When the model has no current compiled SQL, the plugin runs `dbt compile` with the model selected as `+path:<model file>,package:<its package>` (an installed package's model as `+package:<package>,fqn:<fqn>`) and each ancestor in the manifest added as its own `--select` word, exactly (`path:<file>,package:<package>`, or `package:<package>,fqn:<fqn>` for an installed package); a model the manifest does not list, or an ancestry of more than 200 nodes, keeps the one `+<model>` selector, at the session's `/target`, with `--target-path` set to the plugin's own folder (`.altimate-plugin/sql-graph/<tag>/` inside the project's target folder (`target/` unless `target-path` names another), one `<tag>` folder for each `/target` name) and never into the project's `target/manifest.json` (it starts the dbt adapter, as any `dbt compile` does, and renders Jinja, so a macro in the model that runs a query (`run_query`) runs it on your warehouse). An engine that ignores `--target-path` (dbt Fusion, dbt Cloud) writes the compile into the project's own target folder (the one `target-path` names, `target/` by default), replacing its `manifest.json` and the compiled SQL of the selected nodes there; the plugin then reads that folder, and the pane names it and says dbt wrote there (the plugin does not avoid that write; it reads the folder and discloses it). That path makes no altimate-code tool or Altimate backend request. With a manifest over 4 MiB, which cannot be read here, the plugin runs altimate-code's `dbt_sql_graph` instead (`altimate tool run --allow-write`): it compiles the model (starting the dbt adapter), reads the column metadata of the model's parent relations from your warehouse (no table data) and asks the Altimate backend for the graph; it needs Altimate credits, and a refusal for credits says where to add them. | Up to 4 MiB: the graph leaves nothing; only the compile can reach your warehouse. Over 4 MiB: the model's compiled SQL, its dialect and a session-derived identifier go to the Altimate backend, with, for each parent relation, its database, schema, name, alias, unique id, path and columns (name, type, description and `meta`, merged with what the warehouse reports). The graph is drawn in the pane, which says it came from altimate-code. |
| **CTE timing** (`/profile-ctes`) | Only when you run it: one `dbt_cte_profile` call lists the model's CTEs, then one call per CTE runs a `SELECT COUNT(*)` over that CTE and those before it, on your warehouse with your local profile, so a model of N CTEs costs N queries, and a baseline query (`select 1 as _profile_baseline`) can run once more to measure the warehouse's own time. | The times stay in the pane. A finished profile (CTE names and line numbers, times, row counts, and for a CTE that failed, the warehouse's error message cut at 160 characters) is given to Claude with its next tool result, once, or when you press **Tell Claude** in the pane, and reaches your model provider. |
| **Raw SQL to a model** (`/to-model`) | Only when you run it: the SQL (a file you name, or your selection) and the project folder go to `dbt_map_relations`, which maps each table to a `ref()` or `source()` call. | When the command finishes it submits one prompt to Claude, holding the SQL and the replacements; that reaches your model provider. |
| **Defer and target** (`/defer`, `/target`) | `dbt_defer_state` reads the project's dbt Power User defer setting and the profile's target names. The plugin adds `--defer --state <dir>`, `--favor-state` or `--target <name>` to the dbt commands Claude runs that take them. | The plugin sends nothing for it; the setting is read through altimate-code. Claude's tool result says what the command ran as. |
| **Docs coverage and `/propagate`** | After Claude writes a column description in a model's YAML, `impact_analysis` reads the manifest locally to find the downstream columns that carry the same value; after Claude edits a model's SQL, `dbt_docs_coverage` reads the manifest for the model's undocumented columns. The offered copies are held for the session. | A line under the edit names the models and columns and goes to Claude. When you press Apply in the `/propagate` pane, one prompt naming those models and columns (with their unique ids), the project folder and the YAML file is submitted to Claude and reaches your model provider; it carries names and ids, not the description text, which Claude reads from the YAML file. |
| **Lineage pane and edit impact** | `dbt_lineage` and `impact_analysis` read the manifest locally; the pane shows the answers. A line for what an edit reaches downstream goes to Claude with the edit's result (also shown to you when `show_edit_impact` is on). | That line names models and columns and reaches your model provider. When you ask for a model (`/lineage`, a press, or `r`), and another MCP server you connected offers a `table_lineage` or `databricks_table_lineage` tool, the model's relation name (database, schema and table) is sent to that server to draw warehouse lineage, and to no other; a model the pane only followed from Claude's reads is never sent. That server's handling is its own. The pane's **Ask Claude** button (`a`) submits a prompt containing the selected model and, when selected, column name to Claude and your model provider. |

**Run records.** Each record in the dbt runs history holds the artifact's invocation id, the dbt project folder, the command as Claude ran it (with the folder it ran in) and the `dbt retry` line that Re-run failed fills in, the dbt subcommand, the elapsed time, the completion time, the counts of nodes (total, passed, failed, skipped), and up to 50 rows, failures first, each with a node's unique id, name, status, execution time and dbt's message cut at 300 characters. Messages are dbt's, as written, and can name relations or values. A secret-looking `NAME=value` in front of the command is stored as `NAME="$NAME"`, and a command whose `--vars` are recognized as holding a secret text value, or that holds a URL with a credential in it, is not recorded. This is a heuristic, not a guarantee: unquoted numbers, booleans and null values are exempt from the `--vars` check, so an all-digit password can be recorded. Do not put secrets in command arguments. The history is kept in Claude Code's plugin store under the Claude Code configuration directory, in files only your user can read, across sessions and `/clear`, and is not sent anywhere by the plugin. It holds at most 50 runs per dbt project for each folder you start Claude Code in, and about 1 MB in all; past that the oldest run of the folder with the most runs is dropped. **Re-run** and **Re-run failed** fill the prompt box with the stored command or retry line; that text reaches your model provider only if you send it. There is no expiry and no clear button, and turning `dbt_mods` off does not delete it: to remove it, delete the plugin's store data (which also makes a new install id).

**Unattended `--allow-write` runs.** altimate-code's tools that start the dbt adapter, or that change something, need write permission, which the plugin's MCP server, being read-only, does not have. The plugin runs these through `altimate tool run --allow-write` itself, without asking you: the cost check's estimate (for each dbt command described above that Claude runs, in any session, with no condition on there being someone at the prompt), project health (the baseline and the checks after Claude's edits, in an interactive session or with the push gate on), CTE timing (only when you run its command), `/sql-graph`'s `dbt_sql_graph` for a project whose manifest is over 4 MiB (only when you run its command), and posting a comment reply or resolve (only when you press its button). Starting the adapter can run `dbt deps` or a parse and refresh the artifacts under `target/`, and a CTE timing runs warehouse queries; a comment post changes your team's shared docs. The plugin passes `--allow-write` for nothing else. Everything else in this section reads only, except that `/sql-graph` runs `dbt compile` for the model and its ancestors (selected as the SQL graph entry above describes, without `--allow-write`) when the model has no current compiled SQL, which writes its artifacts only to `.altimate-plugin/sql-graph/<tag>/` inside the project's target folder (`target/` unless `target-path` names another; `<tag>` is `default`, or one folder for each `/target` name), never over the project's own (with dbt Fusion or dbt Cloud, which ignore the requested path, it writes the project's own target folder, and the pane names that folder). The plugin never removes these folders; `dbt clean` does.

## Data flows for workspace tools

Direct local data tools do not invoke a planning model. Workspace tools have the additional service flows below; delegation uses the separate provider path described later.

When workspace tools are enabled in a linked project, requests use your Altimate sign-in and workspace identity. Tool results enter the Claude Code conversation and reach its configured model provider.

| Data | Where it goes | Retention |
|---|---|---|
| Questions, SQL and other arguments sent through `workspace_context`, `workspace_skill` and `workspace_execute` (MCP, or `tool run --workspace-tools`) | Your Altimate tenant; knowledge questions (`ask_knowledge_base`) are answered by Altimate's backend models | Governed by the Altimate privacy policy and applicable service terms |
| Workspace SQL, connection identifiers, and metadata requests | Workspace engine and configured database services; results return through the tool to Claude Code | Governed by the workspace, database, Altimate service, and model-provider policies |
| Workspace metadata, knowledge, and returned results | Local tool process → Claude Code conversation → configured model provider | Governed by Claude Code and provider policies |

These service calls are separate from local CLI delegation. Configuring BYOK for delegation does not redirect workspace backend model calls. To keep these requests from being sent, do not link the project to an Altimate workspace; without a link the workspace tools send no questions or SQL; they only list your workspaces so one can be chosen.

## Data flows for workspace skills

| Data | Where it goes | Retention |
|---|---|---|
| Team skills of the linked Altimate workspace | Fetched by `altimate workspace refresh` from your Altimate tenant (only when it is run; session start does not run it) into `.altimate-code/skill/_workspace/`, then copied into `.claude/skills/` | Local files, kept out of git; removed at the next session start when the workspace drops a skill, the project is unlinked, you sign in to another account or `ALTIMATE_CLAUDE_SKILL_SYNC=0` is set. Uninstalling the plugin leaves them: delete the `.claude/skills/` folders that contain `.altimate-workspace-skill` |
| Text of a skill Claude uses | Claude Code conversation → your configured model provider | Governed by Claude Code and your model provider's policies |

Copying uses your existing Altimate sign-in. Projects altimate-code has never worked in are skipped. Set `ALTIMATE_CLAUDE_SKILL_SYNC=0` to turn copying off and remove the copies.

## Your skill and knowledge requests

Only when the `workspaceMods` setting is on: in an interactive session the plugin runs `altimate workspace review decisions` at session start and every 15 minutes. The local CLI asks your Altimate workspace for the review status of the skills and knowledge bases you sent for review, using your existing sign-in, and the plugin shows each new decision as a toast.

| Data | Where it goes | Retention |
|---|---|---|
| Your requests' status, the reviewer's name and their reason | Read by the local CLI from your Altimate workspace; shown as a toast | The decisions and which of them were shown are kept in altimate-code's state directory (`$XDG_STATE_HOME/altimate-code/workspace-reviews/`), per account and workspace, the 50 most recent |

Nothing is sent but the request for your own requests' status. Signed out, with workspaces off or in a project that is not linked, no request is made.

## Workspace rules

The workspace-rules hooks (pulling team rules into the session, recording corrections, drafting proposed rules) and the `/altimate-code:rules` and `/altimate-code:refresh-skills` commands are switched off in this version of the plugin: their scripts are kept in `plugins/altimate-code/disabled-workspace/` and nothing registers or runs them, so the plugin starts no CLI call, hands over no message or transcript, and sends no rules telemetry for them. What plugin 1.5.0 to 1.8.4 did there is described in this file's earlier versions.

The delegation path below runs only when the delegation skill or the `/altimate-code:altimate` command fires and invokes the locally installed altimate-code CLI.

## The lineage report

The column impact report is one HTML file that the plugin writes to the project's `target/.altimate-lineage/` and opens in your browser. The page loads nothing from the network: its content-security policy allows only its own inline script and style.

To learn whether the report gets used, the plugin asks the local altimate-code CLI (`altimate-code tool report-event`) to send one usage event, `lineage_report`, at each of these steps:
- the summary was shown;
- **Open report** was pressed;
- `/lineage-report` was run;
- the report was built, failed to build, or found no browser.

Each event carries the step and the Claude Code session id (`claude:<id>`) only: no model, column, file or project names. It goes through Altimate's usage telemetry, described in [Usage telemetry](#usage-telemetry), and that section's opt-out turns it off; with `ALTIMATE_TELEMETRY_DISABLED` set, the plugin does not start the CLI for it. With an altimate-code that predates the command, nothing is sent.

## Feedback

`/altimate-feedback` drafts a GitHub issue for this plugin's repository. **Nothing is sent when you run it**: it shows you the exact title and body, and only `/altimate-feedback --confirm` sends them. The draft is kept in memory until then and is dropped when you discard or replace it, or the session ends. The plugin does not start `gh` or open a browser before you confirm.

The issue holds your own words (with the dbt profile's secret values, tokens, passwords, connection-string credentials and paths under your home folder cut out) and these facts: the plugin's version, altimate-code's version and binary name (not its path), the Claude Code version, the OS, dbt-core, adapter and Python versions when the dbt doctor has run, and the plugin's on/off settings. With `--with-error` it also holds the kind of the last error the plugin met: only the error's type and code (for example `Database Error`, `ENOENT`) and a few fixed phrases are kept, none of the message, so no file path, SQL, or project, model, relation or column name comes with it. The plugin collects no file paths, SQL, or project, model or column names; if you write them in your description they are included (a home-folder path is cut out when it is quoted or has no space in a folder name), so check the draft.

After you confirm, the text goes to GitHub: through `gh issue create`, signed in as you, or through a prefilled link you open and submit yourself. The issue is public on [AltimateAI/altimate-claude-plugin](https://github.com/AltimateAI/altimate-claude-plugin/issues) and subject to GitHub's terms and privacy statement. Altimate receives it as any public issue; the plugin sends nothing to Altimate's services for this command. Before creating the issue with `gh`, the plugin runs `gh auth status` and `gh label list` for that repository, which contact GitHub with your sign-in but carry none of the draft. The plugin never signs you in to `gh`.

## Plugin usage events

To count installs, active use and which features are used, the plugin asks the local altimate-code CLI (`altimate-code tool report-event`) to send these events through Altimate's usage telemetry, described in [Usage telemetry](#usage-telemetry). The plugin itself contacts no server for them.

| Event | When | Fields |
|---|---|---|
| `plugin_session_start` | Each time Claude Code starts a session with the plugin enabled | `plugin_version`; `altimate_code_version` (added by the CLI); `host_os` (the plugin passes it as `--os`): `macos`, `linux`, `windows`, `wsl` or `unknown`; `install_id` |
| `plugin_feature_used` | A panel or command opens: `/lineage` or the summary's **Open lineage** (`lineage`), `/dbt-show` (`dbt_show`), `/profile-ctes` (`profile_ctes`), `/scan-cost` (`scan_cost`), `/comments` or the band's **Open** (`comments`), `/sql-graph` (`sql_graph`), `/health` (`health`), `/runs` (`runs`), `/to-model` (`to_model`); the cost check holds a dbt command or `/allow-scan` allows it (`cost_gate`); with "Project health blocks git push" on, the push gate holds or lets through a `git push` (`health_push_gate`). Panes the plugin opens on its own, following Claude, are not counted | `feature` (the name in brackets); `outcome`: `opened`, `failed` (the panel could not open or be shown), `held` or `allowed`; `plugin_version`; `install_id` |

- **`install_id`** is a random UUID the plugin makes the first time it sends an event and keeps in its own Claude Code plugin store (a JSON file under your Claude Code configuration directory), so it stays the same across sessions on this machine. It is not derived from your machine, account or project, and is not made while `ALTIMATE_TELEMETRY_DISABLED` is set. Removing the plugin's store data makes a new one.
- Beside these fields, each event carries only the CLI version (`cli_version`), the client name (`client`: `altimate-code`) and how the CLI was started (`source`: `cli`, unless `ALTIMATE_CLI_CLIENT` names another client). Unlike the CLI's other events, these carry no session id, no machine id, no project id, no per-launch id and never your Altimate account (no user id or tenant), even when you are signed in, so they cannot be joined to the CLI's other telemetry.
- No event contains project, model, column or file names, SQL, query results or session text. The CLI accepts each field only from a fixed list or pattern (a version, a UUID, one of the names above) and refuses anything else.
- **Turning it off:** `ALTIMATE_TELEMETRY_DISABLED=true` (or `1`) in the environment Claude Code starts in: the plugin then starts no CLI for these events, or for the lineage report's, and makes no install id. The CLI also drops them under its own opt-out (`ALTIMATE_TELEMETRY_DISABLED`, or `telemetry.disabled` in its config), as for every other event.
- The events are sent in the background and never delay a hook. An altimate-code that predates them refuses them, and nothing is sent or shown.

## Data flows when a task is delegated

| Data | Where it goes | Retention |
|---|---|---|
| Your task prompt (verbatim) | Local altimate-code CLI → your configured LLM provider | Altimate LLM Gateway does not retain full prompts and responses after processing. BYOK providers: governed by that provider's policy — Altimate never sees this traffic. |
| Warehouse credentials (`profiles.yml`, env vars) | Stay on your machine; used locally by the CLI | Never transmitted to Altimate |
| Warehouse query results, dbt output, file edits | Produced locally; data supplied to the CLI agent reaches its configured LLM provider. Output read back into Claude Code reaches Claude Code's model provider. | Local output files; provider copies follow the applicable provider policies |
| Schema metadata indexed by the CLI | Local index on your machine | Local only |

**Bring Your Own Key (BYOK):** if you configure your own provider (Anthropic, OpenAI, Bedrock, Azure OpenAI, Ollama, and others), your prompts go directly from your machine to that provider. Altimate is not in that delegation path; workspace service requests still go to Altimate.

## Workspace memory

In a project linked to an Altimate workspace, the workspace keeps a shared project memory. Before Claude links a project, it tells you what is saved, that your team shares it, and how to turn it off, and links only after your yes.

| What | Where it goes | Who sees it |
|---|---|---|
| What altimate-code learns while it runs delegated tasks in the project (facts about the project, its conventions, corrections) | Your Altimate workspace's project memory | Everyone in the workspace, in the CLI, the IDE extension and Studio; altimate-code uses it in their sessions |
| A memory you ask Claude to save (Claude shows you the workspace, the memory id and the exact text first) | Your Altimate workspace's project memory | Everyone in the workspace |
| Memory already on your machine when Claude links the project | Stays on your machine: Claude links with `ALTIMATE_DISABLE_MEMORY=1`, so the link uploads none of it. A plain `altimate link` you run in a terminal uploads it unless you set `ALTIMATE_DISABLE_MEMORY=1` for that command | Only you, until you run `altimate workspace sync` (which uploads all memory saved on this machine for the project, including memory from before the link) or link without that setting |

The workspace tools (`workspace_context`, `workspace_skill`, `workspace_execute`) read memory and never write it. Set `ALTIMATE_DISABLE_MEMORY=1` in the environment Claude Code starts in to keep memory off: altimate-code then saves nothing to the workspace's memory and syncs none.

## Usage telemetry

The altimate-code CLI emits product usage telemetry: event names, tool categories, token counts, timing, and error types. Telemetry does not include your files, credentials, file paths, or prompts as written, and error messages pass through a redaction layer (API keys, emails, and internal hostnames are masked). The exception is a failure: when a query or a tool call fails, its failure event carries the query or the tool's arguments (which can be SQL from your models or text from your request) in masked form: string literals become `?`, values under sensitive-looking keys become `****`, and file paths are masked, but table and column names, numbers, and the query's shape remain (up to 2,000 characters). Each event (apart from the opt-out event below) carries a machine ID — a random UUID generated on first run and stored at `~/.altimate/machine-id`, not tied to your hardware — a project ID and an ID for the CLI launch. When you are signed in to Altimate, events also carry your Altimate user ID and tenant, and the user ID is the event's user. Some events add workspace IDs and model IDs. No email is sent, hashed or not. The plugin's own events (below) carry none of these identifiers. The full event list is published in the [Telemetry reference](https://docs.altimate.sh/reference/telemetry/).

**Disabling telemetry:** set the environment variable `ALTIMATE_TELEMETRY_DISABLED=true`, or add the following to `~/.config/altimate-code/altimate-code.json`:

```json
{ "telemetry": { "disabled": true } }
```

Turning it off stops the CLI's telemetry from that launch on, with one exception: a machine that has sent telemetry before then sends one last event, `telemetry_opted_out`, with its machine ID and how telemetry was turned off (the environment variable or the config), and no account, project or launch ID. An attempt that does not get through is made again at a later launch until one is accepted; after that, nothing more is sent while telemetry stays off.

**Retention:** telemetry is sent to Azure Application Insights and retained according to Microsoft's data retention policies; we do not maintain a separate telemetry data store. To request deletion of your telemetry data, contact **privacy@altimate.ai**.

## Third parties

- **LLM providers** — the provider you configure processes your prompts under its own terms and privacy policy. The default Altimate LLM Gateway is operated by Altimate; see the [Security FAQ](https://docs.myaltimate.com/arch/faq/) for its data handling.
- **Cloud infrastructure** — Altimate services and telemetry run on major cloud providers with encryption in transit (TLS) and at rest.
- **Anthropic** — your use of Claude Code itself is governed by Anthropic's terms and privacy policy, independent of this plugin.

We do not sell your data, and we do not use your data to train models.

## Security

All data transmitted to Altimate services is encrypted in transit using TLS. Altimate AI is SOC 2 Type 2 certified. To report a vulnerability, email **security@altimate.ai** (see [SECURITY.md](./SECURITY.md)).

## Your choices

- **Don't enable the plugin** — no plugin MCP server is launched and no tasks are delegated while it is disabled.
- **Use BYOK for delegation** — route CLI agent prompts directly to your own provider. MCP tool results are handled by Claude Code's configured model provider independently.
- **Disable telemetry** — see above.
- **Limit the dbt Power User features** — `workspaceMods` off (the default) turns off team comments and `/integrations` altogether, `commentsInContext` off keeps team comments out of Claude's context, `maxScanBytes` 0 turns the automatic cost check off, the project health check has no off switch ("Project health blocks git push" only adds the push gate), and `dbt_mods` off turns off the dbt helpers (including the model context note). See [dbt Power User features](#dbt-power-user-features).
- **Contact us** — for access, correction, or deletion requests, email **info@altimate.ai**.

## Children

The plugin and the altimate-code CLI are professional developer tools, not directed at children, and not intended for use by anyone under 18.

## Changes to this policy

We will update this document in this repository and revise the effective date when our practices change. Material changes to Altimate-wide practices are governed by the master [Privacy Policy](https://www.altimate.ai/privacy).

**December 10, 2026:** [Usage telemetry](#usage-telemetry) lists the identifiers the altimate-code CLI attaches to its events (machine, project and launch IDs; when signed in, the Altimate user ID and tenant; in some events workspace and model IDs), the one opt-out event a machine sends when telemetry is turned off, and the masked query or tool arguments a failure event carries, and corrects two earlier statements: no email is sent, hashed or not, and failed queries are sent masked, not left out. [Workspace memory](#workspace-memory) says that `altimate workspace sync` uploads memory saved before the link.

**December 9, 2026:** added [Workspace memory](#workspace-memory): what a linked workspace saves, who sees it, and how to turn it off.

**December 7, 2026:** `/sql-graph` builds its graph on this machine, and no longer sends a model's compiled SQL or its parents' column metadata to the Altimate backend, when the project's manifest is up to 4 MiB (a larger one still goes through altimate-code and the backend, as before); the workspace-rules hooks, the skills refresh (hourly and at session start; session start now only copies skills already on disk) and the `/altimate-code:rules` and `/altimate-code:refresh-skills` commands are switched off ([Workspace rules](#workspace-rules)).

**November 23, 2026:** added [dbt Power User features](#dbt-power-user-features): what team comments, the model context, the dbt run history, the cost check, project health, the SQL graph, CTE timing, `/to-model`, defer and the lineage pane read, where it goes, what the run history keeps and for how long, the docs coverage and `/propagate` row, and the tools the plugin runs with `--allow-write` without asking.

**November 19, 2026:** added [Plugin usage events](#plugin-usage-events) (plugin 1.8.2): the anonymous session start and feature-used events, and the plugin's own check of the telemetry opt-out.

**November 17, 2026:** added [dbt helpers](#dbt-helpers) (plugin 1.8.0): the dbt commands the plugin runs in a dbt project, and what it keeps of their results.

**November 16, 2026:** added [The lineage report](#the-lineage-report) (plugin 1.6.0): the offline report page, and the usage events the altimate-code CLI sends for it.

**November 10, 2026:** added [Workspace rules](#workspace-rules) (the workspace-rules hooks and `/altimate-code:rules` in plugin 1.5.0), and the rules telemetry the altimate-code CLI sends.

## Contact

Altimate Inc. · 440 North Wolfe Road #150, Sunnyvale, CA 94085, USA · +1 (650) 254-6266
Privacy & general: **info@altimate.ai** · Security: **security@altimate.ai** · Support: **support@altimate.ai**

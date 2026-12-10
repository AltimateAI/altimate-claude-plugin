---
description: Use altimate-code for this task. Data questions go through its MCP tools or `tool run` CLI, long dbt and warehouse jobs are delegated to its agent.
argument-hint: <task description>
---

The user explicitly invoked `/altimate-code:altimate` to use altimate-code for this task. Two paths exist, chosen by what the task and the session offer:

- **Data question** (answers, numbers, lists over warehouse data, lineage, impact, PII, diffs): when tools named `mcp__plugin_altimate-code_altimate-code__*` are available in the session, answer with them yourself and follow the server's analysis method. When they are not available (an organisation's managed settings disallow MCP servers, or the server failed to start), delegate with `--agent analyst` as in the workflow below. The `altimate-code` skill's `tool run` path also works for a single analysis. Tell the user which path is being used.
- **Altimate workspace question** (team conventions, definitions, knowledge, workspace skills or memory, a query on a workspace warehouse integration): answer it yourself with `workspace_context`, `workspace_skill` and `workspace_execute`, the MCP tools when present and otherwise `tool run <name> --workspace-tools`, as the `altimate-code` skill's "Altimate workspaces" section describes. Delegate with `builder` only when the CLI has neither (too old for `--workspace-tools`).
- **Long multi-step job** (dbt build, migration, FinOps report): delegate with the `builder` agent as in the workflow below. Delegation uses the CLI's own LLM provider.

Delegation hands the task to the `altimate-code` CLI, which investigates the project itself, so there is no need to read the project's files first. If the user would rather have Claude Code do the work with its own tools, do that instead.

**Permission prompts.** A delegated run is headless: nobody can answer altimate-code's permission prompts, so a step that asks for permission is refused and the run goes on without it. With altimate-code's default permissions the `builder` agent edits and creates files inside the project without asking. What asks, and so is refused, is every shell command (even a read-only one such as `ls`, and so every dbt command), warehouse writes, files outside the project (apart from altimate-code's own temporary, skill and reference folders), reading `.env` files (not `.env.example`) and writing sensitive paths such as `.git` or `.ssh`. `DROP DATABASE`, `DROP SCHEMA` and `TRUNCATE` are always blocked. The user's own altimate-code config (`permission` in `altimate-code.json`) can change any of this. The `analyst` agent runs no shell commands, edits no project files and has no warehouse-write tools.

Before a run that clearly needs shell commands or warehouse writes (a dbt build or run, or a fix that has to run dbt again), tell the user those steps will be refused without `--yolo`, and offer Claude Code's own tools for the task, or `--yolo` for this one run.

Add `--yolo`, which approves every prompt (explicit deny rules still apply), only when the user asks for it in this request. Before running with it, tell them in plain words that altimate-code will then run commands, write to the warehouse and edit files, including outside the project, without asking, and wait for a yes. The choice covers this one run: never carry it to a later run, and never add `--yolo` on your own initiative. In a non-interactive session nobody can say yes, so never add it there.

The run commands start with `ALTIMATE_CLI_YOLO=false`, so an `ALTIMATE_CLI_YOLO` or `OPENCODE_YOLO` exported in the environment cannot turn every run into a yolo run; `--yolo` on the command line still turns it on for the approved run. Keep that prefix.

Delegation workflow (follow in order, no skipping):

1. **Verify altimate-code is installed.** There is no separate check: the run command in step 3 resolves the CLI first, ignoring aliases and shell functions, and exits 127 with `altimate-code CLI not found` before doing anything else. The CLI ships under two names: npm and Homebrew installs expose both `altimate` and `altimate-code`, while older curl and PowerShell installs expose only `altimate`. Either one is fine. If the run exits with `altimate-code CLI not found`, stop and tell the user:
   > altimate-code is not installed. Install with `npm i -g @altimateai/altimate-code@0.12.14` (Node 20+), then run `altimate` once to configure your provider/warehouse auth, then re-run `/altimate-code:altimate <task>`.

2. **Vague debug** ("X is broken") with no failure named: **stop — ask the user for the specific error before delegating.**

3. **Run altimate-code with the chosen agent** (`analyst` for a data question when MCP tools are unavailable, otherwise `builder`), which has the warehouse tools, workspace skills and memory. Pass `$ARGUMENTS` through a
   here-doc into a variable so the shell never command-substitutes anything the
   user typed, write the result to a private `mktemp` file (not a shared
   `/tmp/altimate-result.md` — concurrent invocations clobber each other and a
   world-readable fixed path leaks warehouse rows or PII), and redirect stdin
   from `/dev/null` (`altimate-code run` reads piped stdin as part of the task,
   and this shell leaves stdin open):
   ```bash
   TASK="$(cat <<'ALTIMATE_TASK'
   $ARGUMENTS
   ALTIMATE_TASK
   )"
   for ALTIMATE_NAME in altimate altimate-code; do
     ALTIMATE_BIN="$(unalias "$ALTIMATE_NAME" 2>/dev/null; unset -f "$ALTIMATE_NAME" 2>/dev/null; command -v "$ALTIMATE_NAME")"
     [ -x "$ALTIMATE_BIN" ] && break || ALTIMATE_BIN=
   done
   [ -n "$ALTIMATE_BIN" ] || { echo "altimate-code CLI not found (tried altimate, altimate-code)" >&2; exit 127; }
   umask 077
   OUTPUT_FILE="$(mktemp "${TMPDIR:-/tmp}/altimate-result.XXXXXX")"
   ALTIMATE_CLI_YOLO=false "$ALTIMATE_BIN" run "$TASK" \
     --agent <analyst|builder> \
     --output "$OUTPUT_FILE" \
     --dir "$(pwd)" \
     < /dev/null
   ```

   **If this is a follow-up task in the same project** (the user invoked `/altimate-code:altimate` already in this conversation about the same dbt project / warehouse / data context), add `--continue` to resume the warm session — cache is hot, follow-on cost is materially lower:

   ```bash
   TASK="$(cat <<'ALTIMATE_TASK'
   $ARGUMENTS
   ALTIMATE_TASK
   )"
   for ALTIMATE_NAME in altimate altimate-code; do
     ALTIMATE_BIN="$(unalias "$ALTIMATE_NAME" 2>/dev/null; unset -f "$ALTIMATE_NAME" 2>/dev/null; command -v "$ALTIMATE_NAME")"
     [ -x "$ALTIMATE_BIN" ] && break || ALTIMATE_BIN=
   done
   [ -n "$ALTIMATE_BIN" ] || { echo "altimate-code CLI not found (tried altimate, altimate-code)" >&2; exit 127; }
   umask 077
   OUTPUT_FILE="$(mktemp "${TMPDIR:-/tmp}/altimate-result.XXXXXX")"
   ALTIMATE_CLI_YOLO=false "$ALTIMATE_BIN" run "$TASK" \
     --agent <analyst|builder> \
     --output "$OUTPUT_FILE" --dir "$(pwd)" \
     --continue \
     < /dev/null
   ```

   With the user's yes for this run (see "Permission prompts" above), add `--yolo` to the command.

   Skip `--continue` if the user switched projects, switched debugging threads, or this is the first `/altimate-code:altimate` invocation in the conversation.

   If the project is linked to an Altimate workspace, altimate-code uses its skills, knowledge and memory automatically, and what it learns is saved to the workspace's memory, shared with the team. There is nothing to pass; `ALTIMATE_DISABLE_MEMORY=1` in the environment turns that memory off. The first time you delegate in a linked project in this conversation (`"$ALTIMATE_BIN" workspace status < /dev/null` exits 0), unless you linked it yourself here and already said so, tell the user once, before the run, that what the run learns goes to that shared workspace memory and how to turn it off.

4. **Surface the result verbatim:** read `"$OUTPUT_FILE"` and present its contents to the user without re-summarising, re-formatting, or commenting. altimate-code has already produced the answer. Delete `"$OUTPUT_FILE"` after presenting so warehouse rows, lineage, or PII findings don't linger on disk. If the command's stderr says `not in the workspace yet` or `Could not confirm that the memory saved here reached the workspace`, add the matching note from the skill body's failure-modes table after the result. If the command's output has `permission requested: …; auto-rejecting` lines, the run refused those steps because it had no `--yolo`, whatever the result file says about why it stopped (it can read as if the user told it to stop). After the result, say which steps were refused and why, and offer the choices: Claude Code's own tools for those steps, or `--yolo` for one run (see "Permission prompts" above). A plain "go ahead" is not a yes to `--yolo`: running again without it refuses the same steps.

5. **On any altimate-code error** (`Unauthorized`, `Token limit reached`, `No provider configured`, `Not signed in to Altimate`, warehouse credentials wrong, process timeout) — surface the error message to the user along with the fix from the skill body's failure-modes table, and ask how they want to continue: fix the setup and run it again, or have Claude Code do the task with its own tools. Do not switch to other tools without asking, because the user asked for altimate-code by name. In a non-interactive session (`claude -p`), nobody can answer: report the error and stop.

Task: $ARGUMENTS

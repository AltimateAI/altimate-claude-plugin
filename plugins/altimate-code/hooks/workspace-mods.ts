// The one switch for the Mods that need a linked Altimate workspace: /integrations (its band, pane, buttons,
// status-line part and review-decision toasts) and team comments (/comments). It is the `workspaceMods` plugin
// setting (`.claude-plugin/plugin.json`), off unless set to true (a boolean or the string 'true', as the other boolean settings are read). Off, none of them registers a command, draws a
// band line, pane, button, status-line part or toast, or calls the workspace; their code stays in place.
import type { PluginOptions } from 'claude-code'

/** Whether the workspace Mods are shown: only when the `workspaceMods` setting is true. */
export function workspaceModsShown(options: PluginOptions | Record<string, unknown> | undefined): boolean {
  return options?.workspaceMods === true || options?.workspaceMods === 'true'
}

/** Whether the offers of found integrations are on: the workspace Mods are shown and `integrationsBand` is not false (a boolean or the string 'false'). */
export function integrationsBandOn(options: PluginOptions | Record<string, unknown> | undefined): boolean {
  return workspaceModsShown(options) && options?.integrationsBand !== false && options?.integrationsBand !== 'false'
}

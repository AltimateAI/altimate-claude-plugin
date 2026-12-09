// The one switch for the Mods that need a linked Altimate workspace: /integrations (its band, pane, buttons,
// status-line part and review-decision toasts) and team comments (/comments). It is the `workspaceMods` plugin
// setting (`.claude-plugin/plugin.json`), off unless set to true (a boolean or the string 'true', as the other boolean settings are read). Off, none of them registers a command, draws a
// band line, pane, button, status-line part or toast, or calls the workspace; their code stays in place.
import type { PluginOptions } from 'claude-code'

/** Whether the workspace Mods are shown: only when the `workspaceMods` setting is true. */
export function workspaceModsShown(options: PluginOptions | Record<string, unknown> | undefined): boolean {
  return options?.workspaceMods === true || options?.workspaceMods === 'true'
}

/** Whether the `workspaceMods` setting was never given a value, so the default (off) is what hides the workspace Mods. */
export function workspaceModsUnset(options: PluginOptions | Record<string, unknown> | undefined): boolean {
  const value = options?.workspaceMods
  return value === undefined || value === null || value === ''
}

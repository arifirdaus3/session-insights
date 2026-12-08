# Session Insights

An Orca sidebar plugin for inspecting agent sessions in the active workspace. It shows session status, token usage, context usage, tools, skills, recorded file changes, and a preview of the latest conversation turns.

## Installation

Install Session Insights from the Orca plugin directory, or install the repository from **Settings → Plugins**. The plugin uses a trusted worker and asks for agent, workspace, and session-history access. Review the access request before installing.

## Remote sessions

When no local agent is available, the panel automatically selects a remote workspace if exactly one workspace with the same name is found across the saved environments. Otherwise, choose a saved Orca environment in **Source**, then choose a workspace. Workspace names are not unique identifiers; check the selected source and workspace. The Orca CLI must be available to the plugin worker and the environment must be connected. Remote sessions show agents known to Orca. With the remote development worker, Codex sessions use the same recorded metrics, file activity, and latest 50 conversation turns as local sessions. If the worker is unavailable, the panel can show up to 100 conversation entries from the Orca CLI. Token and context metrics for Codex sessions require an approved development copy of this plugin running on the remote computer; Orca does not permit installed plugins through its development request command. The mapping uses Orca’s internal session database and may be unavailable after an Orca update. The full session archive is not shown. Session metadata comes from the remote computer’s most recent 200 history entries and may be unavailable for older sessions.

## Data and limitations

- For local Codex sessions, the worker reads local Codex session files to calculate metrics and display conversation previews. When using a paired remote environment, requested session data is transferred from the remote Orca runtime to this computer.
- Conversation previews show at most the latest 50 turns. Session totals use recorded session data, including older turns.
- Context usage and per-request tokens depend on data recorded by Codex. Skill names, tool calls, file changes, and command output may be incomplete when the session format does not record them in a recognized form.
- Recorded edit counts describe confirmed edits found in the session, not the final Git diff. A non-zero command exit does not always indicate a failure.
- Detailed Codex metrics require a readable local Codex session file on the computer hosting the session. Copying requires Windows or macOS.

## Development

Requires Orca 1.4.259 or later and Node.js. From the plugin directory:

```powershell
orca plugin dev watch . --check --json
orca plugin test . --json
```

After installation, open the panel using `orca plugin open arifirdaus3.session-insights --panel session-insights --json`. Development-folder plugin keys may differ from the installed key.

## License

MIT. See [LICENSE](LICENSE).

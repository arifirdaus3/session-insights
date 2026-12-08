# Session Insights

An Orca sidebar plugin for inspecting agent sessions in the active workspace. It shows session status, token usage, context usage, tools, skills, recorded file changes, and a preview of the latest conversation turns.

## Installation

Install Session Insights from the Orca plugin directory, or install the repository from **Settings → Plugins**. The plugin uses a trusted worker and asks for agent, workspace, and session-history access. Review the access request before installing.

## Remote sessions

When no local agent is available, the panel automatically selects a remote workspace if exactly one workspace with the same name is found across the saved environments. Otherwise, choose a saved Orca environment in **Source**, then choose a workspace. Workspace names are not unique identifiers; check the selected source and workspace. The Orca CLI must be available to the plugin worker and the environment must be connected. Remote sessions show agents known to Orca and up to 100 recent conversation entries, including available tool summaries. Token and context metrics for Codex sessions require an approved development copy of this plugin running on the remote computer; Orca does not permit installed plugins through its development request command. The mapping uses Orca’s internal session database and may be unavailable after an Orca update. The full session archive and detailed file changes are not available through this remote view. Remote session IDs are Orca session IDs.

## Data and limitations

- For local Codex sessions, the worker reads local Codex session files to calculate metrics and display conversation previews. Session data is processed locally; the plugin does not transmit it to a network service.
- Conversation previews show at most the latest 50 turns. Session totals use recorded session data, including older turns.
- Context usage and per-request tokens depend on data recorded by Codex. Skill names, tool calls, file changes, and command output may be incomplete when the session format does not record them in a recognized form.
- Recorded edit counts describe confirmed edits found in the session, not the final Git diff. A non-zero command exit does not always indicate a failure.
- Detailed Codex metrics are for local sessions; other agents and remote sessions may not provide them. Copying currently requires Windows.

## Development

Requires Orca 1.4.259 or later and Node.js. From the plugin directory:

```powershell
orca plugin dev watch . --check --json
orca plugin test . --json
```

After installation, open the panel using `orca plugin open arifirdaus3.session-insights --panel session-insights --json`. Development-folder plugin keys may differ from the installed key.

## License

MIT. See [LICENSE](LICENSE).

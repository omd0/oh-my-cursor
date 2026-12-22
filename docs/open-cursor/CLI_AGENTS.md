# CLI agents in OpenCursor

Choose an installed CLI in the chat model picker. OpenCursor passes along the editor snapshot, attached context, project rules and, when necessary, a handoff from an earlier model. The CLI keeps its own credentials and conversation.

## Pi (Senpi)

OpenCursor discovers `senpi` on the login shell's PATH. If it isn't found, set `openCursor.cli.paths` to `{"pi": "/path/to/senpi"}`. A `pi` binary supplied by the Senpi distribution also works as the configured path. The integration uses Senpi's RPC extension API; it does not support upstream Pi builds without that API.

Select **Pi (Senpi): Default** to use the model already selected in Senpi. Models visible through the local Senpi discovery session also appear individually in the picker. If a provider is missing, run `senpi` in a terminal and configure it there; OpenCursor does not copy credentials between providers.

Agent, Plan, Debug, Ask and Help use their OpenCursor tool sets. Editor-hosted file edits go through edit review and checkpoints, commands go through OpenCursor's approval policy, and editor diagnostics, to-dos, rules and configured MCP tools are available where the mode allows them. Clicking Stop cancels the attached turn. Reopening a chat resumes the underlying Senpi session when it is still available.

### Native eval and terminal tools

In **Agent** and **Debug** with **Full access**, OpenCursor also exposes the `eval` and terminal session tools installed by Senpi. Their calls appear in chat as tool rows: expand one to see its code or command and text output. On Senpi builds where `bash` is eval-only, shell commands run through `eval`; OpenCursor's own terminal tool is still available.

Native code and shell commands run under Senpi's policy and are not guaranteed to produce OpenCursor edit-review entries or checkpoints. These native tools aren't available with approval-based access or in Plan, Ask, and Help.

### Subagents

When the Senpi profile loads OmO's task extension, the chat shows a **Subagents** tray above the composer as soon as the session reports tasks. Expand it to see each task's status and result. While a task is live, **Steer…** sends it an instruction and **Cancel agent…** asks for confirmation before cancelling it. A disconnected task's last known status is visible, but its controls are unavailable.

Starting and steering native Senpi subagents requires **Full access** in Agent or Debug mode. The children use Senpi's own tool and permission settings. Unlike edits made by the OpenCursor tools, child edits are not guaranteed to appear in OpenCursor review or checkpoints.

## Claude Code and other CLIs

Claude Code can use OpenCursor's semantic search, diagnostics, on-demand rules and to-dos through the editor's existing MCP bridge. Claude's own tools still handle its native file and shell operations. Codex, Gemini CLI, Grok and OpenCode receive the same editor snapshot and context, but keep their own tool and permission interfaces. OpenCursor does not expose its full editor tool catalog through those adapters.

CLI agents do not start in a workspace in Restricted Mode. Help can run from its separate, empty working directory.

## Local checks

From `extensions/open-cursor`, use `node src/cliAgents/test/run.mjs` for adapter and MCP regression tests. `node src/cliAgents/test/run.mjs pi-live` uses an installed Senpi `pi` binary and a temporary local-only provider to test tool execution and session resume without a model account. Pass the binary path after `pi-live` to test a different executable. Set `OC_SENPI_TASK_PACKAGE` to the path of an installed OmO Senpi package to also exercise native task steering and cancellation.

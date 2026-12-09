# Colab Playground Connector

Standalone MCP server that lets AI agents locate, launch, and operate [Colab Playground](https://github.com/scarletkc/colab-playground) on the host computer. Agents act against your open desktop window so every runtime action stays visible.

The connector requires only Node.js and `@modelcontextprotocol/sdk`, with no dependency on the AGORA C++ core. AGORA integrates with it optionally via **Settings > Colab Playground** and built-in `colab_*` tools backed by this connector's app client (`app.mjs`).

## Capabilities

Colab Playground ships a native agent interface (`colab-playground mcp`), while this connector adds lifecycle discovery, proxy-aware launching, and clear recovery guidance around those tools:

| Tool | Purpose |
| --- | --- |
| `playground_status` | Read-only check reporting install path, running state, command-line permissions, and `next_step` guidance |
| `playground_open` | Launch the app (or focus its existing window) and wait until it responds; starts no runtime |
| Native app tools (15) | `get_status`, `list_accounts`, `list_runtimes`, `get_usage`, `start_runtime`, `stop_runtime`, `extend_auto_stop`, `forward_port`, `close_forward`, `set_auto_stop`, `refresh`, `switch_account`, `get_operation`, `cancel_operation`, and `run_code`, forwarded directly per [the app's CLI/MCP reference](https://github.com/scarletkc/colab-playground/blob/main/docs/COMMAND_LINE.md#control-from-an-mcp-client) |

Connector-level additions:

- **Executable discovery**: Because Colab Playground distributes as a single executable without an installer, the connector checks `COLAB_PLAYGROUND_EXE`, the active process, the last remembered location (`~/.colab-playground-connector/state.json`), and standard user folders.
- **HTTP proxy forwarding**: `playground_open` launches the app with an HTTP proxy when available, checking `COLAB_PLAYGROUND_PROXY` (`http://host:port`, or `off` for direct connections), standard environment variables (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`), and the Windows system proxy. All proxy URLs are normalized to `http://` (including `ALL_PROXY`) because the app's HTTP client requires HTTP proxy schemes. Already-running instances keep their existing environment.
- **Required runtime names**: `start_runtime` requires a descriptive `name` (`name_required`) so active runtimes stay identifiable. Set `COLAB_PLAYGROUND_REQUIRE_NAME=off` to delegate naming to the app.
- **Actionable refusal hints**: App errors such as `not_running`, `control_off`, and `changes_off` include explicit instructions telling agents whether to call `playground_open` or ask the user.

## Permissions & Safety

Permissions stay exclusively under user control inside Colab Playground (**Settings > Command line**): **Allow control from the command line** enables read operations, and **Also allow changes** enables starting, stopping, and extending runtimes, port forwarding, running code, and switching accounts. Both toggles default to off, and the connector provides no mechanism to modify them.

Mutating operations require `yes: true`; omitting it returns a dry-run preview without making changes. Active runtimes consume compute units until stopped, governed by the app's built-in cost guards.

## Setup

```powershell
node connectors\colab-playground\install.mjs            # Claude, Codex, Antigravity, Grok Build, Cursor
node connectors\colab-playground\install.mjs codex      # Single client
node connectors\colab-playground\install.mjs --remove   # Remove entry
```

The installer adds a `colab-playground` MCP server entry to each detected client config, saving a `.bak-colab-<timestamp>` backup beside modified files. Restart each client after installation. Entries contain no client flags or credentials.

Manual MCP configuration:

```json
{
  "mcpServers": {
    "colab-playground": {
      "command": "node",
      "args": ["<repo-path>/connectors/colab-playground/server.mjs"]
    }
  }
}
```

## CLI Usage

```powershell
node connectors\colab-playground\cli.mjs status   # Print install, running, permission, and next_step status as JSON
node connectors\colab-playground\cli.mjs open     # Launch or focus the desktop window
```

## Notes

- On Windows, launching goes through `explorer.exe` (with a small launcher script in `~/.colab-playground-connector` when setting proxy variables) so connectors running inside packaged desktop apps (such as Claude or Codex) launch Colab Playground under the standard user profile with shared settings.
- All communication uses the app's own `ctl` and `mcp` subcommands without reading internal app files.
- Automated tests (`npm run test:connectors`) mock the desktop app completely and launch no real instance.

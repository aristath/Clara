# CLI

The OpenCode CLI provides commands for programmatic interaction, session management, and server operations. Running `opencode` without arguments starts the TUI.

## Global Flags

| Flag | Short | Description |
|------|-------|-------------|
| `--help` | `-h` | Display help |
| `--version` | `-v` | Print version number |
| `--print-logs` | | Print logs to stderr |
| `--log-level` | | Log level: DEBUG, INFO, WARN, ERROR |

## Environment Variables

| Variable | Type | Description |
|----------|------|-------------|
| `OPENCODE_AUTO_SHARE` | boolean | Automatically share sessions |
| `OPENCODE_CONFIG` | string | Path to config file |
| `OPENCODE_TUI_CONFIG` | string | Path to TUI config file |
| `OPENCODE_CONFIG_DIR` | string | Path to config directory |
| `OPENCODE_CONFIG_CONTENT` | string | Inline JSON config content |
| `OPENCODE_DISABLE_AUTOUPDATE` | boolean | Disable automatic update checks |
| `OPENCODE_DISABLE_PRUNE` | boolean | Disable pruning of old data |
| `OPENCODE_DISABLE_TERMINAL_TITLE` | boolean | Disable automatic terminal title updates |
| `OPENCODE_PERMISSION` | string | Inlined JSON permissions config |
| `OPENCODE_DISABLE_DEFAULT_PLUGINS` | boolean | Disable default plugins |
| `OPENCODE_DISABLE_LSP_DOWNLOAD` | boolean | Disable automatic LSP server downloads |
| `OPENCODE_ENABLE_EXPERIMENTAL_MODELS` | boolean | Enable experimental models |
| `OPENCODE_DISABLE_AUTOCOMPACT` | boolean | Disable automatic context compaction |
| `OPENCODE_DISABLE_CLAUDE_CODE` | boolean | Disable reading from `.claude` (prompt + skills) |
| `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT` | boolean | Disable reading `~/.claude/CLAUDE.md` |
| `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS` | boolean | Disable loading `.claude/skills` |
| `OPENCODE_DISABLE_MODELS_FETCH` | boolean | Disable fetching models from remote sources |
| `OPENCODE_DISABLE_MOUSE` | boolean | Disable mouse capture in the TUI |
| `OPENCODE_FAKE_VCS` | string | Fake VCS provider for testing |
| `OPENCODE_CLIENT` | string | Client identifier (defaults to `cli`) |
| `OPENCODE_ENABLE_EXA` | boolean | Enable Exa web search tools |
| `OPENCODE_SERVER_PASSWORD` | string | Enable basic auth for `serve`/`web` |
| `OPENCODE_SERVER_USERNAME` | string | Override basic auth username (default `opencode`) |
| `OPENCODE_MODELS_URL` | string | Custom URL for fetching models configuration |

### Experimental Environment Variables

| Variable | Type | Description |
|----------|------|-------------|
| `OPENCODE_EXPERIMENTAL` | boolean | Enable all experimental features |
| `OPENCODE_EXPERIMENTAL_ICON_DISCOVERY` | boolean | Enable icon discovery |
| `OPENCODE_EXPERIMENTAL_DISABLE_COPY_ON_SELECT` | boolean | Disable copy on select in TUI |
| `OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS` | number | Default timeout for bash commands in ms |
| `OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX` | number | Max output tokens for LLM responses |
| `OPENCODE_EXPERIMENTAL_FILEWATCHER` | boolean | Enable file watcher for entire dir |
| `OPENCODE_EXPERIMENTAL_OXFMT` | boolean | Enable oxfmt formatter |
| `OPENCODE_EXPERIMENTAL_LSP_TOOL` | boolean | Enable experimental LSP tool |
| `OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER` | boolean | Disable file watcher |
| `OPENCODE_EXPERIMENTAL_EXA` | boolean | Enable experimental Exa features |
| `OPENCODE_EXPERIMENTAL_LSP_TY` | boolean | Enable TY LSP for python files |
| `OPENCODE_EXPERIMENTAL_MARKDOWN` | boolean | Enable experimental markdown features |
| `OPENCODE_EXPERIMENTAL_PLAN_MODE` | boolean | Enable plan mode |

## Commands

### `opencode [project]` (tui)

Start the TUI. Optional `project` argument sets the working directory.

**Flags:** `--continue`/`-c`, `--session`/`-s`, `--fork`, `--prompt`, `--model`/`-m`, `--agent`, `--port`, `--hostname`

### `opencode run [message..]`

Non-interactive mode. Passes a prompt directly to the LLM.

**Flags:** `--command`, `--continue`/`-c`, `--session`/`-s`, `--fork`, `--share`, `--model`/`-m`, `--agent`, `--file`/`-f`, `--format` (default/json), `--title`, `--attach`, `--port`, `--dangerously-skip-permissions`

### `opencode serve`

Start a headless HTTP server. See [server](/wiki/opencode/server) for the full API.

**Flags:** `--port`, `--hostname`, `--mdns`, `--cors`

### `opencode web`

Start a headless server with a web interface. Same flags as `serve`.

### `opencode attach [url]`

Attach a TUI to a running server.

**Flags:** `--dir`, `--session`/`-s`

### `opencode acp`

Start an ACP (Agent Client Protocol) server communicating via stdin/stdout nd-JSON.

**Flags:** `--cwd`, `--port`, `--hostname`

### `opencode auth`

Manage provider credentials stored in `~/.local/share/opencode/auth.json`.

- `opencode auth login` — Interactive login for any provider
- `opencode auth list` / `opencode auth ls` — List authenticated providers
- `opencode auth logout` — Clear credentials for a provider

### `opencode models [provider]`

List all available models in `provider/model` format.

**Flags:** `--refresh` (update cache from models.dev), `--verbose` (include metadata like costs)

### `opencode session`

Manage sessions.

- `opencode session list` — List all sessions
  - **Flags:** `--max-count`/`-n`, `--format` (table/json)

### `opencode stats`

Show token usage and cost statistics.

**Flags:** `--days`, `--tools`, `--models`, `--project`

### `opencode export [sessionID]`

Export session data as JSON. Prompts for session selection if no ID given.

### `opencode import <file>`

Import session data from a JSON file or OpenCode share URL.

### `opencode agent`

Manage agents.

- `opencode agent create` — Interactive agent creation wizard
- `opencode agent list` — List all available agents

### `opencode mcp`

Manage MCP servers.

- `opencode mcp add` — Interactive add (local or remote)
- `opencode mcp list` / `opencode mcp ls` — List servers and connection status
- `opencode mcp auth [name]` — Authenticate with OAuth-enabled server
- `opencode mcp auth list` / `opencode mcp auth ls` — List OAuth status
- `opencode mcp logout [name]` — Remove OAuth credentials
- `opencode mcp debug <name>` — Debug OAuth connection issues

### `opencode github`

GitHub integration.

- `opencode github install` — Install GitHub Actions workflow
- `opencode github run` — Run the GitHub agent (for CI)
  - **Flags:** `--event`, `--token`

### `opencode upgrade [target]`

Update OpenCode. `target` is an optional version string (e.g., `v0.1.48`).

**Flags:** `--method`/`-m` (curl, npm, pnpm, bun, brew)

### `opencode uninstall`

Remove OpenCode and related files.

**Flags:** `--keep-config`/`-c`, `--keep-data`/`-d`, `--dry-run`, `--force`/`-f`

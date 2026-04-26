# Config

OpenCode uses JSON/JSONC config files merged from multiple sources. Config files are **merged**, not replaced — non-conflicting settings from all sources are preserved.

## Format

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "model": "anthropic/claude-sonnet-4-5",
  "autoupdate": true,
  "server": { "port": 4096 }
}
```

TUI config uses a separate `tui.json` with schema `https://opencode.ai/tui.json`.

## Precedence Order

Config sources are loaded in this order (later overrides earlier):

1. **Remote config** — `.well-known/opencode` (organizational defaults)
2. **Global config** — `~/.config/opencode/opencode.json`
3. **Custom config** — `OPENCODE_CONFIG` env var
4. **Project config** — `opencode.json` in project root
5. **`.opencode` directories** — agents, commands, plugins, etc.
6. **Inline config** — `OPENCODE_CONFIG_CONTENT` env var
7. **Managed config files** — `/Library/Application Support/opencode/` (macOS), `/etc/opencode/` (Linux), `%ProgramData%\opencode` (Windows)
8. **macOS managed preferences** — `.mobileconfig` via MDM (highest, not user-overridable)

> Note: `.opencode` and `~/.config/opencode` directories use **plural** subdirectory names: `agents/`, `commands/`, `modes/`, `plugins/`, `skills/`, `tools/`, `themes/`. Singular names also work for backwards compatibility.

## Managed Settings

### File-based

Admin-controlled config files requiring root/admin access:

| Platform | Path |
|----------|------|
| macOS | `/Library/Application Support/opencode/` |
| Linux | `/etc/opencode/` |
| Windows | `%ProgramData%\opencode` |

### macOS MDM

Deploy via `.mobileconfig` using `ai.opencode.managed` PayloadType. OpenCode checks:

1. `/Library/Managed Preferences/<user>/ai.opencode.managed.plist`
2. `/Library/Managed Preferences/ai.opencode.managed.plist`

Plist keys map directly to `opencode.json` fields.

## Schema

- Server/runtime: `https://opencode.ai/config.json`
- TUI: `https://opencode.ai/tui.json`

## Config Options

### `model` / `small_model`

```json
{ "model": "anthropic/claude-sonnet-4-5", "small_model": "anthropic/claude-haiku-4-5" }
```

`small_model` configures a separate model for lightweight tasks (title generation). Falls back to main model if no cheaper option is available.

### `provider`

```json
{
  "provider": {
    "anthropic": {
      "options": { "timeout": 600000, "chunkTimeout": 30000, "setCacheKey": true }
    }
  }
}
```

Provider options:
- `timeout` — Request timeout in ms (default: 300000, `false` to disable)
- `chunkTimeout` — Timeout between streamed response chunks
- `setCacheKey` — Always set cache key for provider
- `baseURL` — Custom base URL
- `models` — Model definitions with variants and options

#### Amazon Bedrock-specific

```json
{
  "provider": {
    "amazon-bedrock": {
      "options": { "region": "us-east-1", "profile": "my-profile", "endpoint": "https://..." }
    }
  }
}
```

- `region` — AWS region (defaults to `AWS_REGION` or `us-east-1`)
- `profile` — AWS named profile from `~/.aws/credentials`
- `endpoint` — Custom VPC endpoint URL (alias for `baseURL`)

### `agent`

```json
{
  "agent": {
    "code-reviewer": {
      "description": "Reviews code for best practices",
      "model": "anthropic/claude-sonnet-4-5",
      "prompt": "You are a code reviewer...",
      "tools": { "write": false, "edit": false }
    }
  }
}
```

### `default_agent`

Sets the default agent when none is specified. Must be a primary agent.

```json
{ "default_agent": "plan" }
```

### `share`

Controls session sharing mode: `"manual"` (default), `"auto"`, `"disabled"`.

### `command`

Custom slash commands:

```json
{
  "command": {
    "test": {
      "template": "Run the full test suite with coverage report...",
      "description": "Run tests with coverage",
      "agent": "build",
      "model": "anthropic/claude-haiku-4-5"
    }
  }
}
```

### `tools`

Disable specific tools globally:

```json
{ "tools": { "write": false, "bash": false } }
```

### `permission`

Permission rules — see [permissions](/wiki/opencode/permissions).

### `formatter`

Code formatters — see [formatters](/wiki/opencode/formatters).

### `compaction`

```json
{
  "compaction": { "auto": true, "prune": true, "reserved": 10000 }
}
```

- `auto` — Auto-compact when context is full (default: `true`)
- `prune` — Remove old tool outputs (default: `true`)
- `reserved` — Token buffer for compaction

### `watcher`

```json
{ "watcher": { "ignore": ["node_modules/**", "dist/**", ".git/**"] } }
```

### `mcp`

MCP servers — see [mcp-servers](/wiki/opencode/mcp-servers).

### `plugin`

```json
{ "plugin": ["opencode-helicone-session", "@my-org/custom-plugin"] }
```

### `instructions`

```json
{ "instructions": ["CONTRIBUTING.md", "docs/guidelines.md", ".cursor/rules/*.md"] }
```

Array of paths/glob patterns/URLs to instruction files. Remote URLs fetched with 5s timeout.

### `disabled_providers` / `enabled_providers`

```json
{ "disabled_providers": ["openai", "gemini"] }
{ "enabled_providers": ["anthropic", "openai"] }
```

`disabled_providers` takes priority over `enabled_providers`.

### `snapshot`

```json
{ "snapshot": false }
```

Disable snapshot tracking (undo/redo requires Git).

### `autoupdate`

```json
{ "autoupdate": false }
// or
{ "autoupdate": "notify" }
```

### `server`

```json
{
  "server": {
    "port": 4096,
    "hostname": "0.0.0.0",
    "mdns": true,
    "mdnsDomain": "myproject.local",
    "cors": ["http://localhost:5173"]
  }
}
```

### `lsp`

LSP servers — see [lsp](/wiki/opencode/lsp).

### `experimental`

Options under active development. Not stable.

## Variable Substitution

### Environment Variables

```json
{ "model": "{env:OPENCODE_MODEL}" }
```

Unset variables become empty strings.

### File Contents

```json
{ "provider": { "openai": { "options": { "apiKey": "{file:~/.secrets/openai-key}" } } } }
```

Paths can be relative to config file or absolute (`/` or `~`).

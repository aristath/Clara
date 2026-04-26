# ACP (Agent Client Protocol)

OpenCode supports the [Agent Client Protocol](https://agentclientprotocol.com), allowing use in compatible editors and IDEs.

## Configuration

Configure your editor to run `opencode acp`. This starts OpenCode as an ACP-compatible subprocess communicating via JSON-RPC over stdio.

## Editor Setup

### Zed

`~/.config/zed/settings.json`:

```json
{
  "agent_servers": {
    "OpenCode": {
      "command": "opencode",
      "args": ["acp"]
    }
  }
}
```

Open with `agent: new thread` in Command Palette. Or bind a shortcut in `keymap.json`:

```json
[
  {
    "bindings": {
      "cmd-alt-o": [
        "agent::NewExternalAgentThread",
        { "agent": { "custom": { "name": "OpenCode", "command": { "command": "opencode", "args": ["acp"] } } } }
      ]
    }
  }
]
```

### JetBrains IDEs

`acp.json`:

```json
{
  "agent_servers": {
    "OpenCode": {
      "command": "/absolute/path/bin/opencode",
      "args": ["acp"]
    }
  }
}
```

Open via AI Chat agent selector.

### Avante.nvim

```lua
{
  acp_providers = {
    ["opencode"] = {
      command = "opencode",
      args = { "acp" }
    }
  }
}
```

With environment variables:

```lua
{
  acp_providers = {
    ["opencode"] = {
      command = "opencode",
      args = { "acp" },
      env = { OPENCODE_API_KEY = os.getenv("OPENCODE_API_KEY") }
    }
  }
}
```

### CodeCompanion.nvim

```lua
require("codecompanion").setup({
  interactions = {
    chat = {
      adapter = {
        name = "opencode",
        model = "claude-sonnet-4",
      },
    },
  },
})
```

## Supported Features

All features work the same as terminal:

- Built-in tools (file operations, terminal commands, etc.)
- Custom tools and slash commands
- MCP servers configured in OpenCode config
- Project-specific rules from `AGENTS.md`
- Custom formatters and linters
- Agents and permissions system

> Note: Some built-in slash commands like `/undo` and `/redo` are currently unsupported.

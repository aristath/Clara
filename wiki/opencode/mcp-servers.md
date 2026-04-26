# MCP Servers

Add local and remote Model Context Protocol servers. MCP tools are automatically available to the LLM alongside built-in tools.

> Warning: MCP servers add to context size. Be selective about which ones you enable.

## Configuration

```json
{
  "mcp": {
    "server-name": {
      "type": "local",
      "command": ["npx", "-y", "my-mcp-command"],
      "enabled": true
    }
  }
}
```

## Local MCP Servers

```json
{
  "mcp": {
    "my-local-mcp": {
      "type": "local",
      "command": ["npx", "-y", "my-mcp-command"],
      "enabled": true,
      "environment": { "MY_ENV_VAR": "value" },
      "timeout": 5000
    }
  }
}
```

### Options

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `type` | string | Yes | Must be `"local"` |
| `command` | array | Yes | Command and arguments |
| `environment` | object | No | Environment variables |
| `enabled` | boolean | No | Enable/disable on startup |
| `timeout` | number | No | Timeout in ms for fetching tools (default: 5000) |

## Remote MCP Servers

```json
{
  "mcp": {
    "my-remote-mcp": {
      "type": "remote",
      "url": "https://my-mcp-server.com",
      "enabled": true,
      "headers": { "Authorization": "Bearer MY_API_KEY" },
      "timeout": 5000
    }
  }
}
```

### Options

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `type` | string | Yes | Must be `"remote"` |
| `url` | string | Yes | Server URL |
| `enabled` | boolean | No | Enable/disable on startup |
| `headers` | object | No | Request headers |
| `oauth` | object\|false | No | OAuth config or `false` to disable |
| `timeout` | number | No | Timeout in ms (default: 5000) |

## OAuth

OpenCode handles OAuth automatically for remote MCP servers using Dynamic Client Registration (RFC 7591).

### Automatic

```json
{ "mcp": { "my-oauth-server": { "type": "remote", "url": "https://mcp.example.com/mcp" } } }
```

### Pre-registered

```json
{
  "mcp": {
    "my-oauth-server": {
      "type": "remote",
      "url": "https://mcp.example.com/mcp",
      "oauth": {
        "clientId": "{env:MY_MCP_CLIENT_ID}",
        "clientSecret": "{env:MY_MCP_CLIENT_SECRET}",
        "scope": "tools:read tools:execute"
      }
    }
  }
}
```

### Disable OAuth

```json
{
  "mcp": {
    "my-api-key-server": {
      "type": "remote",
      "url": "https://mcp.example.com/mcp",
      "oauth": false,
      "headers": { "Authorization": "Bearer {env:MY_API_KEY}" }
    }
  }
}
```

### OAuth Management

```bash
opencode mcp auth my-oauth-server    # Authenticate
opencode mcp auth list               # List OAuth status
opencode mcp logout my-oauth-server  # Remove credentials
opencode mcp debug my-oauth-server   # Debug OAuth issues
```

Tokens stored in `~/.local/share/opencode/mcp-auth.json`.

## Managing MCP Tools

### Globally

```json
{
  "mcp": { "my-mcp-foo": { "type": "local", "command": ["bun", "x", "my-mcp-command-foo"] } },
  "tools": { "my-mcp-foo": false }
}
```

Or disable all: `"tools": { "my-mcp*": false }`

### Per-agent

```json
{
  "mcp": { "my-mcp": { "type": "local", "command": ["bun", "x", "my-mcp-command"], "enabled": true } },
  "tools": { "my-mcp*": false },
  "agent": {
    "my-agent": { "tools": { "my-mcp*": true } }
  }
}
```

### Glob Patterns

- `*` — zero or more characters
- `?` — exactly one character

MCP tools are registered with server name as prefix: `"mymcpservername_*": false` disables all tools for that server.

## Overriding Remote Defaults

Organizations can provide default MCP servers via `.well-known/opencode` that are disabled by default. Enable in local config:

```json
{
  "mcp": {
    "jira": { "type": "remote", "url": "https://jira.example.com/mcp", "enabled": true }
  }
}
```

## Examples

### Sentry

```json
{
  "mcp": {
    "sentry": { "type": "remote", "url": "https://mcp.sentry.dev/mcp", "oauth": {} }
  }
}
```
Then: `opencode mcp auth sentry`

### Context7

```json
{
  "mcp": {
    "context7": { "type": "remote", "url": "https://mcp.context7.com/mcp" }
  }
}
```
With API key:
```json
{
  "mcp": {
    "context7": {
      "type": "remote",
      "url": "https://mcp.context7.com/mcp",
      "headers": { "CONTEXT7_API_KEY": "{env:CONTEXT7_API_KEY}" }
    }
  }
}
```

### Grep by Vercel

```json
{
  "mcp": {
    "gh_grep": { "type": "remote", "url": "https://mcp.grep.app" }
  }
}
```

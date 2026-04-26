# Server

The `opencode serve` command runs a headless HTTP server exposing an OpenAPI 3.1 spec. The TUI is a client that talks to this server.

## Usage

```bash
opencode serve [--port <number>] [--hostname <string>] [--cors <origin>]
```

### Options

| Flag | Description | Default |
|------|-------------|---------|
| `--port` | Port to listen on | `4096` |
| `--hostname` | Hostname to listen on | `127.0.0.1` |
| `--mdns` | Enable mDNS discovery | `false` |
| `--mdns-domain` | Custom mDNS domain | `opencode.local` |
| `--cors` | Additional browser origins | `[]` (can be passed multiple times) |

### Authentication

```bash
OPENCODE_SERVER_PASSWORD=your-password opencode serve
```

Username defaults to `opencode`, override with `OPENCODE_SERVER_USERNAME`.

### Connecting to an Existing Server

```bash
# Start TUI with specific port/hostname
opencode --hostname 127.0.0.1 --port 4096

# Attach TUI to running server
opencode attach http://localhost:4096
```

## OpenAPI Spec

Available at `http://<hostname>:<port>/doc` (e.g., `http://localhost:4096/doc`).

## API Endpoints

### Global

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `GET` | `/global/health` | Server health and version | `{ healthy: true, version: string }` |
| `GET` | `/global/event` | Global events (SSE stream) | Event stream |

### Project

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `GET` | `/project` | List all projects | `Project[]` |
| `GET` | `/project/current` | Get current project | `Project` |

### Path & VCS

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `GET` | `/path` | Get current path | `Path` |
| `GET` | `/vcs` | Get VCS info | `VcsInfo` |

### Instance

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `POST` | `/instance/dispose` | Dispose current instance | `boolean` |

### Config

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `GET` | `/config` | Get config info | `Config` |
| `PATCH` | `/config` | Update config | `Config` |
| `GET` | `/config/providers` | List providers and default models | `{ providers: Provider[], default: { [key]: string } }` |

### Provider

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `GET` | `/provider` | List all providers | `{ all: Provider[], default: {...}, connected: string[] }` |
| `GET` | `/provider/auth` | Get auth methods | `{ [providerID]: ProviderAuthMethod[] }` |
| `POST` | `/provider/{id}/oauth/authorize` | OAuth authorize | `ProviderAuthAuthorization` |
| `POST` | `/provider/{id}/oauth/callback` | OAuth callback | `boolean` |

### Sessions

| Method | Path | Description | Notes |
|--------|------|-------------|-------|
| `GET` | `/session` | List sessions | `Session[]` |
| `POST` | `/session` | Create session | body: `{ parentID?, title? }` |
| `GET` | `/session/status` | Get session status | `{ [sessionID]: SessionStatus }` |
| `GET` | `/session/:id` | Get session details | `Session` |
| `DELETE` | `/session/:id` | Delete session | `boolean` |
| `PATCH` | `/session/:id` | Update session | body: `{ title? }` |
| `GET` | `/session/:id/children` | Get child sessions | `Session[]` |
| `GET` | `/session/:id/todo` | Get todo list | `Todo[]` |
| `POST` | `/session/:id/init` | Create AGENTS.md | body: `{ messageID, providerID, modelID }` |
| `POST` | `/session/:id/fork` | Fork session | body: `{ messageID? }` |
| `POST` | `/session/:id/abort` | Abort session | `boolean` |
| `POST` | `/session/:id/share` | Share session | `Session` |
| `DELETE` | `/session/:id/share` | Unshare session | `Session` |
| `GET` | `/session/:id/diff` | Get session diff | query: `messageID?`, `FileDiff[]` |
| `POST` | `/session/:id/summarize` | Summarize session | body: `{ providerID, modelID }` |
| `POST` | `/session/:id/revert` | Revert message | body: `{ messageID, partID? }` |
| `POST` | `/session/:id/unrevert` | Restore reverted messages | `boolean` |
| `POST` | `/session/:id/permissions/:permissionID` | Respond to permission | body: `{ response, remember? }` |

### Messages

| Method | Path | Description | Notes |
|--------|------|-------------|-------|
| `GET` | `/session/:id/message` | List messages | query: `limit?` |
| `POST` | `/session/:id/message` | Send message (wait) | body: `{ messageID?, model?, agent?, noReply?, system?, tools?, parts }` |
| `GET` | `/session/:id/message/:messageID` | Get message details | |
| `POST` | `/session/:id/prompt_async` | Send message (no wait) | body same as above, returns `204` |
| `POST` | `/session/:id/command` | Execute slash command | body: `{ messageID?, agent?, model?, command, arguments }` |
| `POST` | `/session/:id/shell` | Run shell command | body: `{ agent, model?, command }` |

### Commands

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `GET` | `/command` | List all commands | `Command[]` |

### Files

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `GET` | `/find?pattern=<pat>` | Search text in files | Array of match objects |
| `GET` | `/find/file?query=<q>` | Find files/dirs by name | `string[]` |
| `GET` | `/find/symbol?query=<q>` | Find workspace symbols | `Symbol[]` |
| `GET` | `/file?path=<path>` | List files/dirs | `FileNode[]` |
| `GET` | `/file/content?path=<p>` | Read a file | `FileContent` |
| `GET` | `/file/status` | Get status for tracked files | `File[]` |

#### `/find/file` query parameters

- `query` (required) — search string (fuzzy match)
- `type` (optional) — `"file"` or `"directory"`
- `directory` (optional) — override project root
- `limit` (optional) — max results (1–200)
- `dirs` (optional) — legacy flag (`"false"` returns only files)

### Tools (Experimental)

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `GET` | `/experimental/tool/ids` | List tool IDs | `ToolIDs` |
| `GET` | `/experimental/tool?provider=<p>&model=<m>` | List tools with JSON schemas | `ToolList` |

### LSP, Formatters & MCP

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `GET` | `/lsp` | Get LSP status | `LSPStatus[]` |
| `GET` | `/formatter` | Get formatter status | `FormatterStatus[]` |
| `GET` | `/mcp` | Get MCP status | `{ [name]: MCPStatus }` |
| `POST` | `/mcp` | Add MCP server dynamically | body: `{ name, config }` |

### Agents

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `GET` | `/agent` | List agents | `Agent[]` |

### Logging

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `POST` | `/log` | Write log entry | body: `{ service, level, message, extra? }` |

### TUI

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `POST` | `/tui/append-prompt` | Append text to prompt | `boolean` |
| `POST` | `/tui/open-help` | Open help dialog | `boolean` |
| `POST` | `/tui/open-sessions` | Open session selector | `boolean` |
| `POST` | `/tui/open-themes` | Open theme selector | `boolean` |
| `POST` | `/tui/open-models` | Open model selector | `boolean` |
| `POST` | `/tui/submit-prompt` | Submit prompt | `boolean` |
| `POST` | `/tui/clear-prompt` | Clear prompt | `boolean` |
| `POST` | `/tui/execute-command` | Execute command | body: `{ command }` |
| `POST` | `/tui/show-toast` | Show toast | body: `{ title?, message, variant }` |
| `GET` | `/tui/control/next` | Wait for control request | Control request object |
| `POST` | `/tui/control/response` | Respond to control request | body: `{ body }` |

### Auth

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `PUT` | `/auth/:id` | Set auth credentials | body matches provider schema |

### Events

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `GET` | `/event` | SSE stream | First event: `server.connected`, then bus events |

### Docs

| Method | Path | Description | Response |
|--------|------|-------------|----------|
| `GET` | `/doc` | OpenAPI 3.1 spec | HTML page |

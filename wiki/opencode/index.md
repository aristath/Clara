# OpenCode

OpenCode is an open source AI coding agent available as a terminal-based interface (TUI), desktop app, or IDE extension. It supports 75+ LLM providers and runs locally on your machine.

## Quick Start

1. **Install** — `curl -fsSL https://opencode.ai/install | bash`
2. **Configure a provider** — Run `/connect` in the TUI and add your API key
3. **Initialize** — Run `/init` to create an `AGENTS.md` for your project
4. **Use** — Run `opencode` in your project directory and start chatting

## Interfaces

| Interface | Description | Docs |
|-----------|-------------|------|
| **TUI** | Terminal user interface, the default mode | [tui](/wiki/opencode/tui) |
| **Web** | Browser-based interface via `opencode web` | [web](/wiki/opencode/web) |
| **IDE** | VS Code / Cursor extension | [ide](/wiki/opencode/ide) |
| **ACP** | Agent Client Protocol for Zed, JetBrains, Neovim | [acp](/wiki/opencode/acp) |
| **Desktop** | Electron-based desktop app | — |

## Core Concepts

| Concept | Description | Docs |
|---------|-------------|------|
| **CLI** | Command-line interface with subcommands | [cli](/wiki/opencode/cli) |
| **Config** | JSON/JSONC config with precedence hierarchy | [config](/wiki/opencode/config) |
| **Agents** | Primary (Build/Plan) and subagent (General/Explore) system | [agents](/wiki/opencode/agents) |
| **Tools** | Built-in tools (bash, edit, write, read, grep, glob, etc.) | [tools](/wiki/opencode/tools) |
| **Permissions** | Granular allow/ask/deny control per tool | [permissions](/wiki/opencode/permissions) |
| **Providers** | 75+ LLM providers via AI SDK | [providers](/wiki/opencode/providers) |
| **Models** | Model selection and variant configuration | [models](/wiki/opencode/models) |
| **Rules** | `AGENTS.md` project instructions | [rules](/wiki/opencode/rules) |
| **Skills** | On-demand `SKILL.md` definitions | [skills](/wiki/opencode/skills) |

## Extensibility

| Feature | Description | Docs |
|---------|-------------|------|
| **Custom Tools** | TypeScript/JS tool definitions | [custom-tools](/wiki/opencode/custom-tools) |
| **MCP Servers** | Local and remote Model Context Protocol servers | [mcp-servers](/wiki/opencode/mcp-servers) |
| **Plugins** | Event-driven hooks for extending behavior | [plugins](/wiki/opencode/plugins) |
| **Formatters** | Auto-format files after edits | [formatters](/wiki/opencode/formatters) |
| **LSP** | Language Server Protocol integration | [lsp](/wiki/opencode/lsp) |

## Deployment & Integration

| Feature | Description | Docs |
|---------|-------------|------|
| **Server** | Headless HTTP server with OpenAPI spec | [server](/wiki/opencode/server) |
| **GitHub** | Trigger `/opencode` in issues and PRs | [github](/wiki/opencode/github) |
| **GitLab** | Trigger `@opencode` in issues and MRs | [gitlab](/wiki/opencode/gitlab) |
| **Share** | Public session sharing via `opncd.ai/s/<id>` | [share](/wiki/opencode/share) |
| **SDK** | Type-safe JS/TS client | [sdk](/wiki/opencode/sdk) |

## OpenCode Services

| Service | Description | Docs |
|---------|-------------|------|
| **Zen** | Curated pay-per-request model gateway | [zen](/wiki/opencode/zen) |
| **Go** | $10/mo subscription for open coding models | [go](/wiki/opencode/go) |

## Customization

| Feature | Description | Docs |
|---------|-------------|------|
| **Themes** | Built-in and custom JSON themes | [themes](/wiki/opencode/themes) |
| **Keybinds** | Customizable keyboard shortcuts | [keybinds](/wiki/opencode/keybinds) |

## Enterprise

| Feature | Description | Docs |
|---------|-------------|------|
| **Enterprise** | Centralized config, SSO, internal AI gateway | [enterprise](/wiki/opencode/enterprise) |

## Platform

| Platform | Description | Docs |
|----------|-------------|------|
| **Windows/WSL** | Recommended WSL setup for Windows | [windows-wsl](/wiki/opencode/windows-wsl) |

## Troubleshooting & Ecosystem

| Resource | Description | Docs |
|----------|-------------|------|
| **Troubleshooting** | Common issues and resolutions | [troubleshooting](/wiki/opencode/troubleshooting) |
| **Ecosystem** | Community plugins, projects, and agents | [ecosystem](/wiki/opencode/ecosystem) |

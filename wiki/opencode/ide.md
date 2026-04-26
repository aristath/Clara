# IDE

OpenCode integrates with VS Code, Cursor, and other IDEs via a terminal extension.

## Installation

1. Open VS Code integrated terminal
2. Run `opencode` — extension installs automatically

If automatic install fails:
- Ensure running in integrated terminal
- Confirm CLI is installed: `code` (VS Code), `cursor` (Cursor), `windsurf` (Windsurf), `codium` (VSCodium)
- If not, run `Cmd+Shift+P` → "Shell Command: Install 'code' command in PATH"
- Ensure VS Code has permission to install extensions

### Manual Install

Search for **OpenCode** in the Extension Marketplace.

## Usage

| Action | Mac | Windows/Linux |
|--------|-----|---------------|
| Quick Launch | `Cmd+Esc` | `Ctrl+Esc` |
| New Session | `Cmd+Shift+Esc` | `Ctrl+Shift+Esc` |
| File Reference | `Cmd+Option+K` | `Alt+Ctrl+K` |

- **Context Awareness**: Automatically shares current selection or tab
- **File Reference Shortcuts**: `@File#L37-42`

## Editor Setup

For `/editor` and `/export` commands, set:

```bash
export EDITOR="code --wait"
```

GUI editors need the `--wait` flag to block until closed.

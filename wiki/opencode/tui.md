# TUI

The Terminal User Interface is the default OpenCode interface. Run `opencode` to start it for the current directory, or `opencode /path/to/project` for a specific directory.

## File References

Use `@` for fuzzy file search in the current working directory. File content is added to the conversation automatically.

```
How is auth handled in @packages/functions/src/api/index.ts?
```

## Bash Commands

Start a message with `!` to run a shell command. Output is added as a tool result.

```
!ls -la
```

## Slash Commands

| Command | Alias | Keybind | Description |
|---------|-------|---------|-------------|
| `/connect` | | | Add a provider |
| `/compact` | `/summarize` | `ctrl+x c` | Compact current session |
| `/details` | | `ctrl+x d` | Toggle tool execution details |
| `/editor` | | `ctrl+x e` | Open external editor for composing messages |
| `/exit` | `/quit`, `/q` | `ctrl+x q` | Exit OpenCode |
| `/export` | | `ctrl+x x` | Export conversation to Markdown |
| `/help` | | `ctrl+x h` | Show help dialog |
| `/init` | | `ctrl+x i` | Create/update `AGENTS.md` |
| `/models` | | `ctrl+x m` | List available models |
| `/new` | `/clear` | `ctrl+x n` | Start a new session |
| `/redo` | | `ctrl+x r` | Redo a previously undone message |
| `/sessions` | `/resume`, `/continue` | `ctrl+x l` | List and switch sessions |
| `/share` | | `ctrl+x s` | Share current session |
| `/themes` | | `ctrl+x t` | List available themes |
| `/thinking` | | | Toggle thinking/reasoning block visibility |
| `/undo` | | `ctrl+x u` | Undo last message and file changes |
| `/unshare` | | | Unshare current session |

## Editor Setup

`/editor` and `/export` use the `EDITOR` environment variable.

```bash
export EDITOR="code --wait"   # VS Code
export EDITOR="nvim"          # Neovim
export EDITOR="vim"           # Vim
export EDITOR="nano"          # Nano
```

GUI editors need the `--wait` flag to block until closed.

## TUI Config (`tui.json`)

```json
{
  "$schema": "https://opencode.ai/tui.json",
  "theme": "opencode",
  "keybinds": { "leader": "ctrl+x" },
  "scroll_speed": 3,
  "scroll_acceleration": { "enabled": true },
  "diff_style": "auto",
  "mouse": true
}
```

### Options

| Option | Type | Description |
|--------|------|-------------|
| `theme` | string | UI theme name |
| `keybinds` | object | Keyboard shortcut mappings |
| `scroll_acceleration.enabled` | boolean | macOS-style scroll acceleration (overrides `scroll_speed`) |
| `scroll_speed` | number | Scroll speed (min: 0.001, default: 3) |
| `diff_style` | string | `"auto"` (adapts to width) or `"stacked"` (single-column) |
| `mouse` | boolean | Enable/disable mouse capture (default: `true`) |

Use `OPENCODE_TUI_CONFIG` to load a custom TUI config path.

## Customization

- **Username display** — Toggle via command palette (search "username" or "hide username")
- **Theme** — `/themes` or `ctrl+x t`
- **Model** — `/models` or `ctrl+x m`
- **Agent** — Tab key to cycle, or `ctrl+x a`

# Themes

Select from built-in themes or define custom ones. Default theme is `opencode`.

## Terminal Requirements

Themes require **truecolor** (24-bit color). Check with `echo $COLORTERM` — should output `truecolor` or `24bit`. Enable with `COLORTERM=truecolor` in shell profile.

## Built-in Themes

| Name | Description |
|------|-------------|
| `system` | Adapts to terminal's background color |
| `tokyonight` | Based on tokyonight.nvim |
| `everforest` | Based on Everforest |
| `ayu` | Based on Ayu dark theme |
| `catppuccin` | Based on Catppuccin |
| `catppuccin-macchiato` | Based on Catppuccin |
| `gruvbox` | Based on Gruvbox |
| `kanagawa` | Based on Kanagawa.nvim |
| `nord` | Based on Nord |
| `matrix` | Green on black |
| `one-dark` | Based on Atom One Dark |

## Using a Theme

```json
// tui.json
{ "$schema": "https://opencode.ai/tui.json", "theme": "tokyonight" }
```

Or `/themes` command in TUI.

## Custom Themes

### Theme Directory Hierarchy

Themes loaded from (later overrides earlier):

1. Built-in themes (embedded in binary)
2. `~/.config/opencode/themes/*.json` or `$XDG_CONFIG_HOME/opencode/themes/*.json`
3. `<project>/.opencode/themes/*.json`
4. `./.opencode/themes/*.json`

### Creating a Theme

```bash
mkdir -p ~/.config/opencode/themes
vim ~/.config/opencode/themes/my-theme.json
```

### JSON Format

```json
{
  "$schema": "https://opencode.ai/theme.json",
  "defs": {
    "nord0": "#2E3440",
    "nord1": "#3B4252"
  },
  "theme": {
    "primary": { "dark": "nord8", "light": "nord10" },
    "secondary": { "dark": "nord9", "light": "nord9" },
    "accent": { "dark": "nord7", "light": "nord7" },
    "error": { "dark": "nord11", "light": "nord11" },
    "warning": { "dark": "nord12", "light": "nord12" },
    "success": { "dark": "nord14", "light": "nord14" },
    "info": { "dark": "nord8", "light": "nord10" },
    "text": { "dark": "nord4", "light": "nord0" },
    "textMuted": { "dark": "nord3", "light": "nord1" },
    "background": { "dark": "nord0", "light": "nord6" },
    "backgroundPanel": { "dark": "nord1", "light": "nord5" },
    "backgroundElement": { "dark": "nord1", "light": "nord4" },
    "border": { "dark": "nord2", "light": "nord3" },
    "borderActive": { "dark": "nord3", "light": "nord2" },
    "borderSubtle": { "dark": "nord2", "light": "nord3" },
    "diffAdded": { "dark": "nord14", "light": "nord14" },
    "diffRemoved": { "dark": "nord11", "light": "nord11" },
    "diffContext": { "dark": "nord3", "light": "nord3" },
    "diffHunkHeader": { "dark": "nord3", "light": "nord3" },
    "diffHighlightAdded": { "dark": "nord14", "light": "nord14" },
    "diffHighlightRemoved": { "dark": "nord11", "light": "nord11" },
    "diffAddedBg": { "dark": "#3B4252", "light": "#E5E9F0" },
    "diffRemovedBg": { "dark": "#3B4252", "light": "#E5E9F0" },
    "diffContextBg": { "dark": "nord1", "light": "nord5" },
    "diffLineNumber": { "dark": "nord2", "light": "nord4" },
    "diffAddedLineNumberBg": { "dark": "#3B4252", "light": "#E5E9F0" },
    "diffRemovedLineNumberBg": { "dark": "#3B4252", "light": "#E5E9F0" },
    "markdownText": { "dark": "nord4", "light": "nord0" },
    "markdownHeading": { "dark": "nord8", "light": "nord10" },
    "markdownLink": { "dark": "nord9", "light": "nord9" },
    "markdownLinkText": { "dark": "nord7", "light": "nord7" },
    "markdownCode": { "dark": "nord14", "light": "nord14" },
    "markdownBlockQuote": { "dark": "nord3", "light": "nord3" },
    "markdownEmph": { "dark": "nord12", "light": "nord12" },
    "markdownStrong": { "dark": "nord13", "light": "nord13" },
    "markdownHorizontalRule": { "dark": "nord3", "light": "nord3" },
    "markdownListItem": { "dark": "nord8", "light": "nord10" },
    "markdownListEnumeration": { "dark": "nord7", "light": "nord7" },
    "markdownImage": { "dark": "nord9", "light": "nord9" },
    "markdownImageText": { "dark": "nord7", "light": "nord7" },
    "markdownCodeBlock": { "dark": "nord4", "light": "nord0" },
    "syntaxComment": { "dark": "nord3", "light": "nord3" },
    "syntaxKeyword": { "dark": "nord9", "light": "nord9" },
    "syntaxFunction": { "dark": "nord8", "light": "nord8" },
    "syntaxVariable": { "dark": "nord7", "light": "nord7" },
    "syntaxString": { "dark": "nord14", "light": "nord14" },
    "syntaxNumber": { "dark": "nord15", "light": "nord15" },
    "syntaxType": { "dark": "nord7", "light": "nord7" },
    "syntaxOperator": { "dark": "nord9", "light": "nord9" },
    "syntaxPunctuation": { "dark": "nord4", "light": "nord0" }
  }
}
```

### Color Values

- **Hex colors**: `"#ffffff"`
- **ANSI colors**: `3` (0–255)
- **Color references**: `"primary"` or custom `defs` names
- **Dark/light variants**: `{ "dark": "#000", "light": "#fff" }`
- **No color**: `"none"` — uses terminal default

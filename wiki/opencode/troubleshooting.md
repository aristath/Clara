# Troubleshooting

## Logs

| Platform | Path |
|----------|------|
| macOS/Linux | `~/.local/share/opencode/log/` |
| Windows | `%USERPROFILE%\.local\share\opencode\log` |

Logs named with timestamps (e.g., `2025-01-09T123456.log`). Most recent 10 kept.

Set log level: `opencode --log-level DEBUG`

## Storage

| Platform | Path |
|----------|------|
| macOS/Linux | `~/.local/share/opencode/` |
| Windows | `%USERPROFILE%\.local\share\opencode` |

Contents:
- `auth.json` — API keys, OAuth tokens
- `log/` — Application logs
- `project/` — Session and message data
  - Git repos: `./<project-slug>/storage/`
  - Non-git: `./global/storage/`

## Desktop App Troubleshooting

### Quick Checks

- Fully quit and relaunch
- Error screen: click **Restart** and copy error details
- macOS: **OpenCode** menu → **Reload Webview** (blank/frozen UI)

### Disable Plugins

Check global config:
- macOS/Linux: `~/.config/opencode/opencode.jsonc`
- Windows: `%USERPROFILE%\.config\opencode\opencode.jsonc`

Disable plugins:
```json
{ "$schema": "https://opencode.ai/config.json", "plugin": [] }
```

Check plugin directories:
- Global: `~/.config/opencode/plugins/` (macOS/Linux) or `%USERPROFILE%\.config\opencode\plugins` (Windows)
- Project: `<project>/.opencode/plugins/`

### Clear Cache

1. Quit OpenCode Desktop
2. Delete cache:
   - macOS: `~/.cache/opencode`
   - Linux: `~/.cache/opencode`
   - Windows: `%USERPROFILE%\.cache\opencode`
3. Restart

### Server Connection Issues

1. Clear default server URL (Home screen → click server name → **Clear**)
2. Remove `server.port`/`server.hostname` from config
3. Unset `OPENCODE_PORT` environment variable

### Linux: Wayland/X11

- Wayland blank/crashing: launch with `OC_ALLOW_WAYLAND=1`
- If worse: remove and use X11 session

### Windows: WebView2

Requires Microsoft Edge WebView2 Runtime. Install/update if blank window.

### Windows: Performance

For slow performance, file access, or terminal issues, use [WSL](/wiki/opencode/windows-wsl).

### Notifications

Only show when:
- Notifications enabled for OpenCode in OS settings
- App window not focused

### Reset Desktop Storage (last resort)

Quit app, delete:
- `opencode.settings.dat` (default server URL)
- `opencode.global.dat` and `opencode.workspace.*.dat` (UI state)

Locations:
- macOS: `~/Library/Application Support` (search for filenames)
- Linux: `~/.local/share` (search for filenames)
- Windows: `%APPDATA%` (search for filenames)

## Common Issues

### OpenCode Won't Start

1. Check logs for errors
2. Run with `--print-logs`
3. Upgrade: `opencode upgrade`

### Authentication Issues

1. Re-authenticate: `/connect`
2. Verify API keys are valid
3. Check network allows provider API connections

### Model Not Available

1. Verify provider authentication
2. Verify model name in config is correct
3. Some models require specific access/subscriptions

`ProviderModelNotFoundError` means incorrect model reference. Format: `<providerId>/<modelId>`

Examples: `openai/gpt-4.1`, `openrouter/google/gemini-2.5-flash`, `opencode/kimi-k2`

List available models: `opencode models`

### ProviderInitError

Invalid or corrupted configuration.

1. Verify provider setup per [providers](/wiki/opencode/providers)
2. Clear config: `rm -rf ~/.local/share/opencode` (Windows: delete `%USERPROFILE%\.local\share\opencode`)
3. Re-authenticate: `/connect`

### AI_APICallError / Provider Package Issues

Outdated provider packages. Clear cache:

```bash
rm -rf ~/.cache/opencode
```

(Restart opencode to reinstall latest provider packages.)

### Copy/Paste Not Working on Linux

Install clipboard utilities:

**X11:**
```bash
apt install -y xclip   # or xsel
```

**Wayland:**
```bash
apt install -y wl-clipboard
```

**Headless:**
```bash
apt install -y xvfb
Xvfb :99 -screen 0 1024x768x24 > /dev/null 2>&1 &
export DISPLAY=:99.0
```

OpenCode prefers `wl-clipboard` on Wayland, then tries `xclip` and `xsel`.

## Getting Help

- **GitHub issues**: [github.com/anomalyco/opencode/issues](https://github.com/anomalyco/opencode/issues)
- **Discord**: [opencode.ai/discord](https://opencode.ai/discord)

# Windows (WSL)

Recommended setup for Windows: run OpenCode via Windows Subsystem for Linux (WSL).

## Why WSL?

- Better file system performance
- Full terminal support
- Compatibility with development tools OpenCode relies on

## Setup

1. **Install WSL** — [Microsoft guide](https://learn.microsoft.com/en-us/windows/wsl/install)
2. **Install OpenCode in WSL**:
   ```bash
   curl -fsSL https://opencode.ai/install | bash
   ```
3. **Use OpenCode**:
   ```bash
   cd /mnt/c/Users/YourName/project
   opencode
   ```

## Desktop App + WSL Server

1. Start server in WSL:
   ```bash
   opencode serve --hostname 0.0.0.0 --port 4096
   ```
2. Connect Desktop app to `http://localhost:4096`

> If `localhost` doesn't work, use WSL IP: `hostname -I` → `http://<wsl-ip>:4096`
>
> **Security**: When using `--hostname 0.0.0.0`, set `OPENCODE_SERVER_PASSWORD`.

## Web Client + WSL

```bash
opencode web --hostname 0.0.0.0
```

Access from Windows browser at `http://localhost:<port>`.

## Accessing Windows Files

| Windows Drive | WSL Path |
|---------------|----------|
| C: | `/mnt/c/` |
| D: | `/mnt/d/` |

```bash
cd /mnt/c/Users/YourName/Documents/project
opencode
```

> Tip: For best performance, clone/copy repos into WSL filesystem (e.g., `~/code/`).

## Tips

- Keep OpenCode running in WSL for Windows drive projects
- Use VS Code's [WSL extension](https://code.visualstudio.com/docs/remote/wsl) alongside OpenCode
- Config and sessions stored in WSL at `~/.local/share/opencode/`

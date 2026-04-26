# Web

OpenCode can run as a web application in the browser.

## Getting Started

```bash
opencode web
```

Starts a local server on `127.0.0.1` with a random port and opens the browser.

> Warning: If `OPENCODE_SERVER_PASSWORD` is not set, the server is unsecured.

Windows: Run from WSL for best experience.

## Configuration

### Port

```bash
opencode web --port 4096
```

### Hostname

```bash
opencode web --hostname 0.0.0.0  # Accessible on network
```

When using `0.0.0.0`, OpenCode displays both local and network addresses.

### mDNS Discovery

```bash
opencode web --mdns              # Auto-sets hostname to 0.0.0.0
opencode web --mdns --mdns-domain myproject.local  # Custom domain
```

### CORS

```bash
opencode web --cors https://example.com
```

### Authentication

```bash
OPENCODE_SERVER_PASSWORD=secret opencode web
```

Username defaults to `opencode`, override with `OPENCODE_SERVER_USERNAME`.

## Config File

```json
{
  "server": {
    "port": 4096,
    "hostname": "0.0.0.0",
    "mdns": true,
    "cors": ["https://example.com"]
  }
}
```

Command line flags take precedence over config file settings.

## Attaching a Terminal

```bash
# Start web server
opencode web --port 4096
# Attach TUI to same server
opencode attach http://localhost:4096
```

Both share the same sessions and state.

## Using the Web Interface

- **Sessions** — View and manage sessions from homepage
- **Server Status** — Click "See Servers" to view connected servers

# Share

Share OpenCode conversations via public links.

> Warning: Shared conversations are publicly accessible to anyone with the link.

## How It Works

1. Creates a unique public URL for the session
2. Syncs conversation history to OpenCode servers
3. Accessible via `opncd.ai/s/<share-id>`

## Sharing Modes

### Manual (default)

Sessions not shared automatically. Share manually:

```
/share
```

```json
{ "share": "manual" }
```

### Auto-share

All new conversations automatically shared:

```json
{ "share": "auto" }
```

### Disabled

```json
{ "share": "disabled" }
```

Enforce for a team by checking into Git.

## Un-sharing

```
/unshare
```

Removes the share link and deletes related data.

## Privacy

### Data Retention

Shared conversations remain accessible until explicitly unshared. Includes:
- Full conversation history
- All messages and responses
- Session metadata

### Recommendations

- Only share conversations without sensitive information
- Review content before sharing
- Unshare when collaboration is complete
- Avoid sharing proprietary code or confidential data
- Disable sharing for sensitive projects

## Enterprise

For enterprise deployments:
- **Disabled** entirely for security compliance
- **Restricted** to SSO-authenticated users
- **Self-hosted** on your own infrastructure

See [enterprise](/wiki/opencode/enterprise).

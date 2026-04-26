# Permissions

The `permission` config controls whether actions run automatically, prompt for approval, or are blocked.

## Permission Values

| Value | Behavior |
|-------|----------|
| `"allow"` | Run without approval |
| `"ask"` | Prompt for approval |
| `"deny"` | Block the action |

## Configuration

### Simple (all tools)

```json
{ "permission": "allow" }
```

### Per-tool defaults

```json
{
  "permission": {
    "*": "ask",
    "bash": "allow",
    "edit": "deny"
  }
}
```

### Granular rules (object syntax)

For tools that accept inputs (bash, edit, etc.), use objects with glob patterns:

```json
{
  "permission": {
    "bash": {
      "*": "ask",
      "git *": "allow",
      "npm *": "allow",
      "rm *": "deny",
      "grep *": "allow"
    },
    "edit": {
      "*": "deny",
      "packages/web/src/content/docs/*.mdx": "allow"
    }
  }
}
```

**Rules are evaluated by pattern match, last matching rule wins.** Put catch-all `"*"` first, then specific rules.

### Wildcards

- `*` — zero or more of any character
- `?` — exactly one character
- `~` or `$HOME` — home directory expansion (e.g., `~/projects/*`)

## Available Permission Keys

| Key | Matches |
|-----|---------|
| `read` | File path |
| `edit` | All file modifications (covers `edit`, `write`, `patch`) |
| `glob` | Glob pattern |
| `grep` | Regex pattern |
| `bash` | Parsed command (e.g., `git status --porcelain`) |
| `task` | Subagent type |
| `skill` | Skill name |
| `lsp` | LSP queries (non-granular) |
| `question` | User questions |
| `webfetch` | URL |
| `websearch`, `codesearch` | Search query |
| `external_directory` | Paths outside project working directory |
| `doom_loop` | Same tool call repeated 3 times with identical input |

## Defaults

- Most permissions default to `"allow"`
- `doom_loop` and `external_directory` default to `"ask"`
- `read` defaults to `"allow"`, but `.env` files are denied:

```json
{
  "permission": {
    "read": {
      "*": "allow",
      "*.env": "deny",
      "*.env.*": "deny",
      "*.env.example": "allow"
    }
  }
}
```

## External Directories

Allow tool calls touching paths outside the working directory:

```json
{
  "permission": {
    "external_directory": {
      "~/projects/personal/**": "allow"
    },
    "edit": {
      "~/projects/personal/**": "deny"
    }
  }
}
```

## What "Ask" Prompts Offer

| Option | Behavior |
|--------|----------|
| `once` | Approve just this request |
| `always` | Approve future requests matching suggested patterns (for rest of session) |
| `reject` | Deny the request |

## Per-Agent Overrides

Agent permissions merge with global config, agent rules take precedence:

```json
{
  "permission": { "bash": { "*": "ask" } },
  "agent": {
    "build": {
      "permission": { "bash": { "*": "ask", "git *": "allow" } }
    }
  }
}
```

In markdown agents:

```markdown
---
permission:
  edit: deny
  bash: ask
  webfetch: deny
---
```

## Task Permissions

Control which subagents an agent can invoke:

```json
{
  "agent": {
    "orchestrator": {
      "permission": {
        "task": {
          "*": "deny",
          "orchestrator-*": "allow",
          "code-reviewer": "ask"
        }
      }
    }
  }
}
```

When set to `deny`, the subagent is removed from the Task tool description. Users can still invoke any subagent directly via `@` autocomplete.

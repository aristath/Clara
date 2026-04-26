# Tools

Tools allow the LLM to perform actions in your codebase. All tools are **enabled** by default with no permission required. Control via [permissions](/wiki/opencode/permissions).

## Built-in Tools

| Tool | Permission Key | Description |
|------|---------------|-------------|
| `bash` | `bash` | Execute shell commands |
| `edit` | `edit` | Modify files via exact string replacement |
| `write` | `edit` | Create/overwrite files |
| `read` | `read` | Read file contents (supports line ranges) |
| `grep` | `grep` | Regex search across codebase (uses ripgrep) |
| `glob` | `glob` | Glob pattern file search (uses ripgrep) |
| `lsp` | `lsp` | LSP queries: goToDefinition, findReferences, hover, documentSymbol, workspaceSymbol, goToImplementation, prepareCallHierarchy, incomingCalls, outgoingCalls. **Experimental** — requires `OPENCODE_EXPERIMENTAL_LSP_TOOL=true` |
| `apply_patch` | `edit` | Apply patch files. Uses `output.args.patchText` with marker lines (`*** Add File:`, `*** Update File:`, `*** Move to:`, `*** Delete File:`) |
| `skill` | `skill` | Load a `SKILL.md` file into conversation |
| `todowrite` | `todowrite` | Manage todo lists. **Disabled for subagents by default** |
| `webfetch` | `webfetch` | Fetch web page content |
| `websearch` | `websearch` | Web search via Exa AI. Requires OpenCode provider or `OPENCODE_ENABLE_EXA=1` |
| `question` | `question` | Ask user questions during execution |

> Note: `edit`, `write`, and `apply_patch` are all controlled by the `edit` permission key.

## Internals

- `grep` and `glob` use [ripgrep](https://github.com/BurntSushi/ripgrep) under the hood
- By default, ripgrep respects `.gitignore` patterns
- Create a `.ignore` file to explicitly include ignored paths:

```
!node_modules/
!dist/
!build/
```

## Configuration

```json
{ "permission": { "edit": "deny", "bash": "ask", "webfetch": "allow" } }
```

Wildcards supported: `"mymcp_*": "ask"` to control all tools from an MCP server.

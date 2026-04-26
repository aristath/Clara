# Custom Tools

Create custom functions that the LLM can call during conversations. Works alongside built-in tools.

## Location

- `.opencode/tools/` — project-level
- `~/.config/opencode/tools/` — global

## Structure

### Single Tool Per File

```typescript
import { tool } from "@opencode-ai/plugin"

export default tool({
  description: "Query the project database",
  args: {
    query: tool.schema.string().describe("SQL query to execute"),
  },
  async execute(args) {
    return `Executed query: ${args.query}`
  },
})
```

**Filename becomes the tool name.** `database.ts` → `database` tool.

### Multiple Tools Per File

```typescript
import { tool } from "@opencode-ai/plugin"

export const add = tool({
  description: "Add two numbers",
  args: {
    a: tool.schema.number().describe("First number"),
    b: tool.schema.number().describe("Second number"),
  },
  async execute(args) {
    return args.a + args.b
  },
})

export const multiply = tool({
  description: "Multiply two numbers",
  args: {
    a: tool.schema.number().describe("First number"),
    b: tool.schema.number().describe("Second number"),
  },
  async execute(args) {
    return args.a * args.b
  },
})
```

Creates two tools: `math_add` and `math_multiply` (`<filename>_<exportname>`).

### Name Collisions

Custom tools with the same name as built-in tools take precedence. To disable a built-in tool without overriding, use [permissions](/wiki/opencode/permissions).

## Arguments

Use `tool.schema` (Zod-based) for argument types:

```typescript
args: {
  query: tool.schema.string().describe("SQL query to execute")
}
```

Or import Zod directly:

```typescript
import { z } from "zod"

export default {
  description: "Tool description",
  args: { param: z.string().describe("Parameter description") },
  async execute(args, context) {
    return "result"
  },
}
```

## Context

Tools receive session context:

```typescript
import { tool } from "@opencode-ai/plugin"

export default tool({
  description: "Get project information",
  args: {},
  async execute(args, context) {
    const { agent, sessionID, messageID, directory, worktree } = context
    return `Agent: ${agent}, Session: ${sessionID}, Message: ${messageID}, Directory: ${directory}, Worktree: ${worktree}`
  },
})
```

- `context.directory` — session working directory
- `context.worktree` — git worktree root

## Writing Tools in Other Languages

The tool definition is TypeScript/JS, but can invoke scripts in any language:

### Python Example

`.opencode/tools/add.py`:
```python
import sys
a = int(sys.argv[1])
b = int(sys.argv[2])
print(a + b)
```

`.opencode/tools/python-add.ts`:
```typescript
import { tool } from "@opencode-ai/plugin"
import path from "path"

export default tool({
  description: "Add two numbers using Python",
  args: {
    a: tool.schema.number().describe("First number"),
    b: tool.schema.number().describe("Second number"),
  },
  async execute(args, context) {
    const script = path.join(context.worktree, ".opencode/tools/add.py")
    const result = await Bun.$`python3 ${script} ${args.a} ${args.b}`.text()
    return result.trim()
  },
})
```

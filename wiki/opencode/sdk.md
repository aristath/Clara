# SDK

Type-safe JS/TS client for the OpenCode server. Install from npm:

```bash
npm install @opencode-ai/sdk
```

## Create Client (with server)

```typescript
import { createOpencode } from "@opencode-ai/sdk"

const { client } = await createOpencode()
```

Starts both a server and client.

### Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `hostname` | string | `127.0.0.1` | Server hostname |
| `port` | number | `4096` | Server port |
| `signal` | AbortSignal | undefined | Abort signal |
| `timeout` | number | `5000` | Timeout in ms for server start |
| `config` | Config | `{}` | Configuration object |

## Client Only

For an already-running server:

```typescript
import { createOpencodeClient } from "@opencode-ai/sdk"

const client = createOpencodeClient({
  baseUrl: "http://localhost:4096",
})
```

### Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `baseUrl` | string | `http://localhost:4096` | Server URL |
| `fetch` | function | `globalThis.fetch` | Custom fetch |
| `parseAs` | string | `auto` | Response parsing method |
| `responseStyle` | string | `fields` | `data` or `fields` |
| `throwOnError` | boolean | `false` | Throw errors |

## Types

```typescript
import type { Session, Message, Part } from "@opencode-ai/sdk"
```

All types generated from server's OpenAPI spec.

## Structured Output

Request JSON output with a schema:

```typescript
const result = await client.session.prompt({
  path: { id: sessionId },
  body: {
    parts: [{ type: "text", text: "Research Anthropic" }],
    format: {
      type: "json_schema",
      schema: {
        type: "object",
        properties: {
          company: { type: "string" },
          founded: { type: "number" },
        },
        required: ["company", "founded"],
      },
    },
  },
})

console.log(result.data.info.structured_output)
// { company: "Anthropic", founded: 2021 }
```

### Output Format Types

| Type | Description |
|------|-------------|
| `text` | Default text response |
| `json_schema` | Validated JSON matching schema |

### JSON Schema Format

| Field | Type | Description |
|-------|------|-------------|
| `type` | `'json_schema'` | Required |
| `schema` | object | JSON Schema object |
| `retryCount` | number | Validation retries (default: 2) |

### Error Handling

```typescript
if (result.data.info.error?.name === "StructuredOutputError") {
  console.error("Failed:", result.data.info.error.message)
  console.error("Attempts:", result.data.info.error.retries)
}
```

## API Methods

### Global

| Method | Description | Response |
|--------|-------------|----------|
| `global.health()` | Health check | `{ healthy: true, version: string }` |

### App

| Method | Description | Response |
|--------|-------------|----------|
| `app.log()` | Write log entry | `boolean` |
| `app.agents()` | List agents | `Agent[]` |

### Project

| Method | Description | Response |
|--------|-------------|----------|
| `project.list()` | List projects | `Project[]` |
| `project.current()` | Get current project | `Project` |

### Path

| Method | Description | Response |
|--------|-------------|----------|
| `path.get()` | Get current path | `Path` |

### Config

| Method | Description | Response |
|--------|-------------|----------|
| `config.get()` | Get config | `Config` |
| `config.providers()` | List providers | `{ providers: Provider[], default: { [key]: string } }` |

### Sessions

| Method | Description | Notes |
|--------|-------------|-------|
| `session.list()` | List sessions | `Session[]` |
| `session.get({ path })` | Get session | `Session` |
| `session.children({ path })` | List child sessions | `Session[]` |
| `session.create({ body })` | Create session | body: `{ parentID?, title? }` |
| `session.delete({ path })` | Delete session | `boolean` |
| `session.update({ path, body })` | Update session | body: `{ title? }` |
| `session.init({ path, body })` | Create AGENTS.md | body: `{ messageID, providerID, modelID }` |
| `session.abort({ path })` | Abort session | `boolean` |
| `session.share({ path })` | Share session | `Session` |
| `session.unshare({ path })` | Unshare session | `Session` |
| `session.summarize({ path, body })` | Summarize | body: `{ providerID, modelID }` |
| `session.messages({ path })` | List messages | `{ info: Message, parts: Part[] }[]` |
| `session.message({ path })` | Get message | `{ info: Message, parts: Part[] }` |
| `session.prompt({ path, body })` | Send prompt | body: `{ parts, model?, agent?, noReply?, outputFormat? }` |
| `session.command({ path, body })` | Execute command | body: `{ command, arguments? }` |
| `session.shell({ path, body })` | Run shell command | body: `{ command }` |
| `session.revert({ path, body })` | Revert message | body: `{ messageID, partID? }` |
| `session.unrevert({ path })` | Restore reverted | `Session` |
| `postSessionByIdPermissionsByPermissionId({ path, body })` | Respond to permission | body: `{ response, remember? }` |

### Files

| Method | Description | Response |
|--------|-------------|----------|
| `find.text({ query })` | Search text in files | Array of match objects |
| `find.files({ query })` | Find files/dirs | `string[]` |
| `find.symbols({ query })` | Find symbols | `Symbol[]` |
| `file.read({ query })` | Read file | `{ type: "raw" \| "patch", content: string }` |
| `file.status({ query? })` | Get file status | `File[]` |

`find.files` query options: `type` (`"file"`/`"directory"`), `directory`, `limit` (1–200).

### TUI

| Method | Description | Response |
|--------|-------------|----------|
| `tui.appendPrompt({ body })` | Append to prompt | `boolean` |
| `tui.openHelp()` | Open help dialog | `boolean` |
| `tui.openSessions()` | Open session selector | `boolean` |
| `tui.openThemes()` | Open theme selector | `boolean` |
| `tui.openModels()` | Open model selector | `boolean` |
| `tui.submitPrompt()` | Submit prompt | `boolean` |
| `tui.clearPrompt()` | Clear prompt | `boolean` |
| `tui.executeCommand({ body })` | Execute command | body: `{ command }` |
| `tui.showToast({ body })` | Show toast | body: `{ message, variant }` |

### Auth

| Method | Description | Response |
|--------|-------------|----------|
| `auth.set({ ... })` | Set credentials | `boolean` |

### Events

| Method | Description | Response |
|--------|-------------|----------|
| `event.subscribe()` | SSE stream | Server-sent events |

## Examples

```typescript
// Create session
const session = await client.session.create({ body: { title: "My session" } })

// Send prompt
const result = await client.session.prompt({
  path: { id: session.id },
  body: {
    model: { providerID: "anthropic", modelID: "claude-3-5-sonnet-20241022" },
    parts: [{ type: "text", text: "Hello!" }],
  },
})

// Inject context without AI response
await client.session.prompt({
  path: { id: session.id },
  body: { noReply: true, parts: [{ type: "text", text: "You are helpful." }] },
})

// Listen to events
const events = await client.event.subscribe()
for await (const event of events.stream) {
  console.log("Event:", event.type, event.properties)
}
```

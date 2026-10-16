# Scratchpad and conversation memory

Clara's scratchpad is a persistent, general-purpose notebook. It is available for
casual conversation, reflection, ideas, preferences, lists, drafts, planning,
creative work and tasks. No goal or long-running operation is required.

## Conversation memory

A separate, concise conversation note is automatically reloaded before every model
request, including after context rollover and restart. Clara uses it to preserve relevant
context, preferences and corrections, ideas, decisions, important details and
unfinished threads. Task progress and asset/result IDs belong here when relevant.

`conversation_memory_write(content)` replaces the current note;
`conversation_memory_read(offset?)` reads it. The tools apply to ordinary chats
as well as goal-driven work. Saving notes does not complete other outstanding work;
saving may also be the whole action the user requested.

These are model-facing JSON calls, for example:

```json
{ "content": "Current discussion: ...\nDecisions: ...\nUseful source and result IDs: ...\nNext unfinished action: ..." }
```

Send that object to `conversation_memory_write`. It replaces the whole note,
so keep still-relevant context when updating it. `content: ""` clears the note.
To inspect it explicitly, call `conversation_memory_read({})`; for a longer
note, continue with `{"offset": <data.nextOffset>}` until `nextOffset` is null.
Offsets count Unicode characters. Both tools require the current persistent
chat and accept no session-ID selector or append flag. They do not write a
cross-conversation long-term memory.

The note is a Markdown file per user and conversation under
`~/.clara/users/<user-id>/working-memory/`, with a hashed conversation ID as its
filename. It survives context rollover and restart without browser storage or a new
database table. A failed reload retains the last readable note in the running model loop and lets Clara continue. Oversized notes remain complete on disk, with a
bounded automatic preview and continuation offset. Latest user instructions and
current facts take precedence over historical notes.

## Scratchpad files

`scratchpad_write` and `scratchpad_json_write` default to async. Add
`"_execution":{"mode":"wait"}` when a later read or action depends on that
write, or observe the accepted job with [tool jobs](tool-jobs.md). Read/list
and conversation-memory tools return immediately completed reads/writes by
default. Do not read a newly written file before its write has completed.

Scratchpad files live under `~/.clara/scratchpad/<user-id>/`. They can contain
thoughts, ideas, conversational notes, lists, drafts, detailed references or
structured data. File contents are loaded on demand; record useful paths in the
automatically loaded conversation note when they help continuity.

The separate tools are `scratchpad_read`, `scratchpad_write`, `scratchpad_list`,
`scratchpad_json_read` and `scratchpad_json_write`. Paths are relative to the
current user's root. Absolute paths and `.` / `..` segments are rejected.

For example, call `scratchpad_write` with
`{"path":"drafts/idea.md","content":"Draft text","mode":"overwrite"}`.
Its `mode` is `overwrite` (default) or `append`; it creates missing parent
directories. Read with `scratchpad_read({"path":"drafts/idea.md"})`. The default
read cap is 200000 bytes; optional `max_bytes` is rounded/clamped to 1–5000000.
Inspect `data.truncated`; this reader has no offset parameter. Large returned
results can be read through the ordinary retained-result paging mechanism.

`scratchpad_list({"path":"drafts","recursive":true,"limit":200})` lists relative
paths, types and available file metadata under `data.entries`; omit `path` to
list the root. `recursive` defaults to false, `limit` to 200 (1–1000). It has no
offset; use narrower subdirectories if the listing reaches its limit.

For structured notes, call `scratchpad_json_write` with
`{"path":"drafts/plan.json","value":{"next":"Review the draft"}}`, then
`scratchpad_json_read({"path":"drafts/plan.json"})` to get `data.value`. Pass a
JSON value rather than a string containing encoded JSON. JSON writes replace
the file. A missing JSON file and a stored JSON null both return null; malformed
or oversized JSON can fail parsing. Missing ordinary text reads report an error.

Conversation-memory and scratchpad read/write/list tools are immediately exposed
in persistent chats, subject to permissions. Scratchpad JSON tools remain
discoverable. Existing long-term memory tools also remain available for useful
cross-conversation facts; event tools handle schedules and reminders.

## Retention

Conversation notes and scratchpad files persist until explicitly changed or
removed. Context rollover does not delete them. They are not disposable merely because
a conversation is casual or has no active goal.

There is no scratchpad-delete tool. Use the Files UI or permitted filesystem
tools for a deliberate deletion. Keep reusable facts in the [memory system](memory.md)
tasks/calendar entries in [Events/Todos](events-todos.md), and scheduled actions
in [automations](automations.md).

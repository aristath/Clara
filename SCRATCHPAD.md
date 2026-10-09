# Scratchpad

Scratchpads are Clara's temporary conversational workspace. They are for drafts, transient notes, and short-lived structured snippets that help the current conversation.

## Location

Scratchpad files live under:

```text
~/.clara/scratchpad/<user-id>/
```

The user id is sanitized before it becomes the final path segment.

## What Belongs Here

Use scratchpads for:

1. Draft text the user may revise in the current conversation.
2. Temporary notes that do not belong in semantic memory.
3. Short-lived JSON snippets that are useful while a conversation is active.

Do not use scratchpads for:

1. Memories or user facts. Use memory tools.
2. Time-based facts, reminders, logs, birthdays, schedules, or date-range data. Use event tools.
3. Durable work outputs. Save these to an explicitly chosen workspace path or owned asset; automation records belong in the user database. There is no current task-artifacts directory contract.
4. Identity, settings, secrets, queues, scheduler state, or other app state.

## Tools

The model-facing scratchpad tools are:

1. `scratchpad_read`
2. `scratchpad_write`
3. `scratchpad_list`
4. `scratchpad_json_read`
5. `scratchpad_json_write`

Tool paths are relative to the current user's scratchpad root. Absolute paths and `.` / `..` segments are rejected.

## Retention

Scratchpad content is temporary by convention. It should be safe to delete once it is no longer useful to the active conversation or a nearby follow-up. Anything that must survive as knowledge, schedule, work output, or configuration belongs in the appropriate durable store instead.

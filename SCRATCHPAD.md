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

The note is a Markdown file per user and conversation under
`~/.clara/users/<user-id>/working-memory/`, with a hashed conversation ID as its
filename. It survives context rollover and restart without browser storage or a new
database table. A failed reload retains the last readable note in the running
session and lets Clara continue. Oversized notes remain complete on disk, with a
bounded automatic preview and continuation offset. Latest user instructions and
current facts take precedence over historical notes.

## Scratchpad files

Scratchpad files live under `~/.clara/scratchpad/<user-id>/`. They can contain
thoughts, ideas, conversational notes, lists, drafts, detailed references or
structured data. File contents are loaded on demand; record useful paths in the
automatically loaded conversation note when they help continuity.

The separate tools are `scratchpad_read`, `scratchpad_write`, `scratchpad_list`,
`scratchpad_json_read` and `scratchpad_json_write`. Paths are relative to the
current user's root. Absolute paths and `.` / `..` segments are rejected.

Conversation-memory and scratchpad read/write/list tools are immediately exposed
in persistent chats, subject to permissions. Scratchpad JSON tools remain
discoverable. Existing long-term memory tools also remain available for useful
cross-conversation facts; event tools handle schedules and reminders.

## Retention

Conversation notes and scratchpad files persist until explicitly changed or
removed. Context rollover does not delete them. They are not disposable merely because
a conversation is casual or has no active goal.

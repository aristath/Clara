# Tasks

Tasks are the runtime model for scheduled automation. Each task is a self-contained Markdown file with metadata, schedule policy, and inline steps. There is no separate reusable step-task registry.

Core definitions live in repo files:

```text
data/tasks/<task-id>.md
```

User-created tasks live in `~/.clara/tasks/<task-id>.md`. Core definitions are read-only from the app UI; edit them in the repo.

sqlite3 ~/.clara/app.sqlite 'SELECT id FROM work_queue WHERE status = "queued" LIMIT 5'

~/.clara/users/<user-id>/scratchpad/tasks/<task-id>/
```

Use scratchpad queue tools for JSONL queues. They create a simple per-file lock next to the queue file and expire stale locks by file mtime.

# Run Logging

Task and autonomy execution write filesystem logs for debugging and auditing. Task summary state lives in app SQLite; chat stream summaries live in the active user's chat history database.

## Filesystem Logs

Run logs are stored under:

```text
~/.clara/run-logs/<run-id>/

2. Open `~/.clara/run-logs/<run-id>/`.
3. Read the last numbered log first.
4. If the browser lost the stream, reconnect through `GET /api/tasks/<id>/run` while the run is still in the live stream buffer.
```

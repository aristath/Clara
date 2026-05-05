---
name: "Mark Chat Reactions Processed"
type: "shell"
timeout: 0
description: "Mark all pending chat reactions as processed after a successful identity update."
---
sqlite3 @/.sessions.sqlite "UPDATE reactions SET processed = 1 WHERE processed = 0"
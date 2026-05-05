---
name: "Count Unprocessed Chat Reactions"
type: "shell"
timeout: 0
description: "Count chat reactions that have not yet been folded into assistant identity review."
---
sqlite3 @/.sessions.sqlite "SELECT COUNT(*) FROM reactions WHERE processed = 0"
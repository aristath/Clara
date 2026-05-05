---
name: "Report OpenMemory Ambiguous Dedup Skip"
type: "shell"
timeout: 0
description: "Emit the skip message used when the deduplication decision is ambiguous."
---
printf '%s\n' 'Memory store skipped: ambiguous deduplication decision.'
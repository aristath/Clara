---
name: "Report OpenMemory Search Failure Skip"
type: "shell"
timeout: 0
description: "Emit the skip message used when duplicate search fails."
---
printf '%s\n' 'Memory store skipped: deduplication search failed.'
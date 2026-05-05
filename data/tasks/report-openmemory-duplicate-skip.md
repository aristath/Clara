---
name: "Report OpenMemory Duplicate Skip"
type: "shell"
timeout: 0
description: "Emit the skip message used when a duplicate should not be stored."
---
printf '%s\n' 'Duplicate found; skipped store.'
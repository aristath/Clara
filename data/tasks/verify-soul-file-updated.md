---
name: "Verify SOUL File Updated"
type: "shell"
timeout: 0
description: "Confirm SOUL.md was modified recently after a write attempt."
---
test $(( $(date +%s) - $(stat -c %Y @/identity/SOUL.md) )) -lt 120 && echo 'verified' || (echo 'SOUL.md mtime unchanged — write_file was not called' && exit 1)
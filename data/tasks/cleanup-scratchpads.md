---
name: "Cleanup Scratchpads"
enabled: true
schedule: "0 4 * * *"
description: "Delete scratchpad files older than ten days across all local users."
tags: CORE
---

--- step
id: "cleanup"
label: "Delete Old Scratchpad Files"
type: "shell"
timeout: 900
---

```bash
set -euo pipefail

users_root="$HOME/.clara/users"
[ -d "$users_root" ] || exit 0

while IFS= read -r -d '' scratchpad; do
	find "$scratchpad" -type f -mmin +14400 -delete
	find "$scratchpad" -mindepth 1 -depth -type d -empty -delete
done < <(find "$users_root" -type d -name scratchpad -print0)
```

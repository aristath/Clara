---
name: "Cleanup Scratchpads"
enabled: true
schedule: "0 4 * * *"
description: "Delete stale task work folders older than ten days."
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

task_data_root="$HOME/.clara/task-data"

if [ -d "$task_data_root" ]; then
	while IFS= read -r -d '' workdir; do
		find "$workdir" -type f -mmin +14400 -delete
		find "$workdir" -mindepth 1 -depth -type d -empty -delete
	done < <(find "$task_data_root" -type d -name .work -print0)
fi
```

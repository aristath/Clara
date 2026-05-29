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

```sh
set -eu

task_data_root="$HOME/.clara/task-data"

if [ -d "$task_data_root" ]; then
	find "$task_data_root" -type d -name .work -exec sh -c '
	for workdir do
		find "$workdir" -type f -mmin +14400 -delete
		find "$workdir" -mindepth 1 -depth -type d -empty -delete
	done
	' sh {} +
fi
```

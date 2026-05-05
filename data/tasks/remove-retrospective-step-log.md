---
name: "Remove Retrospective Step Log"
type: "shell"
timeout: 0
description: "Delete the temporary per-step log directory after retrospective processing."
---
rm -rf {{step_log_path.output}}
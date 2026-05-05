---
name: "Backup Current SOUL File"
type: "shell"
timeout: 0
description: "Create a timestamped backup of SOUL.md before replacing it."
---
cp @/identity/SOUL.md @/identity/SOUL.md.$(date +%Y%m%d-%H%M%S).bak
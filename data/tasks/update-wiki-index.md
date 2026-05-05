---
name: "Update Wiki Index"
type: "shell"
timeout: 300
description: "Refresh the local QMD wiki index before embeddings are generated."
---
PATH="$HOME/.npm-global/bin:$PATH" qmd update
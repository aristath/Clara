---
name: "Re-index Wikis"
enabled: true
schedule: "0 * * * *"
description: "Refresh and embed the local QMD wiki index on a fixed schedule."
tags: CORE
---

--- step
id: "update"
label: "qmd update"
type: "shell"
timeout: 300
---

```bash
PATH="$HOME/.npm-global/bin:$PATH" qmd update
```

--- step
id: "embed"
label: "qmd embed"
dependsOn: "update"
type: "shell"
timeout: 1200
---

```bash
PATH="$HOME/.npm-global/bin:$PATH" qmd embed
```

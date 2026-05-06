---
name: "Re-index Wikis"
enabled: true
schedule: "0 * * * *"
description: "Refresh and embed the local QMD wiki index on a fixed schedule."
---

--- step
id: "update"
label: "qmd update"
task: "update-wiki-index"
---

--- step
id: "embed"
label: "qmd embed"
dependsOn: "update"
task: "embed-wiki-index"
---

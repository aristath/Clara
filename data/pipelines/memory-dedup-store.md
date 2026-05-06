---
name: "Memory Dedup Store"
enabled: false
schedule: null
description: "Deduplicate an incoming memory against the active memory backend before storing or reinforcing it."
---

--- step
id: "dedup-store"
label: "Deduplicate And Store Memory"
timeout: 30
task: "dedup-store-memory"
---

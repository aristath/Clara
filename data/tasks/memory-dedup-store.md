---
name: "Memory Dedup Store"
enabled: false
schedule: null
description: "Deduplicate an incoming memory against the active memory backend before storing or reinforcing it."
---

--- step
id: "dedup-store"
label: "Deduplicate And Store Memory"
type: "shell"
timeout: 30
---

```bash
ASSISTANT_MEMORY=$(cat <<'ASSISTANT_MEMORY_EOF'
{{memory.output}}
ASSISTANT_MEMORY_EOF
)
export ASSISTANT_MEMORY

node <<'NODE'
const base = (process.env.ASSISTANT_BASE_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
const memory = process.env.ASSISTANT_MEMORY || "";

if (!memory || !String(memory).trim()) {
	throw new Error("memory input is required");
}

const response = await fetch(`${base}/api/memory/dedup-store`, {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify({ memory }),
	signal: AbortSignal.timeout(25_000),
});

const text = await response.text();
if (!response.ok) {
	console.error(text);
	process.exit(1);
}
console.log(text);
NODE
```

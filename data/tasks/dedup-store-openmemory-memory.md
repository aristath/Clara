---
name: "Deduplicate And Store OpenMemory Memory"
type: "shell"
timeout: 30
description: "Run fast deterministic OpenMemory deduplication, reinforcing exact duplicates and storing anything not clearly duplicated."
---
node <<'NODE'
const memory = {{memory.json}};
const base = (process.env.ASSISTANT_BASE_URL || "http://127.0.0.1:3000").replace(/\/$/, "");

if (!memory || !String(memory).trim()) {
	throw new Error("memory input is required");
}

const response = await fetch(`${base}/api/openmemory/dedup-store`, {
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

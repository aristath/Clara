---
name: "Log"
enabled: true
description: "Save structured log entries as memories."
tags: CORE, log
---

Use this task to save real-world events or observations that may matter later.

The task is generic. Domain-specific skills should live on the device and call this task with a single `domain` value such as `food`, `health.food`, `health.symptom`, `car.maintenance`, or `finance.decision`.

Inputs:

```json
{
  "action": "save",
  "entries": "[{\"domain\":\"food\",\"datetime\":\"2026-05-21 18:30\",\"raw\":[\"fries\"],\"content\":\"John ate fries.\"}]"
}
```

Rules:

- `entries` is a JSON string containing a non-empty array.
- `domain` is the complete category. There is no separate `type`.
- `datetime` is when the item happened, in local `YYYY-MM-DD HH:mm` or `YYYY-MM-DD HH:mm:ss` format.
- `raw` contains the user's wording as a string or array of strings.
- `content` is the readable memory text.
- `metadata` is optional and must be a JSON object when present.

Aliases are stored per domain in `~/.clara/users/<user>/log/taxonomy.json`.

To add or correct an alias:

```json
{
  "action": "alias",
  "domain": "food",
  "alias": "chips",
  "canonical": "fried_potatoes"
}
```

--- step
id: "log"
label: "Log"
type: "shell"
timeout: 60
outputType: "json"
---

```bash
set -euo pipefail

node <<'NODE'
const { mkdir, readFile, writeFile } = await import("node:fs/promises");
const { homedir } = await import("node:os");
const { dirname, join } = await import("node:path");

const taskInput = {
	action: {{action.json}},
	entries: {{entries.json?}},
	domain: {{domain.json?}},
	alias: {{alias.json?}},
	canonical: {{canonical.json?}},
};
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const requiredString = (value, field) => {
	if (typeof value !== "string" || !value.trim()) throw new Error(`${field} is required`);
	return value.trim();
};
const aliasKey = (value, field = "alias") => requiredString(value, field).toLowerCase().replace(/\s+/g, " ").trim();
const slug = (value) => {
	const id = aliasKey(value, "canonical")
		.normalize("NFKD")
		.replace(/\p{Diacritic}/gu, "")
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "");
	if (!id) throw new Error("canonical is required");
	return id;
};
const domainName = (value) => {
	const name = requiredString(value, "domain").toLowerCase().replace(/\s+/g, ".").trim();
	if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) throw new Error("domain must contain only letters, numbers, dots, underscores, or dashes");
	return name;
};
const normalizeDateTime = (value) => {
	const text = requiredString(value, "datetime");
	const match = text.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
	if (!match) throw new Error("datetime must use YYYY-MM-DD HH:mm or YYYY-MM-DD HH:mm:ss");
	const [, y, mo, d, h, mi, s = "00"] = match;
	const date = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
	if (
		date.getFullYear() !== Number(y)
		|| date.getMonth() !== Number(mo) - 1
		|| date.getDate() !== Number(d)
		|| date.getHours() !== Number(h)
		|| date.getMinutes() !== Number(mi)
		|| date.getSeconds() !== Number(s)
	) throw new Error("datetime is not a valid local date/time");
	return `${y}-${mo}-${d} ${h}:${mi}:${s}`;
};
const parseJsonString = (name, raw, fallback) => {
	if (!raw) return fallback;
	try {
		return JSON.parse(raw);
	} catch (err) {
		throw new Error(`${name} must be valid JSON: ${err.message}`);
	}
};
const normalizeTaxonomy = (value) => {
	if (!isRecord(value)) throw new Error("taxonomy must be a JSON object");
	const taxonomy = {};
	for (const [domain, aliases] of Object.entries(value)) {
		const name = domainName(domain);
		if (!isRecord(aliases)) throw new Error(`taxonomy.${name} must be an object`);
		taxonomy[name] = {};
		for (const [alias, canonical] of Object.entries(aliases)) {
			if (typeof canonical === "string" && canonical.trim()) taxonomy[name][aliasKey(alias)] = slug(canonical);
		}
	}
	return taxonomy;
};
const taxonomyPath = process.env.LOG_TAXONOMY_PATH
	|| join(process.env.CLARA_DATA_DIR || join(homedir(), ".clara"), "users", process.env.CLARA_USER_ID || "user-1", "log", "taxonomy.json");
const loadTaxonomy = async () => {
	try {
		return normalizeTaxonomy(JSON.parse(await readFile(taxonomyPath, "utf8")));
	} catch (err) {
		if (err.code === "ENOENT") return {};
		throw err;
	}
};
const saveTaxonomy = async (taxonomy) => {
	await mkdir(dirname(taxonomyPath), { recursive: true });
	await writeFile(taxonomyPath, `${JSON.stringify(normalizeTaxonomy(taxonomy), null, 2)}\n`, "utf8");
};
const rawItems = (value) => {
	const values = Array.isArray(value) ? value : [value];
	const items = values.map((item, index) => requiredString(item, `raw[${index}]`));
	if (!items.length) throw new Error("raw must contain at least one value");
	return items;
};
const entryMetadata = (value) => {
	if (value === undefined || value === null) return {};
	if (!isRecord(value)) throw new Error("metadata must be an object");
	return value;
};
const storeMemory = async (memory, tags, metadata) => {
	const base = (process.env.CLARA_BASE_URL || "http://127.0.0.1:3000").replace(/\/$/, "");
	const response = await fetch(`${base}/api/memory/memories`, {
		method: "POST",
		headers: { "content-type": "application/json", "x-clara-user": process.env.CLARA_USER_ID || "user-1" },
		body: JSON.stringify({ memory, tags, metadata }),
	});
	const text = await response.text();
	if (!response.ok) throw new Error(text || `memory API returned HTTP ${response.status}`);
	return JSON.parse(text);
};

const action = requiredString(taskInput.action, "action");
const taxonomy = await loadTaxonomy();

if (action === "alias") {
	const domain = domainName(taskInput.domain);
	taxonomy[domain] ??= {};
	taxonomy[domain][aliasKey(taskInput.alias)] = slug(taskInput.canonical);
	await saveTaxonomy(taxonomy);
	console.log(JSON.stringify({ ok: true }));
} else if (action === "save") {
	const entries = parseJsonString("entries", taskInput.entries, []);
	if (!Array.isArray(entries) || entries.length === 0) throw new Error("entries must be a non-empty JSON array");
	const ids = [];
	for (const entry of entries) {
		if (!isRecord(entry)) throw new Error("each entry must be an object");
		const domain = domainName(entry.domain);
		const datetime = normalizeDateTime(entry.datetime);
		const raw = rawItems(entry.raw);
		taxonomy[domain] ??= {};
		const canonical = raw.map((item) => {
			const key = aliasKey(item);
			if (!taxonomy[domain][key]) taxonomy[domain][key] = slug(key);
			return taxonomy[domain][key];
		});
		const metadata = { ...entryMetadata(entry.metadata), kind: "log", domain, datetime, raw, canonical };
		const content = typeof entry.content === "string" && entry.content.trim()
			? entry.content.trim()
			: `Log ${domain} at ${datetime}: ${raw.join(", ")}.`;
		const tags = [...new Set(["log", `log.${domain}`, domain, ...canonical.map((id) => `${domain}.${id}`)])];
		const stored = await storeMemory(content, tags, metadata);
		if (!stored.id || typeof stored.id !== "string") throw new Error("memory API did not return an id");
		ids.push(stored.id);
	}
	await saveTaxonomy(taxonomy);
	console.log(JSON.stringify(ids));
} else {
	throw new Error('action must be "save" or "alias"');
}
NODE
```

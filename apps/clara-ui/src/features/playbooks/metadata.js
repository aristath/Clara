export function parsePlaybookMetadata(content) {
	let raw = {}
	try {
		const value = JSON.parse(content)
		if (value && typeof value === "object" && !Array.isArray(value)) raw = value
	} catch {
		/* The raw file editor remains available for repairs. */
	}
	return {
		name: typeof raw.name === "string" ? raw.name : "",
		description: typeof raw.description === "string" ? raw.description : "",
		tags: Array.isArray(raw.tags) ? raw.tags.filter((tag) => typeof tag === "string") : [],
		cwd: typeof raw.cwd === "string" ? raw.cwd : "",
		timeout: typeof raw.timeout === "number" ? raw.timeout : "",
	}
}
export function playbookMetadataPatch(draft) {
	return {
		name: draft.name.trim() || "Untitled playbook",
		description: draft.description.trim() || null,
		tags: draft.tags.length ? draft.tags : null,
		cwd: draft.cwd.trim() || null,
		timeout: typeof draft.timeout === "number" && draft.timeout > 0 ? draft.timeout : null,
	}
}

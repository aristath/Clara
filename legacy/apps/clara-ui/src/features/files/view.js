export function sortFileEntries(entries, sort) {
	const direction = sort.direction === "ascending" ? 1 : -1
	return [...entries].sort((a, b) => {
		if (a.type !== b.type) return a.type === "dir" ? -1 : 1
		if (sort.field === "name") return direction * a.name.localeCompare(b.name)
		const value = (entry) => {
			if (sort.field === "sizeBytes") return entry.sizeBytes
			const timestamp = entry.updatedAt === null ? NaN : Date.parse(entry.updatedAt)
			return Number.isFinite(timestamp) ? timestamp : null
		}
		const left = value(a),
			right = value(b)
		if (left === null && right !== null) return 1
		if (left !== null && right === null) return -1
		return (left !== null && right !== null ? direction * (left - right) : 0) || a.name.localeCompare(b.name)
	})
}
export function pathCrumbs(value) {
	const parts = value.split("/").filter(Boolean)
	const crumbs = [{ label: "@", path: "" }]
	let current = ""
	for (const part of parts) {
		current = joinPath(current, part)
		crumbs.push({ label: part, path: current })
	}
	return crumbs
}
export function joinPath(parent, name) {
	return [parent.replace(/\/+$/, ""), name.replace(/^\/+/, "")].filter(Boolean).join("/")
}
export function parentPath(value) {
	const parts = value.split("/").filter(Boolean)
	parts.pop()
	return parts.join("/")
}
export function isErrorNotice(value) {
	return /\b(error|failed|cannot|must|denied|not found|exists)\b/i.test(value)
}

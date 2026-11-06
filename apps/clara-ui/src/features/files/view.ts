import type { WorkspaceFileEntry } from "@clara/shared"
export type FileSortField = "name" | "sizeBytes" | "updatedAt"
export interface FileSort {
	field: FileSortField
	direction: "ascending" | "descending"
}

export function sortFileEntries(entries: WorkspaceFileEntry[], sort: FileSort): WorkspaceFileEntry[] {
	const direction = sort.direction === "ascending" ? 1 : -1
	return [...entries].sort((a, b) => {
		if (a.type !== b.type) return a.type === "dir" ? -1 : 1
		if (sort.field === "name") return direction * a.name.localeCompare(b.name)
		const value = (entry: WorkspaceFileEntry) => {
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

export function pathCrumbs(value: string): { label: string; path: string }[] {
	const parts = value.split("/").filter(Boolean)
	const crumbs = [{ label: "@", path: "" }]
	let current = ""
	for (const part of parts) {
		current = joinPath(current, part)
		crumbs.push({ label: part, path: current })
	}
	return crumbs
}

export function joinPath(parent: string, name: string): string {
	return [parent.replace(/\/+$/, ""), name.replace(/^\/+/, "")].filter(Boolean).join("/")
}

export function parentPath(value: string): string {
	const parts = value.split("/").filter(Boolean)
	parts.pop()
	return parts.join("/")
}

export function isErrorNotice(value: string): boolean {
	return /\b(error|failed|cannot|must|denied|not found|exists)\b/i.test(value)
}

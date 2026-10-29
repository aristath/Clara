/** Internal transport changes. Markdown remains the only durable document. */
export type DocumentChange = [path: string[], value?: unknown]

export function documentChanges(before: unknown, after: unknown, path: string[] = []): DocumentChange[] {
	if (before === after) return []
	if (Array.isArray(before) && Array.isArray(after)) {
		const changes: DocumentChange[] = []
		for (let i = 0; i < after.length; i++) {
			const child = [...path, String(i)]
			changes.push(
				...(i < before.length
					? documentChanges(before[i], after[i], child)
					: [[child, after[i]] as DocumentChange]),
			)
		}
		if (after.length < before.length) changes.push([[...path, "length"], after.length])
		return changes
	}
	if (
		before &&
		after &&
		typeof before === "object" &&
		typeof after === "object" &&
		!Array.isArray(before) &&
		!Array.isArray(after)
	) {
		const left = before as Record<string, unknown>,
			right = after as Record<string, unknown>
		const leftKeys = Object.keys(left),
			rightKeys = Object.keys(right)
		const resultingKeys = [
			...leftKeys.filter((key) => Object.hasOwn(right, key)),
			...rightKeys.filter((key) => !Object.hasOwn(left, key)),
		]
		if (resultingKeys.length !== rightKeys.length || resultingKeys.some((key, i) => key !== rightKeys[i]))
			return [[path, after]]
		const changes: DocumentChange[] = leftKeys
			.filter((key) => !Object.hasOwn(right, key))
			.map((key) => [[...path, key]])
		for (const key of rightKeys)
			changes.push(
				...(Object.hasOwn(left, key)
					? documentChanges(left[key], right[key], [...path, key])
					: [[[...path, key], right[key]] as DocumentChange]),
			)
		return changes
	}
	return [[path, after]]
}

export function applyDocumentChanges<T>(document: T, changes: DocumentChange[]): T {
	for (const change of changes) {
		const [path, value] = change
		if (!path.length) {
			document = value as T
			continue
		}
		let target = document as Record<string, unknown>
		for (const key of path.slice(0, -1)) target = target[key] as Record<string, unknown>
		const key = path.at(-1)!
		if (change.length === 1) delete target[key]
		else if (Array.isArray(target) && key === "length") target.length = value as number
		else Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
	}
	return document
}

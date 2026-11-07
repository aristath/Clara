/** Special numbers use separate path metadata, never markers inside user data. */
export interface SpecialNumber {
	path: (string | number)[]
	value: string
}
export function encodeGoValues(value: Record<string, unknown>): Record<string, unknown> & { numbers: SpecialNumber[] } {
	const numbers: SpecialNumber[] = []
	function visit(value: unknown, path: (string | number)[]): unknown {
		if (typeof value === "number" && (!Number.isFinite(value) || Object.is(value, -0))) {
			numbers.push({ path, value: Object.is(value, -0) ? "-0" : String(value) })
			return null
		}
		if (Array.isArray(value)) return value.map((v, i) => visit(v, [...path, i]))
		if (value && typeof value === "object")
			return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v, [...path, k])]))
		return value
	}
	return { ...(visit(value, []) as Record<string, unknown>), numbers }
}
export function decodeGoValues<T>(value: T & { numbers?: SpecialNumber[] }): T {
	let result: unknown = value
	for (const { path, value: kind } of value.numbers ?? []) {
		const number = Number(kind)
		if (!path.length) {
			result = number
			continue
		}
		let parent = result as Record<string | number, unknown>
		for (const key of path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>
		parent[path[path.length - 1]] = number
	}
	return result as T
}

// JSON omits undefined fields. Reattach those unchanged values after the native
// string transformation; the execution host never evaluates the path policy.
export function restoreUndefined(before: unknown, after: unknown): unknown {
	if (typeof before === "function" || typeof before === "symbol") return before
	if (before === undefined && after == null) return undefined
	if (
		before &&
		typeof before === "object" &&
		!Array.isArray(before) &&
		Object.getPrototypeOf(before) !== Object.prototype &&
		Object.getPrototypeOf(before) !== null
	)
		return before
	if (Array.isArray(before) && Array.isArray(after))
		return before.map((entry, index) => restoreUndefined(entry, after[index]))
	if (before && after && typeof before === "object" && typeof after === "object") {
		const output = { ...after } as Record<string, unknown>
		for (const [key, value] of Object.entries(before)) output[key] = restoreUndefined(value, output[key])
		return output
	}
	return after
}

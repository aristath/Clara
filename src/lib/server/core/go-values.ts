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

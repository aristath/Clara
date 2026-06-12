/**
 * Shallow copy of `source` without the listed keys, typed as `Omit<T, K>`.
 *
 * Use this when projecting an object down to a narrower public shape — e.g. stripping an
 * internal handle, a sensitive field, or a heavy payload — instead of a
 * `{ key: _unused, ...rest }` destructure (which leaves an unused binding behind and hides
 * the intent). The dropped field is named explicitly, so the projection reads as what it is.
 */
export function omit<T extends object, K extends keyof T>(source: T, ...keys: K[]): Omit<T, K> {
	const blocked = new Set<PropertyKey>(keys)
	return Object.fromEntries(Object.entries(source).filter(([key]) => !blocked.has(key))) as Omit<T, K>
}

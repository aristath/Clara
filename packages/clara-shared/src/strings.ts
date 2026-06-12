/**
 * First candidate that is a non-empty string once trimmed (returns the trimmed value).
 * Empty/whitespace-only and `undefined` candidates are skipped — the intent when
 * resolving a value from a priority of sources (e.g. setting → env → default), where a
 * blank value should fall through to the next source. `??` cannot express this because it
 * keeps `""`; this is the readable alternative to a chain of `||`.
 */
export function firstNonEmpty(...candidates: (string | undefined | null)[]): string | undefined {
	for (const candidate of candidates) {
		const trimmed = candidate?.trim()
		if (trimmed) return trimmed
	}
	return undefined
}

export function chatContextWindow(configuredSize, reportedSize) {
	const configured = configuredSize && configuredSize > 0 ? configuredSize : null
	const discovered = reportedSize ?? null
	if (configured && discovered) return Math.min(configured, discovered)
	return configured ?? discovered
}
const compactTokens = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 })
export function chatContextReadout(tokens, window) {
	const used = tokens !== null && Number.isFinite(tokens) && tokens >= 0 ? tokens : null
	const limit = window !== null && Number.isFinite(window) && window > 0 ? window : null
	const percentage = used !== null && limit !== null ? Math.round((used / limit) * 100) : null
	const compact = (value) => compactTokens.format(value).replace("K", "k")
	return {
		text:
			(used === null ? "—" : compact(used)) +
			(limit === null ? "" : " / " + compact(limit)) +
			(percentage === null ? "" : " · " + percentage + "%"),
		detail:
			used === null
				? "No context usage reported yet"
				: used.toLocaleString() + (limit === null ? "" : " of " + limit.toLocaleString()) + " tokens",
	}
}

export function chatContextWindow(configuredSize?: number, reportedSize?: number): number | null {
	const configured = configuredSize && configuredSize > 0 ? configuredSize : null
	const discovered = reportedSize ?? null
	if (configured && discovered) return Math.min(configured, discovered)
	return configured ?? discovered
}

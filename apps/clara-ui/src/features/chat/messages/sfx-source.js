export function sfxSource(call) {
	if (call.name !== "play_sfx") return null
	let args = call.args
	if (typeof args === "string") {
		try {
			args = JSON.parse(args)
		} catch {
			return null
		}
	}
	if (!args || typeof args !== "object" || Array.isArray(args)) return null
	const value = args
	if (
		typeof value.sequence !== "string" ||
		!value.sequence.trim() ||
		(value.duration !== undefined && typeof value.duration !== "string")
	)
		return null
	return { sequence: value.sequence, ...(typeof value.duration === "string" ? { duration: value.duration } : {}) }
}

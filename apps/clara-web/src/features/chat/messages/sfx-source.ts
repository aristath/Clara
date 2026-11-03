import type { ToolCallPart } from "@clara/shared"

export interface SfxSource {
	sequence: string
	duration?: string
}
export function sfxSource(call: ToolCallPart): SfxSource | null {
	if (call.name !== "play_sfx") return null
	let args: unknown = call.args
	if (typeof args === "string") {
		try {
			args = JSON.parse(args)
		} catch {
			return null
		}
	}
	if (!args || typeof args !== "object" || Array.isArray(args)) return null
	const value = args as Record<string, unknown>
	if (
		typeof value.sequence !== "string" ||
		!value.sequence.trim() ||
		(value.duration !== undefined && typeof value.duration !== "string")
	)
		return null
	return { sequence: value.sequence, ...(typeof value.duration === "string" ? { duration: value.duration } : {}) }
}

import type { MCPPoolLease } from "../integrations/mcp-pool"
import { llmString } from "../llm/strings"
import { presenceStore } from "./store"
import { currentRoomWeather } from "./weather"
import { DEFAULT_PRESENCE_CONTEXT_MESSAGES } from "@clara/shared"

export function relativePresenceTime(timestamp: string, now = Date.now()): string {
	const seconds = Math.max(0, Math.floor((now - Date.parse(timestamp)) / 1000))
	if (seconds < 60) return "just now"
	const [unit, divisor]: [Intl.RelativeTimeFormatUnit, number] =
		seconds < 3600 ? ["minute", 60] : seconds < 86400 ? ["hour", 3600] : ["day", 86400]
	return new Intl.RelativeTimeFormat("en", { numeric: "always" }).format(-Math.floor(seconds / divisor), unit)
}

export async function roomContext(lease?: MCPPoolLease, limit = DEFAULT_PRESENCE_CONTEXT_MESSAGES): Promise<string> {
	const lines = [llmString("presence.room_instructions")]
	try {
		const { entries, warnings } = limit === 0 ? { entries: [], warnings: [] } : presenceStore().recentUnique(limit)
		if (warnings.length)
			lines.push("Some saved presence entries are temporarily unreadable; they have not been deleted.")
		if (limit === 0) lines.push("Saved presence entries are not included in this context.")
		else if (!entries.length && !warnings.length) lines.push("No presence entries saved yet.")
		for (const entry of entries)
			lines.push(`- ${relativePresenceTime(entry.created_at)}: ${JSON.stringify(entry.text)}`)
	} catch {
		lines.push("Saved presence is temporarily unavailable. Do not infer an emotional state from its absence.")
	}
	try {
		const weather = await currentRoomWeather(lease)
		if (weather) lines.push(`Outside in Corinth: ${weather}.`)
	} catch {
		/* Weather is optional context, never an error in Clara's room. */
	}
	return lines.join("\n")
}

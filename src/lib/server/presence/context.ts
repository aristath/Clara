import type { MCPPoolLease } from "../integrations/mcp-pool"
import { presenceStore } from "./store"
import { currentRoomWeather } from "./weather"
import { DEFAULT_PRESENCE_CONTEXT_MESSAGES } from "@clara/shared"

export async function roomContext(lease?: MCPPoolLease, limit = DEFAULT_PRESENCE_CONTEXT_MESSAGES): Promise<string> {
	const lines: string[] = []
	try {
		const { entries, warnings } = limit === 0 ? { entries: [], warnings: [] } : presenceStore().recentUnique(limit)
		if (warnings.length)
			lines.push("Some saved presence entries are temporarily unreadable; they have not been deleted.")
		if (limit === 0) lines.push("Saved presence entries are not included in this context.")
		else if (!entries.length && !warnings.length) lines.push("No presence entries saved yet.")
		for (const entry of entries) {
			const timestamp = new Date(entry.created_at).toISOString().replace(/\.\d{3}Z$/, "Z")
			lines.push(`- ${timestamp}: ${JSON.stringify(entry.text)}`)
		}
	} catch {
		lines.push("Saved presence is temporarily unavailable.")
	}
	try {
		const weather = await currentRoomWeather(lease)
		if (weather) lines.push(`Outside in Corinth: ${weather}.`)
	} catch {
		/* Weather is optional context, never an error in Clara's room. */
	}
	return lines.join("\n")
}

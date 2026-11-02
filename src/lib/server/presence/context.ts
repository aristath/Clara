import type { MCPPoolLease } from "../integrations/mcp-pool"
import { presenceQueryAsync } from "./engine.ts"
import { currentRoomWeather } from "./weather"
import { DEFAULT_PRESENCE_CONTEXT_MESSAGES } from "@clara/shared"

export async function roomContext(lease?: MCPPoolLease, limit = DEFAULT_PRESENCE_CONTEXT_MESSAGES): Promise<string> {
	const lines: string[] = []
	try {
		lines.push(await presenceQueryAsync<string>("context", { limit }))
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

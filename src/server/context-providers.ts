import { readImageRecipe } from "$lib/server/integrations/image-recipes"
import { soundCatalogContext } from "$lib/server/integrations/sound-library"
import { currentRoomWeather } from "$lib/server/presence/weather"
import { resolvePresenceDates } from "$lib/server/presence/engine"
import { mcpHandleIdentity } from "$lib/server/integrations/mcp-pool"
import type { MCPClientHandle } from "$lib/server/integrations/mcp"

/** Reads from providers still owned by the retained execution/services host. */
export async function contextProvider(args: Record<string, unknown>): Promise<unknown> {
	switch (args.provider) {
		case "image-catalog":
			return readImageRecipe()
		case "sound-catalog":
			try {
				return soundCatalogContext()
			} catch (error) {
				console.warn(
					"sound catalog context lookup skipped:",
					error instanceof Error ? error.message : String(error),
				)
				throw error
			}
		case "weather": {
			const handle = mcpHandleIdentity(args.handle as MCPClientHandle)
			return (
				(await currentRoomWeather({ handles: () => [handle] } as Parameters<typeof currentRoomWeather>[0])) ??
				null
			)
		}
		case "presence-dates": {
			const input: Record<string, unknown> = {}
			resolvePresenceDates({ result: undefined, dates: args.dates as string[] }, input)
			return input.dates
		}
		default:
			throw new Error("Unknown context provider")
	}
}

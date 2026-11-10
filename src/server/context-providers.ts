import { legacyHelperState } from "./legacy-lifecycle"
import { soundCatalogContext } from "$lib/server/integrations/sound-library"
import { currentRoomWeather } from "$lib/server/presence/weather"
import { mcpHandleIdentity } from "$lib/server/integrations/mcp-pool"
import type { MCPClientHandle } from "$lib/server/integrations/mcp"

/** Reads from providers still owned by the retained execution/services host. */
export async function contextProvider(args: Record<string, unknown>, _signal?: AbortSignal): Promise<unknown> {
	switch (args.provider) {
		case "legacy-lifecycle":
			return legacyHelperState()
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
		default:
			throw new Error("Unknown context provider")
	}
}

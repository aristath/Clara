import { legacyHelperState } from "./legacy-lifecycle"
import { currentRoomWeather } from "$lib/server/presence/weather"
import { mcpHandleIdentity } from "$lib/server/integrations/mcp-pool"
import type { MCPClientHandle } from "$lib/server/integrations/mcp"

/** Reads from providers still owned by the retained execution/services host. */
export async function contextProvider(args: Record<string, unknown>, _signal?: AbortSignal): Promise<unknown> {
	switch (args.provider) {
		case "legacy-lifecycle":
			return legacyHelperState()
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

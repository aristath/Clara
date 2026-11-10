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
		case "chat-run": {
			const { observeNativeChatRun } = await import("$lib/server/chat/run-state")
			observeNativeChatRun(args.state as Parameters<typeof observeNativeChatRun>[0])
			return null
		}
		case "agent-work-change": {
			const { notifyAgentWorkChanged } = await import("$lib/server/core/agent-busy")
			notifyAgentWorkChanged()
			return null
		}
		case "sent-context": {
			const { saveContextSnapshot } = await import("$lib/server/chat/context-snapshot")
			saveContextSnapshot(
				String(args.directory),
				String(args.sessionId),
				args.snapshot as Parameters<typeof saveContextSnapshot>[2],
			)
			return null
		}
		case "agent-work": {
			const { listLocalAgentWork } = await import("$lib/server/core/agent-busy")
			return listLocalAgentWork()
		}
		case "agent-idle-facts": {
			const { listLocalAgentWork, latestChatMessageAt } = await import("$lib/server/core/agent-busy")
			return { active: listLocalAgentWork(), latestChatMessageAt: latestChatMessageAt() }
		}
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

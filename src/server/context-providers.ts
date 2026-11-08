import { readImageRecipe } from "$lib/server/integrations/image-recipes"
import { soundCatalogContext } from "$lib/server/integrations/sound-library"
import { currentRoomWeather } from "$lib/server/presence/weather"
import { resolvePresenceDates } from "$lib/server/presence/engine"
import { mcpHandleIdentity } from "$lib/server/integrations/mcp-pool"
import type { MCPClientHandle } from "$lib/server/integrations/mcp"

/** Reads from providers still owned by the retained execution/services host. */
export async function contextProvider(args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
	switch (args.provider) {
		case "playbook-transport": {
			const { deliverNativePlaybookStream } = await import("$lib/server/playbooks/live-run-streams")
			deliverNativePlaybookStream(args as unknown as Parameters<typeof deliverNativePlaybookStream>[0])
			return null
		}
		case "playbook-stream": {
			const { getAppHandle } = await import("$lib/server/core/app-store")
			const { observeNativePlaybookStream } = await import("$lib/server/playbooks/live-run-streams")
			const id = String(args.id)
			return { record: getAppHandle().getPlaybookRun(id), ...observeNativePlaybookStream(id) }
		}
		case "playbook-stream-expired": {
			const { expireNativePlaybookStream } = await import("$lib/server/playbooks/live-run-streams")
			expireNativePlaybookStream(String(args.host), String(args.id), String(args.generation))
			return null
		}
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
		case "mcp-pool": {
			const { mcpQuery, mcpQueryAsync } = await import("$lib/server/integrations/mcp-engine")
			const operation = String(args.operation)
			const fields = args.fields as Record<string, unknown>
			if (operation === "acquire" || operation === "retain-generation" || operation === "snapshot")
				return mcpQuery(operation, fields)
			if (operation === "ensure" || operation === "release" || operation === "initial")
				return mcpQueryAsync(operation, fields, signal)
			if (operation === "types") {
				const { callMCPResult } = await import("$lib/server/integrations/mcp")
				const { currentUserId } = await import("$lib/server/core/users")
				return callMCPResult(
					mcpHandleIdentity(fields.handle as MCPClientHandle),
					"type_configuration",
					{ user: currentUserId(), schemas: true },
					signal,
				)
			}
			throw new Error("Unknown MCP pool observation")
		}
		case "agent-work": {
			const { listLocalAgentWork } = await import("$lib/server/core/agent-busy")
			return listLocalAgentWork()
		}
		case "agent-idle-facts": {
			const { listLocalAgentWork, latestChatMessageAt } = await import("$lib/server/core/agent-busy")
			return { active: listLocalAgentWork(), latestChatMessageAt: latestChatMessageAt() }
		}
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

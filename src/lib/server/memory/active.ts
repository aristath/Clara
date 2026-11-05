import type { Settings } from "@clara/shared"
import { loadDeviceSettings } from "../core/settings"

/** Only this explicit choice re-enables the retained engine. Failures never do. */
export function isLegacyMemory(settings?: Pick<Settings, "memoryEngine">): boolean {
	try {
		return (settings ?? loadDeviceSettings()).memoryEngine === "legacy"
	} catch {
		return false
	}
}

export const legacyMemoryToolNames = new Set([
	"memory_create",
	"memory_read",
	"memory_update",
	"memory_delete",
	"memory_search",
	"memory_list",
	"memory_vocabulary",
	"memory_graph",
])

/** Direct MCP writes have durable receipts keyed by the original invocation. */
export const songyaWriteToolNames = new Set([
	"mcp__songya__save_memory",
	"mcp__songya__save_entity",
	"mcp__songya__save_topic",
	"mcp__songya__save_story",
])

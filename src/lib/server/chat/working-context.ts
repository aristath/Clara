import type { Settings } from "@clara/shared"
import type { MCPPoolLease } from "../integrations/mcp-pool"
import { roomContext } from "../presence/context"
import { memoryVocabularyContext } from "../memory/vocabulary-context"
import { toolInventoryMessage, type ToolExposure } from "./tool-exposure"

/** Refreshed immediately before a model request and when building an inspection preview. */
export async function workingContextSuffix(
	lease: MCPPoolLease | undefined,
	exposure: ToolExposure | undefined,
	settings: Settings,
	signal: AbortSignal,
): Promise<string> {
	const inventory = exposure?.availableToolNames ? (toolInventoryMessage(exposure).content as string) : ""
	return [
		await roomContext(lease, settings.presenceContextMessages),
		inventory,
		await memoryVocabularyContext(settings, signal),
	]
		.filter(Boolean)
		.join("\n\n")
}

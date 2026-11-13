import { DEFAULT_PRESENCE_CONTEXT_MESSAGES } from "../../../../apps/clara-ui/src/browser/index.js"
import { prepareSystemContext } from "../chat/system-context"
import type { MCPPoolLease } from "../integrations/mcp-pool"

/** Exercise room gathering through the same native assembly as a real chat. */
export async function roomContext(lease?: MCPPoolLease, limit = DEFAULT_PRESENCE_CONTEXT_MESSAGES): Promise<string> {
	const frame = await prepareSystemContext({
		settings: {
			defaultModel: "fixture",
			llmBaseUrl: "http://unused",
			llmApiKey: "",
			presenceContextMessages: limit,
			workspace: "/tmp",
			mcpServers: [],
		},
		workspace: "/tmp",
		lease,
	})
	return frame.snapshot.values?.ROOM as string
}

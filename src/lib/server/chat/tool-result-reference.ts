import { toolResultQuery } from "./tool-results-engine.ts"
/** A result stays owned by its current conversation, independent of job retirement. */
export function chatToolResultId(messageId: number | undefined, partId: string): string | undefined {
	try {
		return toolResultQuery<string | null>("message-reference", { messageId, partId }) ?? undefined
	} catch (error) {
		if (error instanceof Error && error.message === "URI malformed")
			throw new URIError(error.message, { cause: error })
		throw error
	}
}
export function parseChatToolResultId(id: string): { messageId: number; partId: string } | null {
	return toolResultQuery("parse-reference", { id })
}
export function resultRetrievalInstruction(id: string): string {
	return `Result compacted. Retrieve the original with read_tool_result(${JSON.stringify({ result_id: id })}).`
}

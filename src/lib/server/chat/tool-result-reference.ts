/** A result is owned by the current chat, independent of job retirement or file location. */
export function chatToolResultId(messageId: number | undefined, partId: string): string | undefined {
	return Number.isSafeInteger(messageId) && messageId! > 0
		? `message:${messageId}:result:${encodeURIComponent(partId)}`
		: undefined
}

export function parseChatToolResultId(id: string): { messageId: number; partId: string } | null {
	if (!id.startsWith("message:")) return null
	const match = /^message:([1-9]\d*):result:(.+)$/u.exec(id)
	if (!match || !Number.isSafeInteger(Number(match[1]))) throw new Error("Invalid chat result reference")
	let partId: string
	try {
		partId = decodeURIComponent(match[2])
	} catch {
		throw new Error("Invalid chat result reference")
	}
	return { messageId: Number(match[1]), partId }
}

export function resultRetrievalInstruction(id: string): string {
	return `Result compacted. Retrieve the original with read_tool_result(${JSON.stringify({ result_id: id })}).`
}

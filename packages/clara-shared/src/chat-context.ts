/** The request body Clara sends to the model API. Content, including media payloads, is unmodified. */
export interface ChatModelRequest {
	model: string
	messages: unknown[]
	tools?: unknown[]
	[key: string]: unknown
}

export interface ChatContextSnapshot {
	template?: ContextTemplateSource
	memoryOmissions?: { messageId: number; memoryId: string; reason: "context_window" }[]
	source: "sent" | "preview"
	capturedAt: number
	runId?: string
	requestIndex?: number
	request: ChatModelRequest
}

export interface ContextTemplateSource {
	kind: "default" | "override"
	path: string
	sha256: string
}

/** The request body Clara sends to the model API. Content, including media payloads, is unmodified. */
export interface ChatModelRequest {
	model: string
	messages: unknown[]
	tools?: unknown[]
	[key: string]: unknown
}
export interface ChatContextSnapshot {
	tokenCount?: ChatContextCount
	template?: ContextTemplateSource
	memoryOmissions?: {
		messageId: number
		memoryId: string
		reason: "context_window"
	}[]
	source: "sent" | "preview"
	capturedAt: number
	runId?: string
	requestIndex?: number
	request: ChatModelRequest
}
/** Current prepared input, measured by the loaded model's tokenizer. */
export interface ChatContextCount {
	tokens: number | null
	model: string
	contextWindow: number
	capturedAt: number
	error?: string
}
export interface ContextTemplateSource {
	kind: "default" | "override"
	path: string
	sha256: string
}

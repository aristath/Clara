import { responseCall } from "../llm/response-engine"
import type OpenAI from "openai"
import { tagMessageReference, type MessageReference } from "./message-projection"
import { contextOwner, contextOwnerSync } from "./context-owner"
import { COMPACTED_CONTEXT, CONTEXT_SEGMENTS, type CompactSegment } from "./compact-view"

export function modelSupportsMultimodalInput(model?: string | null): boolean {
	return responseCall<{ multimodal: boolean }>("model-capabilities", [model]).multimodal
}
export interface IncomingChatMessage {
	[COMPACTED_CONTEXT]?: true
	[CONTEXT_SEGMENTS]?: CompactSegment[]
	id?: number
	created_at?: number
	role: "user" | "assistant"
	content: unknown
}
interface ToOpenAIMessageOptions {
	model?: string | null
	sessionId?: string
	preserveReasoning?: boolean
	runtimeInput?: boolean | "inner_thought" | "private_branch"
}
type Message = OpenAI.Chat.ChatCompletionMessageParam
interface Projection {
	messages: Message[]
	reference?: MessageReference
}

export function messageParamText(message: Message): string {
	return contextOwnerSync({ op: "message-text", message })
}
function request(message: IncomingChatMessage, options: ToOpenAIMessageOptions, planning: boolean) {
	return {
		op: "message-project",
		planning,
		options,
		message,
		segments: message[CONTEXT_SEGMENTS],
		compacted: message[COMPACTED_CONTEXT] === true,
		supportsTools: responseCall<{ tools: boolean }>("model-capabilities", [options.model]).tools,
	}
}
function messages(projection: Projection): Message[] {
	if (projection.reference)
		for (const message of projection.messages) tagMessageReference(message, projection.reference)
	return projection.messages
}
/** Planning never resolves assets or reads attachment bytes. */
export function toPlanningWireMessages(message: IncomingChatMessage, options: ToOpenAIMessageOptions = {}): Message[] {
	return messages(contextOwnerSync(request(message, options, true)))
}
/** Go resolves only native-generated media slots through the single media owner. */
export async function toWireMessages(
	message: IncomingChatMessage,
	options: ToOpenAIMessageOptions = {},
): Promise<Message[]> {
	return messages(await contextOwner(request(message, options, false)))
}
export async function toolMediaMessages(parts: readonly { assetId: string; alt?: string }[]): Promise<Message[]> {
	return messages(await contextOwner({ op: "message-project", toolMedia: true, parts }))
}

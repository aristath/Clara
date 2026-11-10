import { modelTestClient } from "../llm/http-test-support"
import type OpenAI from "openai"
import { chatStore } from "./file-store"
import { contextOwner } from "./context-owner"
import type { MessageReference } from "./message-projection"
import type { ContextTemplateSource } from "@clara/shared"
import { createSystemContextFrame } from "./system-context"

/** Controlled provider text still traverses the actual native frame renderer. */
export function contextFrameFixture(
	header: string,
	runtime = "",
	thought = "",
	source: ContextTemplateSource = { kind: "default", path: "fixture", sha256: "fixture" },
) {
	return createSystemContextFrame({
		template: {
			text: "{{SOUL}}{{#RUNTIME_CONTEXT}}{{WORKING_MEMORY}}{{/RUNTIME_CONTEXT}}{{#NEW_THOUGHT}}{{ADDITIONAL_INSTRUCTIONS}}{{/NEW_THOUGHT}}{{CHAT_MESSAGES}}",
			source,
		},
		values: {
			SOUL: header,
			RUNTIME_CONTEXT: true,
			WORKING_MEMORY: runtime,
			NEW_THOUGHT: Boolean(thought),
			ADDITIONAL_INSTRUCTIONS: thought,
		},
		newThought: Boolean(thought),
	})
}

/** Inspect actual native assembly without admitting a model or effect. */
export async function assembledContextFixture(sessionId: string, files = chatStore()) {
	const model = await modelTestClient(() => {
		throw new Error("Assembly inspection must not generate a completion")
	})
	return contextOwner<{
		cleanMessages: OpenAI.Chat.ChatCompletionMessageParam[]
		references: (MessageReference | null)[]
	}>({
		op: "assemble-chat",
		directory: files.directory,
		sessionId,
		frame: contextFrameFixture("Context").snapshot,
		settings: {
			llmBaseUrl: model.baseURL,
			llmApiKey: model.apiKey,
			defaultModel: "fixture",
			contextSize: Number.MAX_SAFE_INTEGER,
			memoryContext: { enabled: false },
		},
	})
}

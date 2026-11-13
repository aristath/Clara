import { modelTestClient } from "../llm/http-test-support"
import type OpenAI from "openai"
import { chatStore } from "./file-store"
import { contextOwner } from "./context-owner"
import type { MessageReference } from "./message-projection"
import type { ContextTemplateSource } from "../../../../apps/clara-ui/src/browser/index.js"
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
			text: '{{SOUL}}{{CHAT_MESSAGES}}{{RECALLED_MEMORIES}}{{#MESSAGE_RUNTIME}}{{#WORKING_MEMORY}}<clara_runtime>\n{"kind":"context_state","content":{{#JSON}}{{WORKING_MEMORY}}{{/JSON}}}\n</clara_runtime>{{/WORKING_MEMORY}}{{RECALL_STATUS}}{{/MESSAGE_RUNTIME}}{{#NEW_THOUGHT}}{{#MESSAGE_CONTINUATION}}{{ADDITIONAL_INSTRUCTIONS}}{{/MESSAGE_CONTINUATION}}{{/NEW_THOUGHT}}{{#FORMAT_RECOLLECTION}}<clara_recollection>\n{{DATA}}\n</clara_recollection>{{/FORMAT_RECOLLECTION}}',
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

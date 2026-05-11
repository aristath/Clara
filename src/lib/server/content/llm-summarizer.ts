import { createLLMClient } from "../integrations/llm.ts"
import { loadSettings } from "../core/settings.ts"
import type { ContentSummarizer, ContentSummaryInput } from "./summarizer.ts"

interface LlmSummarizerDeps {
	loadSettings?: typeof loadSettings
	createClient?: typeof createLLMClient
}

export function createLlmContentSummarizer(deps: LlmSummarizerDeps = {}): ContentSummarizer {
	return {
		id: "llm:default",
		backend: "llm",
		async summarize(input: ContentSummaryInput, signal: AbortSignal): Promise<string> {
			const settings = await (deps.loadSettings ?? loadSettings)()
			if (!settings.defaultModel) throw new Error("No default model configured for LLM summary fallback")
			const client = (deps.createClient ?? createLLMClient)(settings.llmBaseUrl, settings.llmApiKey)
			const response = await client.chat.completions.create({
				model: settings.defaultModel,
				messages: [{ role: "user", content: `Summarize this article in a paragraph.\n\n${input.content}` }],
			}, { signal })
			return response.choices[0]?.message?.content?.trim() ?? ""
		},
	}
}

export function getDefaultLlmContentSummarizer(): ContentSummarizer {
	defaultLlmSummarizer ??= createLlmContentSummarizer()
	return defaultLlmSummarizer
}

let defaultLlmSummarizer: ContentSummarizer | undefined

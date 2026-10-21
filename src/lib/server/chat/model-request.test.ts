import { expect, it } from "vitest"
import { buildModelRequest } from "./model-request"
import type OpenAI from "openai"

it("starts a fresh assistant generation with thinking enabled and the conversation unchanged", () => {
	const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
		{ role: "system", content: "Existing guidance" },
		{ role: "user", content: "An earlier question" },
		{ role: "assistant", content: "A completed answer." },
	]
	const request = buildModelRequest({ model: "model", tools: [], newThought: true, reasoningEffort: "off", messages })
	expect(request.messages).toBe(messages)
	expect(request).toMatchObject({
		continue_final_message: false,
		add_generation_prompt: true,
		chat_template_kwargs: { enable_thinking: true, preserve_thinking: true },
	})
	expect(request).not.toHaveProperty("reasoning_effort", "off")
})

it("preserves the selected active reasoning effort for a new thought", () => {
	const request = buildModelRequest({
		model: "model",
		tools: [],
		newThought: true,
		reasoningEffort: "medium",
		messages: [],
	})
	expect(request).toMatchObject({ reasoning_effort: "medium", chat_template_kwargs: { enable_thinking: true } })
})

it("leaves ordinary generation unchanged", () => {
	const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: "user", content: "Hello" }]
	const request = buildModelRequest({ model: "model", tools: [], messages })
	expect(request.messages).toBe(messages)
	expect(request).not.toHaveProperty("continue_final_message")
	expect(request).not.toHaveProperty("add_generation_prompt")
})

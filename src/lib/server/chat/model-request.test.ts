import { expect, it } from "vitest"
import { buildModelRequest, budgetModelRequest } from "./model-request"
import { contextSafetyMargin, estimateRequestSafetyTokens } from "./context-budget"
import type OpenAI from "openai"

it("budgets only request fields when a real turn also carries cyclic runtime objects", () => {
	const client: { self?: unknown } = {}
	client.self = client
	const input = {
		model: "model",
		messages: [{ role: "user" as const, content: "Hello" }],
		tools: [],
		contextWindow: 8192,
		maxTokens: 1,
		client,
	}
	const request = { ...buildModelRequest(input), client }
	expect(request.max_tokens).toBe(1)
	budgetModelRequest(request, input)
	expect(request.max_tokens).toBe(1)
	expect(request.client).toBe(client)
})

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

it("budgets the actual request again after results or system fallback expand it", () => {
	const request = buildModelRequest({ model: "test", tools: [], messages: [{ role: "user", content: "Original" }] })
	request.messages.push({ role: "user", content: "Runtime observation ".repeat(200) })
	budgetModelRequest(request, { contextWindow: 8192, maxTokens: 6400 })
	expect(request.max_tokens).toBe(8192 - contextSafetyMargin(8192) - estimateRequestSafetyTokens(request.messages))
	request.messages.push({ role: "user", content: "Too much data ".repeat(3000) })
	expect(() => budgetModelRequest(request, { contextWindow: 8192, maxTokens: 6400 })).toThrow(
		"no room for a response",
	)
})

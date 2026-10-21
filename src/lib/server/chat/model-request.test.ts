import { expect, it } from "vitest"
import { buildModelRequest } from "./model-request"
import { tagMessageReference } from "./message-projection"
import { recollectionMessage } from "./related-memories"
import { runtimeData } from "@clara/shared"
import type OpenAI from "openai"

it("opens the original assistant prefix after runtime observations without adding instructions", () => {
	const prefix = tagMessageReference(
		{ role: "assistant", content: "I was wondering whether" },
		{ sessionId: "chat", messageId: 2 },
	)
	const observation: OpenAI.Chat.ChatCompletionMessageParam = {
		role: "user",
		name: "clara_runtime",
		content: runtimeData({ kind: "inline_action_result", status: "completed" }),
	}
	const memory = recollectionMessage(2, { id: "m", score: 1, content: "A recollection" })
	const request = buildModelRequest({
		model: "model",
		tools: [],
		continueMessageId: 2,
		messages: [{ role: "system", content: "Existing guidance" }, prefix, observation, memory],
	})
	expect(request).toMatchObject({ continue_final_message: true, add_generation_prompt: false, echo: false })
	expect(request.messages).toEqual([{ role: "system", content: "Existing guidance" }, observation, memory, prefix])
})

it("does not silently continue a different response or move a later user message", () => {
	const prefix = tagMessageReference({ role: "assistant", content: "Original" }, { sessionId: "chat", messageId: 2 })
	expect(() => buildModelRequest({ model: "model", tools: [], continueMessageId: 3, messages: [prefix] })).toThrow(
		/no longer available/,
	)
	expect(() =>
		buildModelRequest({
			model: "model",
			tools: [],
			continueMessageId: 2,
			messages: [prefix, { role: "user", content: "New question" }],
		}),
	).toThrow(/another conversation message/)
})

it("leaves ordinary generation unchanged", () => {
	const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [{ role: "user", content: "Hello" }]
	const request = buildModelRequest({ model: "model", tools: [], messages })
	expect(request.messages).toBe(messages)
	expect(request).not.toHaveProperty("continue_final_message")
	expect(request).not.toHaveProperty("add_generation_prompt")
})

it("reassembles text split by an asynchronous receipt into one literal prefix", () => {
	const reference = { sessionId: "chat", messageId: 2 }
	const first = tagMessageReference({ role: "assistant", content: "An unfini" }, reference)
	const last = tagMessageReference({ role: "assistant", content: "shed thought" }, reference)
	const observation: OpenAI.Chat.ChatCompletionMessageParam = {
		role: "user",
		name: "clara_runtime",
		content: runtimeData({ kind: "inline_action_result" }),
	}
	const request = buildModelRequest({
		model: "model",
		tools: [],
		continueMessageId: 2,
		messages: [first, observation, last],
	})
	expect(request.messages).toEqual([observation, { role: "assistant", content: "An unfinished thought" }])
})

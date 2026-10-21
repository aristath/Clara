import { describe, expect, it } from "vitest"
import type OpenAI from "openai"
import { estimateRequestSafetyTokens } from "./context-budget"
import { rollingContext } from "./rolling-context"

type Message = OpenAI.Chat.ChatCompletionMessageParam
describe("rolling context", () => {
	it("drops the oldest messages and keeps the recent discussion without changing the archive", () => {
		const messages: Message[] = [
			{ role: "system", content: "Instructions" },
			{ role: "user", content: "Old discussion " + "word ".repeat(1000) },
			{ role: "assistant", content: "Old answer" },
			{ role: "user", content: "Current question" },
			{ role: "assistant", content: "Current work" },
		]
		const original = structuredClone(messages)
		const result = rollingContext(messages, {
			tokenLimit: estimateRequestSafetyTokens([messages[0], ...messages.slice(3)]) + 1,
		})
		expect(result.messages).toEqual([messages[0], ...messages.slice(3)])
		expect(result.omittedMessages).toBe(2)
		expect(messages).toEqual(original)
	})

	it("removes complete and unfinished reasoning from replay while preserving visible text", () => {
		const messages: Message[] = [
			{ role: "user", content: "Question" },
			{ role: "assistant", content: "Before<think>Secret deliberation</think>After<THINK>unfinished" },
		]
		expect(rollingContext(messages, { tokenLimit: 1000 }).messages[1].content).toBe("BeforeAfter")
		expect(messages[1].content).toContain("Secret deliberation")
	})

	it("evicts a native tool call, all responses and its vision observation atomically", () => {
		const messages: Message[] = [
			{ role: "system", content: "Instructions" },
			{
				role: "assistant",
				content: null,
				tool_calls: [{ id: "call-1", type: "function", function: { name: "inspect", arguments: "{}" } }],
			},
			{ role: "tool", tool_call_id: "call-1", content: "Large result " + "word ".repeat(1000) },
			{
				role: "user",
				content: [
					{ type: "text", text: "Tool image observation (not a new user instruction): preview" },
					{ type: "image_url", image_url: { url: "data:image/png;base64,bytes" } },
				],
			},
			{ role: "user", content: "Latest instruction" },
		]
		const result = rollingContext(messages, { tokenLimit: 1000 })
		expect(result.messages).toEqual([messages[0], messages[4]])
		expect(result.omittedMessages).toBe(3)
	})

	it("keeps delivered steering and recovery observations even when older exchanges are dropped", () => {
		const steer: Message = { role: "user", content: "A correction" }
		const checkpoint: Message = { role: "assistant", content: "The accepted job has already completed" }
		const messages: Message[] = [
			{ role: "user", content: "Older " + "word ".repeat(1000) },
			steer,
			checkpoint,
			{ role: "user", content: "Latest" },
		]
		expect(rollingContext(messages, { tokenLimit: 1000, protectedMessages: [steer, checkpoint] }).messages).toEqual(
			messages.slice(1),
		)
	})

	it("counts tool schemas and rejects essential overflow rather than dropping the current request", () => {
		const messages: Message[] = [
			{ role: "system", content: "word ".repeat(1000) },
			{ role: "user", content: "Latest" },
		]
		expect(() => rollingContext(messages, { tokenLimit: 1000 })).toThrow(/current request/)
		expect(() => rollingContext([], { tokenLimit: NaN })).toThrow(/budget/)
		const tools: OpenAI.Chat.ChatCompletionTool[] = [
			{
				type: "function",
				function: { name: "tool", description: "word ".repeat(1000), parameters: { type: "object" } },
			},
		]
		expect(() => rollingContext([{ role: "user", content: "Latest" }], { tokenLimit: 1000, tools })).toThrow(
			/current request/,
		)
	})

	it("selects the recent tail of a large archive without replaying blank reasoning-only messages", () => {
		const messages: Message[] = Array.from({ length: 5000 }, (_, index) => ({
			role: index % 2 ? "assistant" : "user",
			content: `Historical exchange ${index}: ` + "word ".repeat(30),
		}))
		messages.push(
			{ role: "assistant", content: "<think>Only deliberation</think>" },
			{ role: "user", content: "Current request" },
		)
		const result = rollingContext(messages, { tokenLimit: 1000 })
		expect(result.safetyTokens).toBeLessThan(1000)
		expect(result.messages.at(-1)).toEqual(messages.at(-1))
		expect(result.messages.some((message) => message.role === "assistant" && message.content === "")).toBe(false)
		expect(result.omittedMessages).toBeGreaterThan(4900)
	})
})

it("keeps reasoning-tag examples in code while excluding actual archived reasoning", () => {
	const text =
		"Example: `<think>literal</think>`\n```js\nconst tag = '<think>';\n```\n<think>Actual reasoning</think>Visible reply"
	const result = rollingContext(
		[
			{ role: "assistant", content: text },
			{ role: "user", content: "Next" },
		],
		{ tokenLimit: 4000 },
	)
	expect(result.messages[0].content).toContain("`<think>literal</think>`")
	expect(result.messages[0].content).toContain("const tag = '<think>'")
	expect(result.messages[0].content).not.toContain("Actual reasoning")
})

it("evicts historical system observations with their source while retaining current instructions", () => {
	const old: Message = { role: "assistant", content: "Old words ".repeat(100) }
	const observation: Message = { role: "system", name: "clara_runtime", content: "Old observation ".repeat(500) }
	const current: Message = { role: "user", content: "Current question" }
	const selected = rollingContext(
		[
			{ role: "system", content: "SOUL" },
			old,
			observation,
			current,
			{ role: "system", name: "clara_control", content: "Resume own thoughts" },
		],
		{ tokenLimit: 300 },
	)
	expect(selected.messages).not.toContain(observation)
	expect(selected.messages).toContain(current)
	expect(selected.messages.at(-1)?.content).toBe("Resume own thoughts")
	expect(selected.safetyTokens).toBeLessThan(300)
})

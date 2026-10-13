import { describe, expect, it } from "vitest"
import type OpenAI from "openai"
import { recoverBoundedContext } from "./context-fallback"
import { estimateRequestSafetyTokens } from "./compaction"

type Message = OpenAI.Chat.ChatCompletionMessageParam

describe("context fallback after failed compaction", () => {
	it("keeps the original request when it already fits", () => {
		const messages: Message[] = [
			{ role: "system", content: "Instructions" },
			{ role: "user", content: "Hello" },
		]
		const result = recoverBoundedContext(messages, { contextWindow: 8_000 })
		expect(result.messages).toEqual(messages)
		expect(result.omittedMessages).toBe(0)
	})

	it("removes oldest complete turns, preserving system instructions and the exact latest request", () => {
		const system: Message = { role: "system", content: "Keep these instructions" }
		const latest: Message = { role: "user", content: "Continue our work" }
		const messages: Message[] = [
			system,
			{ role: "user", content: "Old request" },
			{ role: "assistant", content: "x".repeat(20_000) },
			{ role: "user", content: "Recent question" },
			{ role: "assistant", content: "Recent answer" },
			latest,
		]
		const before = structuredClone(messages)
		const result = recoverBoundedContext(messages, { contextWindow: 8_000 })
		expect(result.messages[0].role).toBe("system")
		expect(result.messages[0].content).toContain("Keep these instructions")
		expect(result.messages.filter((message) => message.role === "system")).toHaveLength(1)
		expect(result.messages).toContainEqual(latest)
		expect(result.messages).toContainEqual({ role: "user", content: "Recent question" })
		expect(result.messages).not.toContainEqual({ role: "user", content: "Old request" })
		expect(result.safetyTokens).toBeLessThan(6_000)
		expect(messages).toEqual(before)
	})

	it("never leaves orphaned native tool results when removing a turn", () => {
		const messages: Message[] = [
			{ role: "user", content: "Old request" },
			{
				role: "assistant",
				content: null,
				tool_calls: [{ id: "old-call", type: "function", function: { name: "read_file", arguments: "{}" } }],
			},
			{ role: "tool", tool_call_id: "old-call", content: "x".repeat(20_000) },
			{ role: "user", content: "Latest request" },
		]
		const result = recoverBoundedContext(messages, { contextWindow: 8_000 })
		expect(result.messages.some((message) => message.role === "tool")).toBe(false)
		expect(result.messages.some((message) => message.role === "assistant" && message.tool_calls?.length)).toBe(
			false,
		)
	})

	it("preserves an active request and its steer while reducing older tool rounds", () => {
		const request: Message = { role: "user", content: "Perform the task" }
		const steer: Message = { role: "user", content: "Use this correction" }
		const messages: Message[] = [request, { role: "assistant", content: "x".repeat(20_000) }, steer]
		const result = recoverBoundedContext(messages, { contextWindow: 8_000, protectedMessages: [request, steer] })
		expect(result.messages).toContainEqual(request)
		expect(result.messages).toContainEqual(steer)
		expect(result.safetyTokens).toBeLessThan(6_000)
	})

	it("continues after a single oversized completed tool round without replaying the action", () => {
		const request: Message = { role: "user", content: "Finish the task" }
		const messages: Message[] = [
			request,
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "done",
						type: "function",
						function: { name: "run_shell", arguments: JSON.stringify({ command: "x".repeat(20_000) }) },
					},
				],
			},
			{ role: "tool", tool_call_id: "done", content: "Completed successfully. " + "x".repeat(20_000) },
		]
		const result = recoverBoundedContext(messages, {
			contextWindow: 8_000,
			historyReference: "read_chat_messages(message_ids=[42])",
		})
		expect(result.messages).toContainEqual(request)
		expect(JSON.stringify(result.messages)).toContain("Completed successfully.")
		expect(JSON.stringify(result.messages)).toContain("Do not repeat")
		expect(JSON.stringify(result.messages)).toContain("read_chat_messages(message_ids=[42])")
		expect(result.safetyTokens).toBeLessThan(6_000)
	})

	it("accounts for tool definitions and native image inputs in the fallback budget", () => {
		const tools: OpenAI.Chat.ChatCompletionTool[] = [
			{ type: "function", function: { name: "lookup", parameters: { type: "object" } } },
		]
		const request: Message = { role: "user", content: "Latest request" }
		const messages: Message[] = [
			{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,x" } }] },
			{ role: "assistant", content: "Earlier image discussion" },
			request,
		]
		const result = recoverBoundedContext(messages, { contextWindow: 8_000, tools })
		expect(result.messages).toContainEqual(request)
		expect(estimateRequestSafetyTokens(result.messages, tools)).toBe(result.safetyTokens)
		expect(result.safetyTokens).toBeLessThan(6_000)
	})

	it("does not discard system instructions or an oversized latest user request", () => {
		const messages: Message[] = [{ role: "user", content: "x".repeat(20_000) }]
		expect(() => recoverBoundedContext(messages, { contextWindow: 8_000 })).toThrow("latest request")
	})

	it("does not accumulate system notices when recovery is needed again in the same run", () => {
		const system: Message = { role: "system", content: "Original instructions" }
		const first = recoverBoundedContext(
			[
				system,
				{ role: "user", content: "Old request" },
				{ role: "assistant", content: "x".repeat(20_000) },
				{ role: "user", content: "Latest request" },
			],
			{ contextWindow: 8_000 },
		)
		const second = recoverBoundedContext([...first.messages, { role: "assistant", content: "x".repeat(20_000) }], {
			contextWindow: 8_000,
		})
		expect(second.messages.filter((message) => message.role === "system")).toHaveLength(1)
		expect(second.messages[0].role).toBe("system")
		expect(second.messages[0].content).toContain("Original instructions")
		expect(JSON.stringify(second.messages).match(/\[Clara context recovery\]/g)).toHaveLength(1)
		expect(second.safetyTokens).toBeLessThan(6_000)
	})

	it("preserves structured system instructions and replaces recovery guidance on another fallback", () => {
		const instruction = { type: "text" as const, text: "Keep the original system instructions" }
		const first = recoverBoundedContext(
			[
				{ role: "system", content: [instruction] },
				{ role: "user", content: "Latest request" },
				{ role: "assistant", content: "x".repeat(20_000) },
			],
			{ contextWindow: 8_000 },
		)
		const second = recoverBoundedContext([...first.messages, { role: "assistant", content: "x".repeat(20_000) }], {
			contextWindow: 8_000,
		})
		expect(second.messages[0]).toMatchObject({ role: "system", content: [instruction, expect.any(Object)] })
		expect(second.messages.filter((message) => message.role === "system")).toHaveLength(1)
		expect(JSON.stringify(second.messages).match(/\[Clara context recovery\]/g)).toHaveLength(1)
	})
})

it("evicts image observations together with their completed native tool exchange", () => {
	const request: Message = { role: "user", content: "Continue the task" }
	const call = (id: string): Message => ({
		role: "assistant",
		content: null,
		tool_calls: [{ id, type: "function", function: { name: "view_image", arguments: "{}" } }],
	})
	const result = (id: string): Message => ({ role: "tool", tool_call_id: id, content: "Image loaded" })
	const image = (id: string): Message => ({
		role: "user",
		content: [
			{ type: "text", text: `Tool image observation (not a new user instruction): ${id}; asset_id: ${id}.` },
			{ type: "image_url", image_url: { url: `data:image/png;base64,${id}` } },
		],
	})
	const recovered = recoverBoundedContext(
		[
			request,
			{ role: "assistant", content: "x".repeat(60000) },
			call("old"),
			result("old"),
			image("old"),
			call("new"),
			result("new"),
			image("new"),
		],
		{ contextWindow: 120000, tokenLimit: 60000, protectedMessages: [request] },
	)
	expect(recovered.messages).toContainEqual(call("new"))
	expect(recovered.messages).toContainEqual(result("new"))
	expect(recovered.messages).toContainEqual(image("new"))
	expect(recovered.messages).not.toContainEqual(call("old"))
	expect(recovered.messages).not.toContainEqual(image("old"))
})
it("keeps recent factual observations intact during emergency trimming", () => {
	const recent: Message = { role: "assistant", content: "<think>Observed amber eyes; item five is next.</think>" }
	const recovered = recoverBoundedContext(
		[{ role: "user", content: "Task" }, { role: "assistant", content: "x".repeat(20000) }, recent],
		{ contextWindow: 8000 },
	)
	expect(recovered.messages).toContainEqual(recent)
})

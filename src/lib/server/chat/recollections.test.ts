import { describe, expect, it } from "vitest"
import type OpenAI from "openai"
import { withMessageReference } from "./message-projection"
import { rollingContext } from "./rolling-context"
import { isRecollection, recollectionReference, type Recollection } from "./related-memories"
import { estimateRequestSafetyTokens } from "./context-budget"
import { normalizeChatRequest } from "../llm/loop-protected-chat"
import { boundModelToolMessages } from "./request-budget"

type Message = OpenAI.Chat.ChatCompletionMessageParam
const source = (id: number, role: "user" | "assistant", content: string) =>
	withMessageReference({ role, content }, { sessionId: "chat", messageId: id })!
const memory = (id: string, content = `${id} memory`): Recollection => ({ id, content, score: 0.9 })
const memories = (messages: Message[]) =>
	messages.filter(isRecollection).map(
		(m) =>
			JSON.parse((typeof m.content === "string" ? m.content : "").split("\n").slice(1, -1).join("\n")) as {
				id: string
				text: string
			},
	)

describe("recollections in the model context", () => {
	it("keeps user and Clara associations beside their triggers through real request normalization", () => {
		const pasta = source(1, "user", "pasta"),
			reply = source(2, "assistant", "I remember that"),
			garlic = source(3, "user", "garlic")
		const recollections = new Map([
			[1, [memory("pasta")]],
			[2, [memory("Clara")]],
			[3, [memory("garlic")]],
		])
		const input: Message[] = [{ role: "system", content: "SOUL" }, pasta, reply, garlic]
		const result = rollingContext(input, { tokenLimit: 10000, recollections })
		const request = normalizeChatRequest({ model: "test", stream: true, messages: result.messages })
		expect(request.messages.map((m) => m.role)).toEqual([
			"system",
			"user",
			"system",
			"assistant",
			"system",
			"user",
			"system",
		])
		for (const [index, id] of [
			[2, "pasta"],
			[4, "Clara"],
			[6, "garlic"],
		] as const) {
			expect(request.messages[index].content).toContain("<clara_recollection>")
			expect(request.messages[index].content).toContain(`"id":"${id}"`)
		}
		expect(memories(result.messages)).toHaveLength(3)
		expect(estimateRequestSafetyTokens(request.messages)).toBeLessThanOrEqual(result.safetyTokens)
		expect(request.messages[0].content).toBe("SOUL")
		expect(input).toHaveLength(4)
		expect(result.sourceMessages).toEqual(input)
		expect(result.safetyTokens).toBe(estimateRequestSafetyTokens(result.messages))
	})
	it("deduplicates only materialized memories and allows their later association after an earlier trigger leaves", () => {
		const old = source(1, "user", "Old context " + "word ".repeat(400)),
			newer = source(2, "user", "New context")
		const recollections = new Map([
			[1, [memory("shared"), memory("old-only")]],
			[2, [memory("shared"), memory("new-only")]],
		])
		const full = rollingContext([old, newer], { tokenLimit: 10000, recollections })
		expect(memories(full.messages).map((m) => m.id)).toEqual(["shared", "old-only", "new-only"])
		const narrow = rollingContext([old, newer], { tokenLimit: 500, recollections })
		expect(narrow.sourceMessages).toEqual([newer])
		expect(memories(narrow.messages).map((m) => m.id)).toEqual(["shared", "new-only"])
		expect(recollectionReference(narrow.messages[1])).toEqual({ messageId: 2, memoryId: "shared" })
		expect(narrow.messages[1].content).not.toContain('"after_message"')
		// Reprojecting an existing request must not carry obsolete or duplicate blocks forward.
		expect(memories(rollingContext(full.messages, { tokenLimit: 500, recollections }).messages)).toEqual(
			memories(narrow.messages),
		)
	})
	it("evicts messages and recollections together while retaining compacted wording", () => {
		const old = source(1, "assistant", "[COMPACTED]\nPasta discussion."),
			latest = source(2, "user", "garlic")
		const recollections = new Map([
			[1, [memory("pasta", "word ".repeat(100))]],
			[2, [memory("garlic")]],
		])
		const full = rollingContext([old, latest], { tokenLimit: 10000, recollections })
		expect(full.messages[0].content).toContain("[COMPACTED]")
		const narrow = rollingContext([old, latest], { tokenLimit: full.safetyTokens - 1, recollections })
		expect(narrow.sourceMessages).toEqual([latest])
		expect(memories(narrow.messages).map((m) => m.id)).toEqual(["garlic"])
	})
	it("omits an impossible memory whole, reports its identity, and still injects other candidates", () => {
		const latest = source(1, "user", "a")
		const recollections = new Map([[1, [memory("huge", "word ".repeat(20000)), memory("small")]]])
		const result = rollingContext([{ role: "system", content: "Instructions" }, latest], {
			tokenLimit: 500,
			recollections,
		})
		expect(result.sourceMessages).toContain(latest)
		expect(memories(result.messages).map((m) => m.id)).toEqual(["small"])
		expect(result.memoryOmissions).toEqual([{ messageId: 1, memoryId: "huge", reason: "context_window" }])
		expect(result.safetyTokens).toBeLessThan(500)
	})
	it("does not impose a character budget or truncate a long memory that fits", () => {
		const content = "Complete memory text. ".repeat(600)
		const result = rollingContext([source(1, "user", "a")], {
			tokenLimit: 15000,
			recollections: new Map([[1, [memory("long", content)]]]),
		})
		expect(memories(result.messages)[0].text).toBe(content)
	})
	it("keeps native tool calls, responses, and recollections in protocol order through source-preserving bounding", () => {
		const call = withMessageReference(
			{
				role: "assistant",
				content: "Checking",
				tool_calls: [{ id: "call", type: "function", function: { name: "inspect", arguments: "{}" } }],
			},
			{ sessionId: "chat", messageId: 1 },
		)!
		const result = rollingContext(
			boundModelToolMessages(
				[call, { role: "tool", tool_call_id: "call", content: "Result" }, source(2, "user", "next")],
				undefined,
				"chat",
			),
			{ tokenLimit: 2000, recollections: new Map([[1, [memory("tool-adjacent")]]]) },
		)
		const normalized = normalizeChatRequest({ model: "test", stream: true, messages: result.messages })
		expect(normalized.messages.map((m) => m.role)).toEqual(["assistant", "tool", "system", "user"])
		expect(normalized.messages[1]).toMatchObject({ tool_call_id: "call" })
		expect(normalized.messages[2].content).toContain('"id":"tool-adjacent"')
		expect(result.messages[1].content).toBe("Result")
	})
	it("deduplicates separately for each chat/request", () => {
		for (const session of ["a", "b"]) {
			const trigger = withMessageReference(
				{ role: "user", content: "pasta" },
				{ sessionId: session, messageId: 1 },
			)!
			expect(
				memories(
					rollingContext([trigger], { tokenLimit: 2000, recollections: new Map([[1, [memory("shared")]]]) })
						.messages,
				),
			).toHaveLength(1)
		}
	})
})

import { describe, it, expect } from "vitest"
import { decodeStream, type DecodeEvent, type NormalizedTurn, type StreamChunk } from "./decode"

async function* stream(chunks: StreamChunk[]): AsyncGenerator<StreamChunk> {
	for (const chunk of chunks) {
		await Promise.resolve()
		yield chunk
	}
}

async function drain(chunks: StreamChunk[]): Promise<{ events: DecodeEvent[]; turn: NormalizedTurn }> {
	const gen = decodeStream(stream(chunks))
	const events: DecodeEvent[] = []
	let next = await gen.next()
	while (!next.done) {
		events.push(next.value)
		next = await gen.next()
	}
	return { events, turn: next.value }
}

const text = (content: string): StreamChunk => ({ choices: [{ delta: { content } }] })

describe("decodeStream", () => {
	it("streams content tokens and returns them as the turn content", async () => {
		const { events, turn } = await drain([text("Hel"), text("lo")])
		expect(events).toEqual([
			{ kind: "content", text: "Hel" },
			{ kind: "content", text: "lo" },
		])
		expect(turn.content).toBe("Hello")
		expect(turn.toolCalls).toEqual([])
	})

	it("separates reasoning from content and emits both channels", async () => {
		const { events, turn } = await drain([
			{ choices: [{ delta: { reasoning_content: "let me think" } }] },
			text("answer"),
		])
		expect(events).toEqual([
			{ kind: "reasoning", text: "let me think" },
			{ kind: "content", text: "answer" },
		])
		expect(turn.reasoning).toBe("let me think")
		expect(turn.content).toBe("answer")
	})

	it("accumulates tool-call deltas into the turn", async () => {
		const { turn } = await drain([
			{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "get_weather" } }] } }] },
			{ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":"Corinth"}' } }] } }] },
			{ choices: [{ delta: {}, finish_reason: "tool_calls" }] },
		])
		expect(turn.toolCalls).toHaveLength(1)
		expect(turn.toolCalls[0].name).toBe("get_weather")
		expect(JSON.parse(turn.toolCalls[0].arguments)).toEqual({ city: "Corinth" })
		expect(turn.finishReason).toBe("tool_calls")
	})

	it("captures the last non-null finish_reason", async () => {
		const { turn } = await drain([text("hi"), { choices: [{ delta: {}, finish_reason: "stop" }] }])
		expect(turn.finishReason).toBe("stop")
	})
})

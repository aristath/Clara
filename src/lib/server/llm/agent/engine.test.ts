import { describe, it, expect, vi } from "vitest"
import { runAgent, type AgentStream } from "./engine"
import type { StreamChunk } from "./decode"

async function* emit(chunks: StreamChunk[]): AsyncGenerator<StreamChunk> {
	for (const chunk of chunks) {
		await Promise.resolve()
		yield chunk
	}
}

const say = (content: string): StreamChunk => ({ choices: [{ delta: { content }, finish_reason: "stop" }] })
const callTool = (name: string, args: string): StreamChunk => ({
	choices: [
		{
			delta: { tool_calls: [{ index: 0, id: "t1", function: { name, arguments: args } }] },
			finish_reason: "tool_calls",
		},
	],
})

/** A scripted transport: round N returns scripted[N]. */
function scripted(rounds: StreamChunk[][]): AgentStream {
	let i = 0
	return () => emit(rounds[i++] ?? [])
}

describe("runAgent", () => {
	it("returns the answer and stops when a turn has no tool calls", async () => {
		const stream = vi.fn(scripted([[say("Hello there")]]))
		const result = await runAgent({ messages: [], maxRounds: 5, stream, run: () => Promise.resolve("") })
		expect(result.content).toBe("Hello there")
		expect(result.stoppedReason).toBe("done")
		expect(result.rounds).toBe(1)
		expect(stream).toHaveBeenCalledTimes(1)
	})

	it("executes a tool round, threads the result, then returns the final answer", async () => {
		const run = vi.fn(() => Promise.resolve("18°C"))
		const result = await runAgent({
			messages: [],
			maxRounds: 5,
			stream: scripted([[callTool("get_weather", '{"city":"Corinth"}')], [say("It is 18°C")]]),
			run,
		})
		expect(run).toHaveBeenCalledWith("get_weather", { city: "Corinth" })
		expect(result.content).toBe("It is 18°C")
		expect(result.rounds).toBe(2)
		const roles = result.messages.map((m) => m.role)
		expect(roles).toEqual(["assistant", "tool", "assistant"])
	})

	it("forwards streamed content to the onContent hook", async () => {
		const onContent = vi.fn()
		await runAgent({
			messages: [],
			maxRounds: 5,
			stream: scripted([[say("hi")]]),
			run: () => Promise.resolve(""),
			hooks: { onContent },
		})
		expect(onContent).toHaveBeenCalledWith("hi")
	})

	it("stops at maxRounds when the model keeps calling tools", async () => {
		const result = await runAgent({
			messages: [],
			maxRounds: 2,
			stream: scripted([[callTool("a", "{}")], [callTool("a", "{}")], [callTool("a", "{}")]]),
			run: () => Promise.resolve("ok"),
		})
		expect(result.stoppedReason).toBe("max_rounds")
		expect(result.rounds).toBe(2)
	})

	it("returns immediately when the signal is already aborted", async () => {
		const stream = vi.fn(scripted([[say("hi")]]))
		const result = await runAgent({
			messages: [],
			maxRounds: 5,
			stream,
			run: () => Promise.resolve(""),
			signal: AbortSignal.abort(),
		})
		expect(result.stoppedReason).toBe("aborted")
		expect(stream).not.toHaveBeenCalled()
	})
})

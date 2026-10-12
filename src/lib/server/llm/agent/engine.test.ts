import type OpenAI from "openai"
import { describe, it, expect, vi } from "vitest"
import { runAgent, type AgentConfig, type AgentEvent, type AgentResult, type AgentStream } from "./engine"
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

const callTwoTools = (): StreamChunk => ({
	choices: [
		{
			delta: {
				tool_calls: [
					{ index: 0, id: "t1", function: { name: "first", arguments: "{}" } },
					{ index: 1, id: "t2", function: { name: "second", arguments: "{}" } },
				],
			},
			finish_reason: "tool_calls",
		},
	],
})

/** A scripted transport: round N returns scripted[N]. */
function scripted(rounds: StreamChunk[][]): AgentStream {
	let i = 0
	return () => emit(rounds[i++] ?? [])
}

async function drive(config: AgentConfig): Promise<{ events: AgentEvent[]; result: AgentResult }> {
	const gen = runAgent(config)
	const events: AgentEvent[] = []
	let next = await gen.next()
	while (!next.done) {
		events.push(next.value)
		next = await gen.next()
	}
	return { events, result: next.value }
}

it("feeds image observations to the next agent turn after the paired tool result", async () => {
	const observation: OpenAI.Chat.ChatCompletionUserMessageParam = {
		role: "user",
		content: [{ type: "image_url", image_url: { url: "data:image/png;base64,pixels" } }],
	}
	const { result } = await drive({
		messages: [{ role: "user", content: "Inspect the picture" }],
		maxRounds: 2,
		stream: scripted([[callTool("view_image", "{}")], [say("A red square")]]),
		run: () => Promise.resolve({ text: "Loaded", observations: [observation] }),
	})
	expect(result.messages.map((message) => message.role)).toEqual(["user", "assistant", "tool", "user", "assistant"])
	expect(result.messages[3]).toEqual(observation)
	expect(result.messages[2]).not.toHaveProperty("observations")
})

describe("runAgent", () => {
	it("allows an async acknowledgement to end a completed reply without another model request", async () => {
		const stream = vi.fn(
			scripted([
				[say("Your image is being generated."), callTool("generate_image", "{}")],
				[say("unwanted extra turn")],
			]),
		)
		const { result } = await drive({
			messages: [],
			maxRounds: 5,
			stream,
			run: () => Promise.resolve("accepted"),
			continueAfterTools: (content) => !content.trim(),
		})
		expect(result.content).toBe("Your image is being generated.")
		expect(stream).toHaveBeenCalledOnce()
		expect(result.messages.at(-1)).toMatchObject({ role: "tool", content: "accepted" })
	})
	it("continues unfinished work after an async acknowledgement", async () => {
		const stream = vi.fn(scripted([[callTool("generate_image", "{}")], [say("Your image is being generated.")]]))
		const { result } = await drive({
			messages: [],
			maxRounds: 5,
			stream,
			run: () => Promise.resolve("accepted"),
			continueAfterTools: (content) => !content.trim(),
		})
		expect(result.content).toBe("Your image is being generated.")
		expect(stream).toHaveBeenCalledTimes(2)
	})
	it("returns the answer and stops when a turn has no tool calls", async () => {
		const stream = vi.fn(scripted([[say("Hello there")]]))
		const { events, result } = await drive({ messages: [], maxRounds: 5, stream, run: () => Promise.resolve("") })
		expect(result.content).toBe("Hello there")
		expect(result.stoppedReason).toBe("done")
		expect(result.rounds).toBe(0)
		expect(stream).toHaveBeenCalledTimes(1)
		expect(events).toContainEqual({ kind: "content", text: "Hello there" })
	})

	it("executes a tool round, threads the result, then returns the final answer", async () => {
		const run = vi.fn(() => Promise.resolve("18°C"))
		const { events, result } = await drive({
			messages: [],
			maxRounds: 5,
			stream: scripted([[callTool("get_weather", '{"city":"Corinth"}')], [say("It is 18°C")]]),
			run,
		})
		expect(run).toHaveBeenCalledWith("get_weather", { city: "Corinth" }, "t1")
		expect(result.content).toBe("It is 18°C")
		expect(result.rounds).toBe(1)
		expect(result.messages.map((m) => m.role)).toEqual(["assistant", "tool", "assistant"])
		expect(events.map((e) => e.kind)).toEqual(["tool-start", "tool-result", "content"])
	})

	it("reads the visible tool definitions again after each tool round", async () => {
		const initial: OpenAI.Chat.ChatCompletionTool[] = [
			{ type: "function", function: { name: "capability_tool_reveal" } },
		]
		const revealed: OpenAI.Chat.ChatCompletionTool[] = [
			...initial,
			{ type: "function", function: { name: "get_weather" } },
		]
		const tools = vi.fn().mockReturnValueOnce(initial).mockReturnValue(revealed)
		const stream = vi.fn(scripted([[callTool("capability_tool_reveal", "{}")], [say("done")]]))

		await drive({ messages: [], tools, maxRounds: 5, stream, run: () => Promise.resolve("revealed") })

		expect(stream.mock.calls[0][1]).toEqual(initial)
		expect(stream.mock.calls[1][1]).toEqual(revealed)
	})

	it("completes each decoded model step before executing calls, including final answers", async () => {
		const completed: string[][] = []
		await drive({
			messages: [],
			maxRounds: 2,
			stream: scripted([[callTool("lookup", "{}")], [say("done")]]),
			onTurnComplete: (calls) => completed.push(calls.map((call) => call.name)),
			run: () => {
				expect(completed).toEqual([["lookup"]])
				return Promise.resolve("found")
			},
		})
		expect(completed).toEqual([["lookup"], []])
	})

	it("does not consume a step when its provider stream fails", async () => {
		const onTurnComplete = vi.fn()
		await expect(
			drive({
				messages: [],
				maxRounds: 2,
				stream: () => ({
					[Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error("provider unavailable")) }),
				}),
				onTurnComplete,
				run: () => Promise.resolve(""),
			}),
		).rejects.toThrow("provider unavailable")
		expect(onTurnComplete).not.toHaveBeenCalled()
	})

	it("enforces one tool per round when the transport returns a batch", async () => {
		const run = vi.fn(() => Promise.resolve("ok"))
		await drive({ messages: [], maxRounds: 2, stream: scripted([[callTwoTools()], [say("done")]]), run })

		expect(run).toHaveBeenCalledTimes(1)
		expect(run).toHaveBeenCalledWith("first", {}, "t1")
	})

	it("stops at maxRounds when the model keeps calling tools", async () => {
		const { result } = await drive({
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
		const { result } = await drive({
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

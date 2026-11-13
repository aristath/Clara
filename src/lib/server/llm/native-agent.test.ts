import type OpenAI from "openai"
import { describe, it, expect, vi } from "vitest"
import { nativeAgent, type AgentEvent, type AgentResult } from "./native-request"
import { toolCallIds, type ToolCall } from "./tool-calls"
import { modelTestClient } from "./http-test-support"
import { llmString } from "./strings"
import { errorMessage } from "../../../../apps/clara-ui/src/browser/index.js"
type AgentStream = (
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
	tools: OpenAI.Chat.ChatCompletionTool[] | undefined,
) => AsyncIterable<StreamChunk>
interface AgentConfig {
	messages: OpenAI.Chat.ChatCompletionMessageParam[]
	tools?: OpenAI.Chat.ChatCompletionTool[] | (() => OpenAI.Chat.ChatCompletionTool[] | undefined)
	stream: AgentStream
	maxRounds: number
	run: (
		name: string,
		args: Record<string, unknown>,
		callId?: string,
	) => Promise<string | { text: string; observations?: OpenAI.Chat.ChatCompletionMessageParam[] }>
	signal?: AbortSignal
	onTurnComplete?: (calls: ToolCall[]) => void
}
interface StreamChunk {
	choices?: {
		delta?: {
			content?: string
			reasoning_content?: string
			tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[]
		}
		finish_reason?: string
	}[]
}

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
	const client = await modelTestClient((request) => config.stream(request.messages, request.tools))
	const gen = nativeAgent(
		client,
		{
			messages: config.messages,
			maxRounds: config.maxRounds,
			request: { model: "selected", contextWindow: 64000 },
			resultLimitTemplate: llmString("tool_results.omitted_too_large", { size: "{{size}}", limit: "{{limit}}" }),
		},
		{ signal: config.signal },
		async (event) => {
			if (event.type === "prepare")
				return {
					request: {
						messages: event.messages,
						tools: typeof config.tools === "function" ? config.tools() : config.tools,
					},
				}
			if (event.type === "call-ids") return { calls: toolCallIds(event.calls) }
			if (event.type === "turn") {
				config.onTurnComplete?.(event.calls)
				return {}
			}
			if (event.type !== "tool") throw new Error("Unexpected native callback")
			try {
				return { result: await config.run(event.call.name, event.args, event.call.id) }
			} catch (error) {
				return { error: errorMessage(error) }
			}
		},
	)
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

describe("native agent", () => {
	it("continues unfinished work after an async acknowledgement", async () => {
		const stream = vi.fn(scripted([[callTool("generate_image", "{}")], [say("Your image is being generated.")]]))
		const { result } = await drive({
			messages: [],
			maxRounds: 5,
			stream,
			run: () => Promise.resolve("accepted"),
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
		const initial: OpenAI.Chat.ChatCompletionTool[] = [{ type: "function", function: { name: "tools_list" } }]
		const revealed: OpenAI.Chat.ChatCompletionTool[] = [
			...initial,
			{ type: "function", function: { name: "get_weather" } },
		]
		const tools = vi.fn().mockReturnValueOnce(initial).mockReturnValue(revealed)
		const stream = vi.fn(scripted([[callTool("tools_list", "{}")], [say("done")]]))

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

it.each(["", '{"count":"3"}', "null", "[1,2]", "{broken"])(
	"pairs results and handles provider arguments %s without losing the call",
	async (argumentsText) => {
		const run = vi.fn(() => Promise.resolve("Accepted"))
		const { result } = await drive({
			messages: [],
			maxRounds: 2,
			stream: scripted([[callTool("fixture", argumentsText)], [say("Done")]]),
			run,
		})
		const toolMessage = result.messages.find((message) => message.role === "tool")!
		expect(toolMessage).toMatchObject({ role: "tool", tool_call_id: "t1" })
		if (argumentsText === "{broken") {
			expect(run).not.toHaveBeenCalled()
			expect(toolMessage.content).toBe("Error: malformed arguments: {broken")
		} else {
			expect(run).toHaveBeenCalledWith("fixture", JSON.parse(argumentsText || "{}") as unknown, "t1")
			expect(toolMessage.content).toBe("Accepted")
		}
	},
)
it("returns runner errors and projects oversized output using the configured text", async () => {
	const stream = () => scripted([[callTool("fixture", "{}")], [say("Done")]])
	const failed = await drive({
		messages: [],
		maxRounds: 2,
		stream: stream(),
		run: () => Promise.reject(new Error("backend exploded")),
	})
	expect(failed.result.messages.find((message) => message.role === "tool")).toMatchObject({
		tool_call_id: "t1",
		content: "Error: backend exploded",
	})
	const oversized = await drive({
		messages: [],
		maxRounds: 2,
		stream: stream(),
		run: () => Promise.resolve("🧀".repeat(32769)),
	})
	expect(oversized.result.messages.find((message) => message.role === "tool")?.content).toBe(
		llmString("tool_results.omitted_too_large", { size: 65538, limit: 65536 }),
	)
})
it("preserves an accepted job across actual invocation death and reuses its receipt", async () => {
	const { execFileSync } = await import("node:child_process")
	const { resolve } = await import("node:path")
	const { getToolJobStore } = await import("../tools/jobs/runtime-store")
	const { reuseAcceptedToolJob } = await import("../chat/tool-checkpoints")
	const { chatStore } = await import("../chat/file-store")
	const { fixtureSession } = await import("../chat/file-test-support")
	fixtureSession(chatStore(), "native-accepted")
	const store = getToolJobStore()
	const ids: string[] = []
	let effects = 0
	const provider = () => scripted([[callTool("fixture", '{"count":"3"}')], [say("Done")]])
	const run = async (name: string, args: Record<string, unknown>) => {
		await Promise.resolve()
		const existing = reuseAcceptedToolJob(store, ids, "native-accepted", "user-1", name, args)
		if (existing) return existing.text
		effects++
		const job = store.create({
			name,
			args,
			callId: "t1",
			owner: {
				userId: "user-1",
				sessionId: "native-accepted",
				runId: "native-accepted-run",
				profile: "chat",
				workspace: "/tmp",
			},
			resources: [],
			dependencies: [],
		})
		store.finish(job.id, "succeeded", { ok: true, text: "Accepted receipt" })
		ids.push(job.id)
		const children = execFileSync(
			"pgrep",
			["-P", String(process.pid), "-f", resolve(".bin/llm-response") + " --request"],
			{ encoding: "utf8" },
		)
			.trim()
			.split("\n")
		expect(children).toHaveLength(1)
		process.kill(Number(children[0]), "SIGKILL")
		return "Accepted receipt"
	}
	await expect(drive({ messages: [], maxRounds: 2, stream: provider(), run })).rejects.toThrow("disconnected")
	expect(store.getResult(ids[0])).toMatchObject({ ok: true, text: "Accepted receipt" })
	const recovered = await drive({ messages: [], maxRounds: 2, stream: provider(), run })
	expect(recovered.result.content).toBe("Done")
	expect(effects).toBe(1)
	expect(recovered.result.messages.find((message) => message.role === "tool")?.content).toBe("Accepted receipt")
})

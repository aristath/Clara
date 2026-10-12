import type OpenAI from "openai"
import { decodeStream, type DecodeEvent, type StreamChunk } from "./decode"
import { buildAssistantMessage } from "./history"
import { executeToolCall, type ToolRunner } from "./execute"
import type { ToolCall } from "./tool-call-accumulator"

/**
 * The one agent loop. Chat and autonomy both drive this generator; what differs
 * between them — transport and which tools run — is injected, and what happens
 * on each event is decided by the caller consuming the yielded events. Each
 * round: stream a turn (yielding its content/reasoning), and if it asked for
 * tools, run them (yielding start/result) and loop. Stops when a turn has no
 * tool calls, the round budget is spent, or the signal aborts.
 */
type Message = OpenAI.Chat.Completions.ChatCompletionMessageParam
type ToolDef = OpenAI.Chat.Completions.ChatCompletionTool
type ToolMessage = OpenAI.Chat.Completions.ChatCompletionToolMessageParam

export type AgentStream = (messages: Message[], tools: ToolDef[] | undefined) => AsyncIterable<StreamChunk>

export type AgentEvent =
	| DecodeEvent
	| { kind: "tool-start"; call: ToolCall }
	| { kind: "tool-result"; call: ToolCall; message: ToolMessage }

export interface AgentConfig {
	messages: Message[]
	tools?: ToolDef[] | (() => ToolDef[] | undefined)
	maxRounds: number
	stream: AgentStream
	run: ToolRunner
	signal?: AbortSignal
	/** Runtime continuation decision after tool acknowledgements/results. */
	continueAfterTools?: (content: string) => boolean
	onTurnComplete?: (calls: readonly ToolCall[]) => void
}

export interface AgentResult {
	content: string
	messages: Message[]
	rounds: number
	stoppedReason: "done" | "max_rounds" | "aborted"
}

export async function* runAgent(config: AgentConfig): AsyncGenerator<AgentEvent, AgentResult> {
	const messages: Message[] = [...config.messages]
	let content = ""
	let rounds = 0

	while (true) {
		if (config.signal?.aborted) return { content, messages, rounds, stoppedReason: "aborted" }

		const tools = typeof config.tools === "function" ? config.tools() : config.tools
		const decoded = decodeStream(config.stream(messages, tools))
		let next = await decoded.next()
		while (!next.done) {
			yield next.value
			next = await decoded.next()
		}
		const turn = next.value
		const toolCalls = turn.toolCalls.slice(0, 1)
		config.onTurnComplete?.(toolCalls)
		content = turn.content
		messages.push(buildAssistantMessage(turn.content, toolCalls))

		// No tools: the turn is the final answer. Otherwise spend a tool round —
		// but only after letting the model produce this turn, so once the budget
		// is exhausted it still gets a chance to finalize before we stop.
		if (toolCalls.length === 0) return { content, messages, rounds, stoppedReason: "done" }
		if (rounds >= config.maxRounds) return { content, messages, rounds, stoppedReason: "max_rounds" }
		rounds++

		for (const call of toolCalls) {
			yield { kind: "tool-start", call }
			const message = await executeToolCall(call, config.run)
			yield { kind: "tool-result", call, message }
			const { observations, ...toolMessage } = message
			messages.push(toolMessage)
			if (observations) messages.push(...observations)
		}
		if (config.continueAfterTools?.(content) === false) return { content, messages, rounds, stoppedReason: "done" }
	}
}

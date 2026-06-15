import type OpenAI from "openai"
import { decodeStream, type StreamChunk } from "./decode"
import { buildAssistantMessage } from "./history"
import { executeToolCall, type ToolRunner } from "./execute"
import type { ToolCall } from "./tool-call-accumulator"

/**
 * The one agent loop. Chat and autonomy both call this; what differs between
 * them — transport, which tools run, and what happens on each event — is
 * injected, not forked. Each round: stream a turn, forward its content/reasoning
 * to the hooks, and if it asked for tools, run them and loop. Stops when a turn
 * has no tool calls, the round budget is spent, or the signal aborts.
 */
type Message = OpenAI.Chat.Completions.ChatCompletionMessageParam
type ToolDef = OpenAI.Chat.Completions.ChatCompletionTool

export type AgentStream = (messages: Message[], tools: ToolDef[] | undefined) => AsyncIterable<StreamChunk>

export interface AgentHooks {
	onContent?: (text: string) => void
	onReasoning?: (text: string) => void
	onToolStart?: (call: ToolCall) => void
	onToolResult?: (call: ToolCall, message: OpenAI.Chat.Completions.ChatCompletionToolMessageParam) => void
}

export interface AgentConfig {
	messages: Message[]
	tools?: ToolDef[]
	maxRounds: number
	stream: AgentStream
	run: ToolRunner
	hooks?: AgentHooks
	signal?: AbortSignal
}

export interface AgentResult {
	content: string
	messages: Message[]
	rounds: number
	stoppedReason: "done" | "max_rounds" | "aborted"
}

export async function runAgent(config: AgentConfig): Promise<AgentResult> {
	const messages: Message[] = [...config.messages]
	let content = ""
	let rounds = 0

	while (true) {
		if (config.signal?.aborted) return { content, messages, rounds, stoppedReason: "aborted" }
		if (rounds >= config.maxRounds) return { content, messages, rounds, stoppedReason: "max_rounds" }
		rounds++

		const turn = await drive(config.stream(messages, config.tools), config.hooks)
		content = turn.content
		messages.push(buildAssistantMessage(turn.content, turn.toolCalls))

		if (turn.toolCalls.length === 0) return { content, messages, rounds, stoppedReason: "done" }

		for (const call of turn.toolCalls) {
			config.hooks?.onToolStart?.(call)
			const message = await executeToolCall(call, config.run)
			config.hooks?.onToolResult?.(call, message)
			messages.push(message)
		}
	}
}

async function drive(chunks: AsyncIterable<StreamChunk>, hooks: AgentHooks | undefined) {
	const decoded = decodeStream(chunks)
	let next = await decoded.next()
	while (!next.done) {
		const event = next.value
		if (event.kind === "content") hooks?.onContent?.(event.text)
		else hooks?.onReasoning?.(event.text)
		next = await decoded.next()
	}
	return next.value
}

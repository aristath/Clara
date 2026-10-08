import type OpenAI from "openai"
import { errorMessage } from "@clara/shared"
import { limitToolResultText } from "../../tools/output-limit"
import { buildToolMessage } from "./history"
import type { ToolCall } from "./tool-call-accumulator"

/**
 * Resolves a tool call to its textual result. The runner is injected — it is the
 * one place that knows about builtin vs MCP tools, permissions, and path
 * expansion — so this orchestration stays pure and identical for chat and
 * autonomy. Failures (bad arguments, a throwing tool) become an `Error:` result
 * fed back to the model; nothing is silently dropped and nothing escapes.
 */
export type ToolRunner = (name: string, args: Record<string, unknown>, callId?: string) => Promise<string>

export async function executeToolCall(
	call: ToolCall,
	run: ToolRunner,
): Promise<OpenAI.Chat.Completions.ChatCompletionToolMessageParam> {
	let args: Record<string, unknown>
	try {
		args = JSON.parse(call.arguments || "{}") as Record<string, unknown>
	} catch {
		return buildToolMessage(call, `Error: malformed arguments: ${call.arguments}`)
	}
	try {
		return buildToolMessage(call, limitToolResultText(await run(call.name, args, call.id)))
	} catch (err) {
		return buildToolMessage(call, `Error: ${errorMessage(err)}`)
	}
}

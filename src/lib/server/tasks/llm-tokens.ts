import type OpenAI from "openai"
import type { RunMode } from "$lib/run-mode"
import type { MCPClientHandle } from "../integrations/mcp"
import type { ToolContext } from "../tools/registry"
import type { StepLogFn } from "../observability/run-logs"
import { streamWithTools } from "../llm/tool-loop"
import type { LoopProtectedChatOptions } from "../llm/loop-protected-chat"
import { HR } from "./execution-format"
import type { ExecutionEvent } from "./execution-types"

export interface YieldTokensOptions {
	systemPrompt?: string
	temperature?: number
	signal?: AbortSignal
	toolCtx?: ToolContext
	logFn?: StepLogFn
	workspace?: string
	runMode?: RunMode
	loopGuard?: LoopProtectedChatOptions["loopGuard"]
	loopProtection?: Omit<LoopProtectedChatOptions, "signal" | "loopGuard">
}

export async function* yieldTokens(
	id: string,
	client: OpenAI,
	model: string,
	prompt: string,
	mcpHandles: MCPClientHandle[],
	opts?: YieldTokensOptions,
): AsyncGenerator<ExecutionEvent, string> {
	const tok = (text: string) => ({ type: "node:token" as const, id, text })
	let resetPending = false

	if (opts?.systemPrompt) {
		yield tok(`${HR}\n[SYSTEM]\n${opts.systemPrompt}\n`)
	}
	yield tok(`${HR}\n[PROMPT]\n${prompt}\n${HR}\n[RESPONSE]\n`)
	opts?.logFn?.("user_prompt", undefined, prompt)

	let result = ""
	let lastToolResult = ""
	let turn = 0
	try {
		for await (const chunk of streamWithTools(client, model, prompt, mcpHandles, {
			...opts,
			loopProtection: {
				...opts?.loopProtection,
				onLoopDetected: async (...args) => {
					resetPending = true
					await opts?.loopProtection?.onLoopDetected?.(...args)
				},
			},
		})) {
			if (resetPending) {
				resetPending = false
				yield { type: "node:reset", id }
			}
			if (chunk.kind === "token") {
				yield tok(chunk.text)
			} else if (chunk.kind === "tool-call") {
				yield tok(`\n${HR}\n[TOOL CALL] ${chunk.name}\n${chunk.args}\n`)
			} else if (chunk.kind === "tool-result") {
				turn++
				lastToolResult = chunk.result
				yield tok(`${HR}\n[TOOL RESULT] ${chunk.name}\n${chunk.result}\n${HR}\n[RESPONSE ${turn}]\n`)
			} else {
				result = chunk.result
			}
		}
	} catch (err) {
		if (resetPending) yield { type: "node:reset", id }
		throw err
	}
	yield tok(`\n${HR}\n`)
	return result.trim() ? result : lastToolResult
}

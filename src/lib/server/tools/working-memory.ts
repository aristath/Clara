import { llmString } from "../llm/strings"
import { readWorkingMemory, writeWorkingMemory } from "../chat/working-memory"
import { pageToolResult } from "../chat/tool-result-files"
import { MODEL_RESULT_BYTES } from "./result-context"
import { optionalFiniteNumberArg, stringArg, type BuiltinTool, type ToolContext } from "./types"

function session(ctx?: ToolContext): string {
	if (!ctx?.sessionId?.trim()) throw new Error("Conversation memory requires an active chat session")
	return ctx.sessionId
}

export const workingMemoryTools: BuiltinTool[] = [
	{
		name: "conversation_memory_read",
		definition: {
			type: "function",
			function: {
				name: "conversation_memory_read",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: { offset: { type: "integer", minimum: 0, description: "" } },
				},
			},
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			const offset = optionalFiniteNumberArg(args.offset, "offset") ?? 0
			if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("offset must be a nonnegative integer")
			const content = await readWorkingMemory(session(ctx))
			const page = pageToolResult(
				content,
				offset,
				16_000,
				Math.max(4, (ctx?.maxResultBytes ?? MODEL_RESULT_BYTES) - 1024),
			)
			return { ok: true, text: page.text, data: page.data }
		},
	},
	{
		name: "conversation_memory_write",
		definition: {
			type: "function",
			function: {
				name: "conversation_memory_write",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: { content: { type: "string", description: "" } },
					required: ["content"],
				},
			},
		},
		execute: async (args, ctx) => {
			ctx?.signal?.throwIfAborted()
			await writeWorkingMemory(session(ctx), stringArg(args.content, "content"))
			return { ok: true, text: llmString("tool_results.working_memory.saved") }
		},
	},
]

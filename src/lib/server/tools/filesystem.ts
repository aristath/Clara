import { executeDomainTool } from "../core/domain-tools.ts"
import { readStoredToolResult } from "../chat/tool-result-files"
import { builtinToolDefinition } from "./native-registry.ts"
import { MODEL_RESULT_BYTES } from "./result-context"
import { requiredStringArg, type BuiltinTool, type ToolResult } from "./types"

const DEFAULT_READ_CHARACTERS = 16_000
const MAX_READ_CHARACTERS = 16_000

export const filesystemTools: BuiltinTool[] = [
	{
		name: "read_tool_result",
		get definition() {
			return builtinToolDefinition("read_tool_result")
		},
		execute: async ({ result_id, offset, max_chars }, ctx) => {
			const sessionId = ctx?.sessionId?.trim()
			if (!sessionId) throw new Error("read_tool_result requires an active chat session")
			return readStoredToolResult(
				requiredStringArg(result_id, "result_id"),
				sessionId,
				undefined,
				undefined,
				pagingInteger(offset, "offset", 0),
				pagingInteger(max_chars, "max_chars", DEFAULT_READ_CHARACTERS, 1, MAX_READ_CHARACTERS),
				Math.max(4, (ctx?.maxResultBytes ?? MODEL_RESULT_BYTES) - 1024),
			)
		},
	},
	{
		name: "read_file",
		get definition() {
			return builtinToolDefinition("read_file")
		},
		execute: (args, ctx) => executeDomainTool<string | ToolResult>("read_file", args, ctx),
	},

	{
		name: "write_file",
		get definition() {
			return builtinToolDefinition("write_file")
		},
		execute: (args, ctx) => executeDomainTool<string>("write_file", args, ctx),
	},

	{
		name: "list_directory",
		get definition() {
			return builtinToolDefinition("list_directory")
		},
		execute: (args, ctx) => executeDomainTool<string>("list_directory", args, ctx),
	},
]

export function readFileChunk(path: string, offset = 0, maxCharacters = DEFAULT_READ_CHARACTERS): Promise<ToolResult> {
	return executeDomainTool("file-page", { path, offset, max_chars: maxCharacters })
}

function pagingInteger(
	value: unknown,
	field: string,
	fallback: number,
	minimum = 0,
	maximum = Number.MAX_SAFE_INTEGER,
): number {
	if (value === undefined) return fallback
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
		throw new Error(`${field} must be an integer between ${minimum} and ${maximum}`)
	}
	return value
}

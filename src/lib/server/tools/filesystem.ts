import { readFile, readdir, writeFile } from "node:fs/promises"
import { llmString } from "../llm/strings"
import { estimateToolResultTokens, readStoredToolResult } from "../chat/tool-result-files"
import { MODEL_RESULT_BYTES } from "./result-context"
import { assertIdentityFileAccess } from "../core/identity"
import { optionalBooleanArg, requiredStringArg, stringArg, type BuiltinTool, type ToolResult } from "./types"

const DEFAULT_READ_CHARACTERS = 16_000
const MAX_READ_CHARACTERS = 16_000
const MAX_READ_TOKENS = 4_000

export const filesystemTools: BuiltinTool[] = [
	{
		name: "read_tool_result",
		definition: {
			type: "function",
			function: {
				name: "read_tool_result",
				description: "",
				parameters: {
					type: "object",
					properties: {
						result_id: { type: "string", description: "" },
						offset: { type: "number", description: "" },
						max_chars: { type: "number", description: "" },
					},
					required: ["result_id"],
				},
			},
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
		definition: {
			type: "function",
			function: {
				name: "read_file",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						offset: { type: "number", description: "" },
						max_chars: { type: "number", description: "" },
					},
					required: ["path"],
				},
			},
		},
		execute: async ({ path, offset, max_chars }, ctx) => {
			assertIdentityFileAccess(requiredStringArg(path, "path"), false, ctx?.profile)
			// Original deterministic playbook calls consume the complete raw file as data.
			if (ctx?.playbookId && !ctx.modelFacing && offset === undefined && max_chars === undefined)
				return readFile(requiredStringArg(path, "path"), "utf-8")
			return readFileChunk(
				requiredStringArg(path, "path"),
				pagingInteger(offset, "offset", 0),
				pagingInteger(max_chars, "max_chars", DEFAULT_READ_CHARACTERS, 1, MAX_READ_CHARACTERS),
			)
		},
	},

	{
		name: "write_file",
		definition: {
			type: "function",
			function: {
				name: "write_file",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						content: { type: "string", description: "" },
						append: { type: "boolean", description: "" },
					},
					required: ["path", "content"],
				},
			},
		},
		execute: async ({ path, content, append }) => {
			const targetPath = requiredStringArg(path, "path")
			assertIdentityFileAccess(targetPath, true)
			const text = stringArg(content, "content")
			await writeFile(targetPath, text, {
				encoding: "utf-8",
				flag: optionalBooleanArg(append, "append") === true ? "a" : "w",
			})
			return llmString("tool_results.write_file.ok", { bytes: text.length, path: targetPath })
		},
	},

	{
		name: "list_directory",
		definition: {
			type: "function",
			function: {
				name: "list_directory",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
					},
					required: ["path"],
				},
			},
		},
		execute: async ({ path }) => {
			const entries = await readdir(requiredStringArg(path, "path"), { withFileTypes: true })
			return entries
				.map(
					(e) =>
						`${e.isDirectory() ? llmString("tool_results.list_directory.directory") : llmString("tool_results.list_directory.file")} ${e.name}`,
				)
				.join("\n")
		},
	},
]

export async function readFileChunk(
	path: string,
	offset = 0,
	maxCharacters = DEFAULT_READ_CHARACTERS,
): Promise<ToolResult> {
	const characters = [...(await readFile(path, "utf-8"))]
	let endOffset = Math.min(characters.length, offset + maxCharacters)
	let chunk = characters.slice(offset, endOffset).join("")
	if (estimateToolResultTokens(chunk) > MAX_READ_TOKENS) {
		let low = offset
		let high = endOffset
		while (low < high) {
			const candidate = Math.ceil((low + high) / 2)
			if (estimateToolResultTokens(characters.slice(offset, candidate).join("")) <= MAX_READ_TOKENS)
				low = candidate
			else high = candidate - 1
		}
		endOffset = low
		chunk = characters.slice(offset, endOffset).join("")
	}
	return {
		ok: true,
		text: chunk,
		data: {
			path,
			offset,
			endOffset,
			totalCharacters: characters.length,
			nextOffset: endOffset < characters.length ? endOffset : null,
		},
	}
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

import {
	listScratchpad,
	readScratchpadFile,
	readScratchpadJson,
	scratchpadRoot,
	writeScratchpadFile,
	writeScratchpadJson,
} from "../scratchpad"
import { llmString } from "../llm/strings"
import {
	optionalBooleanArg,
	optionalFiniteNumberArg,
	optionalStringArg,
	requiredStringArg,
	stringArg,
	type BuiltinTool,
} from "./types"

export const scratchpadTools: BuiltinTool[] = [
	{
		name: "scratchpad_read",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_read",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						max_bytes: { type: "number", description: "" },
					},
					required: ["path"],
				},
			},
		},
		execute: async ({ path, max_bytes }) => {
			const result = await readScratchpadFile(requiredStringArg(path, "path"), {
				maxBytes: optionalFiniteNumberArg(max_bytes, "max_bytes"),
			})
			const suffix = result.truncated
				? llmString("tool_results.scratchpad.truncated_suffix", {
						bytes: result.bytes - Buffer.byteLength(result.content),
					})
				: ""
			return {
				ok: true,
				text: `${result.content}${suffix}`,
				data: { path: result.path, bytes: result.bytes, truncated: result.truncated },
			}
		},
	},

	{
		name: "scratchpad_write",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_write",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						content: { type: "string", description: "" },
						mode: { type: "string", enum: ["overwrite", "append"], description: "" },
					},
					required: ["path", "content"],
				},
			},
		},
		execute: async ({ path, content, mode }) => {
			const targetPath = requiredStringArg(path, "path")
			const writeMode = optionalStringArg(mode, "mode") ?? "overwrite"
			if (writeMode !== "overwrite" && writeMode !== "append")
				throw new Error(llmString("tool_errors.scratchpad.mode"))
			const result = await writeScratchpadFile(targetPath, stringArg(content, "content"), {
				mode: writeMode,
			})
			return {
				ok: true,
				text: llmString("tool_results.scratchpad.wrote_file", { bytes: result.bytes, path: targetPath }),
				data: result,
			}
		},
	},

	{
		name: "scratchpad_list",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_list",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						recursive: { type: "boolean", description: "" },
						limit: { type: "number", description: "" },
					},
				},
			},
		},
		execute: async ({ path, recursive, limit }) => {
			const entries = await listScratchpad(optionalStringArg(path, "path") ?? "", {
				recursive: optionalBooleanArg(recursive, "recursive") === true,
				limit: optionalFiniteNumberArg(limit, "limit"),
			})
			return {
				ok: true,
				text: entries.length
					? entries
							.map(
								(entry) =>
									`${entry.type} ${entry.path}${entry.bytes !== undefined ? ` ${entry.bytes} bytes` : ""}`,
							)
							.join("\n")
					: llmString("tool_results.scratchpad.empty"),
				data: { root: scratchpadRoot(), entries },
			}
		},
	},

	{
		name: "scratchpad_json_read",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_json_read",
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
			const targetPath = requiredStringArg(path, "path")
			const value: unknown = await readScratchpadJson(targetPath)
			return {
				ok: true,
				text: value === null ? llmString("tool_results.scratchpad.null") : JSON.stringify(value, null, 2),
				data: { path: targetPath, value },
			}
		},
	},

	{
		name: "scratchpad_json_write",
		definition: {
			type: "function",
			function: {
				name: "scratchpad_json_write",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						value: { description: "" },
					},
					required: ["path", "value"],
				},
			},
		},
		execute: async ({ path, value }) => {
			const targetPath = requiredStringArg(path, "path")
			const result = await writeScratchpadJson(targetPath, value)
			return {
				ok: true,
				text: llmString("tool_results.scratchpad.wrote_json", { path: targetPath }),
				data: result,
			}
		},
	},
]

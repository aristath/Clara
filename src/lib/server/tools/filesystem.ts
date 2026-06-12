import { readFile, readdir, writeFile } from "node:fs/promises"
import { llmString } from "../llm/strings"
import { optionalBooleanArg, requiredStringArg, stringArg, type BuiltinTool } from "./types"

export const filesystemTools: BuiltinTool[] = [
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
					},
					required: ["path"],
				},
			},
		},
		execute: async ({ path }) => readFile(requiredStringArg(path, "path"), "utf-8"),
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

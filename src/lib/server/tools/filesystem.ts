import { readFile, readdir, writeFile } from "node:fs/promises"
import type { BuiltinTool } from "./types"

export const filesystemTools: BuiltinTool[] = [
	{
		name: "read_file",
		definition: {
			type: "function",
			function: {
				name: "read_file",
				description: "Read the contents of a file at the given path. Use @/ as a prefix to refer to the workspace root and ~/ for the home directory.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Path to the file. Supports @/ (workspace) and ~/ (home) prefixes." },
					},
					required: ["path"],
				},
			},
		},
		execute: async ({ path }) => readFile(String(path), "utf-8"),
	},

	{
		name: "write_file",
		definition: {
			type: "function",
			function: {
				name: "write_file",
				description: "Write content to a file. Creates the file if it doesn't exist. Use @/ as a prefix to refer to the workspace root and ~/ for the home directory.",
				parameters: {
					type: "object",
					properties: {
						path:    { type: "string",  description: "Path to the file. Supports @/ (workspace) and ~/ (home) prefixes." },
						content: { type: "string",  description: "Content to write." },
						append:  { type: "boolean", description: "Append to the file instead of overwriting it." },
					},
					required: ["path", "content"],
				},
			},
		},
		execute: async ({ path, content, append }) => {
			await writeFile(String(path), String(content), {
				encoding: "utf-8",
				flag: append ? "a" : "w",
			})
			return `OK - wrote ${String(content).length} bytes to ${path}`
		},
	},

	{
		name: "list_directory",
		definition: {
			type: "function",
			function: {
				name: "list_directory",
				description: "List files and subdirectories at a path. Use @/ as a prefix to refer to the workspace root and ~/ for the home directory.",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "Directory path. Supports @/ (workspace) and ~/ (home) prefixes." },
					},
					required: ["path"],
				},
			},
		},
		execute: async ({ path }) => {
			const entries = await readdir(String(path), { withFileTypes: true })
			return entries
				.map((e) => `${e.isDirectory() ? "dir " : "file"} ${e.name}`)
				.join("\n")
		},
	},
]

import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { appRoot } from "../core/app-root"
import { requiredStringArg, type BuiltinTool } from "./types"

async function documentPaths(directory = join(appRoot(), "docs"), prefix = ""): Promise<string[]> {
	const entries = await readdir(directory, { withFileTypes: true })
	const paths = await Promise.all(
		entries.map(async (entry) => {
			const path = `${prefix}${entry.name}`
			if (entry.isDirectory()) return documentPaths(join(directory, entry.name), `${path}/`)
			return entry.isFile() && entry.name.endsWith(".md") ? [path] : []
		}),
	)
	return paths.flat().sort()
}

export const documentationTools: BuiltinTool[] = [
	{
		name: "list_docs",
		definition: {
			type: "function",
			function: {
				name: "list_docs",
				description: "",
				parameters: { type: "object", properties: {}, additionalProperties: false },
			},
		},
		execute: async () => (await documentPaths()).join("\n"),
	},
	{
		name: "read_doc",
		definition: {
			type: "function",
			function: {
				name: "read_doc",
				description: "",
				parameters: {
					type: "object",
					properties: { path: { type: "string", description: "" } },
					required: ["path"],
					additionalProperties: false,
				},
			},
		},
		execute: async (args) => {
			const path = requiredStringArg(args.path, "path")
			if (!(await documentPaths()).includes(path))
				throw new Error("Unknown documentation path. Use list_docs to find available documents.")
			return readFile(join(appRoot(), "docs", path), "utf8")
		},
	},
]

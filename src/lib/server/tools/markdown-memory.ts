import { loadSettings } from "../core/settings"
import { markdownMemoryEngine } from "../memory/markdown-config"
import { requiredStringArg, type BuiltinTool } from "./types"

async function selectedEngine() {
	return { engine: markdownMemoryEngine(await loadSettings()) }
}

export const markdownMemoryTools: BuiltinTool[] = [
	{
		name: "memory_vocabulary",
		definition: {
			type: "function",
			function: {
				name: "memory_vocabulary",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						name: { type: "string", description: "" },
						search: { type: "string", description: "" },
						limit: { type: "integer", minimum: 0, description: "" },
						offset: { type: "integer", minimum: 0, description: "" },
					},
				},
			},
		},
		execute: async (args, ctx) => {
			const { engine } = await selectedEngine()
			const result =
				args.name === undefined
					? await engine.run("taxonomies", undefined, { signal: ctx?.signal })
					: await engine.run(
							"entries",
							{
								name: requiredStringArg(args.name, "name"),
								search: args.search as string | undefined,
								limit: args.limit as number | undefined,
								offset: args.offset as number | undefined,
							},
							{ signal: ctx?.signal },
						)
			return {
				ok: true,
				text: args.name === undefined ? "Taxonomy names." : "Requested vocabulary entries.",
				data: { ...result },
			}
		},
	},
	{
		name: "memory_graph",
		definition: {
			type: "function",
			function: {
				name: "memory_graph",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						id: { type: "string", description: "" },
						direction: { type: "string", enum: ["both", "incoming", "outgoing"], description: "" },
						relation: { type: "string", description: "" },
						depth: { type: "integer", minimum: 0, description: "" },
						limit: { type: "integer", minimum: 0, description: "" },
						offset: { type: "integer", minimum: 0, description: "" },
					},
					required: ["id"],
				},
			},
		},
		execute: async (args, ctx) => {
			const { engine } = await selectedEngine()
			const input = args
			const result = await engine.run(
				"traverse",
				{ ...input, id: requiredStringArg(args.id, "id") },
				{ signal: ctx?.signal },
			)
			return { ok: true, text: `Found ${result.total} memory relationships.`, data: { ...result } }
		},
	},
]

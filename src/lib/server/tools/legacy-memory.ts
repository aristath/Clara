import { onlyKeys, prepareAccounts } from "../legacy/accounts.ts"
import { resolveContextSources } from "../legacy/context"
import { saveMemory } from "../legacy/store.ts"
import { saveMarkdownLegacyMemory } from "../legacy/markdown-store"
import { markdownMemoryEnabled } from "../memory/markdown-config"
import { loadSettings } from "../core/settings"
import type { BuiltinTool } from "./types"

const sourceSelection = {
	type: "array",
	description: "",
	items: {
		type: "object",
		additionalProperties: false,
		properties: { session_id: { type: "string" }, message_id: { type: "integer", minimum: 1 } },
		required: ["session_id", "message_id"],
	},
}

export const legacyMemoryTools: BuiltinTool[] = [
	{
		name: "legacy_memory_prepare",
		definition: {
			type: "function",
			function: {
				name: "legacy_memory_prepare",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						context_sources: sourceSelection,
						account: { type: "string", description: "" },
						sources: {
							type: "array",
							description: "",
							minItems: 1,
							items: {
								type: "object",
								additionalProperties: false,
								properties: {
									session_id: { type: "string" },
									message_id: { type: "integer", minimum: 1 },
								},
								required: ["session_id", "message_id"],
							},
						},
					},
				},
			},
		},
		execute: (args) => {
			onlyKeys(args, ["account", "sources", "context_sources"], "account input")
			const { context_sources, ...input } = args
			return {
				ok: true,
				text: "Original accounts and context references prepared; nothing saved yet.",
				data: { accounts: prepareAccounts(input), context: resolveContextSources(context_sources) },
			}
		},
	},
	{
		name: "legacy_memory_store",
		definition: {
			type: "function",
			function: {
				name: "legacy_memory_store",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						capture_id: { type: "string", description: "" },
						accounts: {
							type: "array",
							description: "",
							minItems: 1,
							items: {
								type: "object",
								additionalProperties: false,
								properties: {
									text: { type: "string" },
									source: {
										type: "object",
										additionalProperties: false,
										properties: {
											session_id: { type: "string" },
											message_id: { type: "integer", minimum: 1 },
											part: { type: "integer", minimum: 0 },
											recorded_at: { type: "string" },
										},
										required: ["session_id", "message_id", "part", "recorded_at"],
									},
								},
								required: ["text"],
							},
						},
						context: {
							type: "array",
							description: "",
							items: {
								type: "object",
								additionalProperties: false,
								properties: {
									session_id: { type: "string" },
									message_id: { type: "integer", minimum: 1 },
									part: { type: "integer", minimum: 0 },
									recorded_at: { type: "string" },
									role: { type: "string", enum: ["user", "assistant"] },
									sha256: { type: "string" },
								},
								required: ["session_id", "message_id", "part", "recorded_at", "role", "sha256"],
							},
						},
						metadata: {
							type: "object",
							description: "",
							additionalProperties: false,
							properties: {
								title: { type: "string" },
								memory: { type: "string", minLength: 1 },
								people: { type: "array", items: { type: "string" } },
								activities: { type: "array", items: { type: "string" } },
								topics: { type: "array", items: { type: "string" } },
								tags: { type: "array", items: { type: "string" } },
								event_date: {
									type: "object",
									additionalProperties: false,
									properties: {
										description: { type: "string" },
										start: { type: "string" },
										end: { type: "string" },
									},
									required: ["description"],
								},
							},
							required: ["title", "memory"],
						},
					},
					required: ["capture_id", "accounts", "metadata"],
				},
			},
		},
		execute: async (args, ctx) => {
			const settings = await loadSettings()
			const receipt = markdownMemoryEnabled(settings)
				? await saveMarkdownLegacyMemory(args, settings, undefined, ctx?.signal)
				: saveMemory(args)
			return {
				ok: true,
				text: `Memory saved: ${receipt.title}. ID: ${receipt.id}. Read with read_file at ${receipt.path}.`,
				data: { ...receipt },
				artifacts: [{ type: "memory", id: receipt.id, path: receipt.path }],
			}
		},
	},
]

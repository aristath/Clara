import { presenceStore } from "../presence/store"
import { optionalFiniteNumberArg, optionalStringArg, requiredStringArg, type BuiltinTool } from "./types"

export const presenceTools: BuiltinTool[] = [
	{
		name: "presence_write",
		definition: {
			type: "function",
			function: {
				name: "presence_write",
				description: "",
				parameters: {
					type: "object",
					properties: { text: { type: "string", description: "" } },
					required: ["text"],
					additionalProperties: false,
				},
			},
		},
		execute: async (args, ctx) => {
			const entry = await presenceStore().writeAsync(requiredStringArg(args.text, "text"), ctx?.invocationId)
			return {
				ok: true,
				text: "Presence saved. Identical text reuses its existing entry and timestamp. The room shows the latest distinct states on the next model generation.",
				data: { entry },
			}
		},
	},
	{
		name: "presence_read",
		definition: {
			type: "function",
			function: {
				name: "presence_read",
				description: "",
				parameters: {
					type: "object",
					properties: {
						id: { type: "string", description: "" },
						before: { type: "string", description: "" },
						limit: { type: "integer", minimum: 1, description: "" },
					},
					additionalProperties: false,
				},
			},
		},
		execute: (args) => {
			const store = presenceStore()
			const id = optionalStringArg(args.id, "id")
			if (id) return { ok: true, text: "Saved presence entry.", data: { entry: store.read(id) } }
			const limit = optionalFiniteNumberArg(args.limit, "limit") ?? 10
			if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("limit must be a positive integer")
			const page = store.list(limit, optionalStringArg(args.before, "before"))
			return {
				ok: true,
				text: "Your saved presence, newest first. Use next_before as before for the next page; null means the end.",
				data: { ...page },
			}
		},
	},
]

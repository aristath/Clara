import { formatPreviousChatResults, searchPreviousChats } from "../chat/search"
import { loadSettings } from "../core/settings"
import { optionalFiniteNumberArg, requiredStringArg, type BuiltinTool } from "./types"

export const chatTools: BuiltinTool[] = [
	{
		name: "search_previous_chats",
		definition: {
			type: "function",
			function: {
				name: "search_previous_chats",
				description: "",
				parameters: {
					type: "object",
					properties: {
						query: {
							type: "string",
							description: "",
						},
						limit: {
							type: "number",
							description: "",
						},
					},
					required: ["query"],
				},
			},
		},
		execute: async ({ query, limit }) => {
			const text = requiredStringArg(query, "query").trim()
			const settings = await loadSettings()
			const results = await searchPreviousChats(settings, text, {
				limit: optionalFiniteNumberArg(limit, "limit"),
			})
			return {
				ok: true,
				text: formatPreviousChatResults(results),
				data: { count: results.length },
			}
		},
	},
]

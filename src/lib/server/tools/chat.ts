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
				description: "Search this profile's previous chat history by meaning. Results are prior conversation snippets, not curated long-term memories. Use when the user asks about something previously discussed or when checking past context would help.",
				parameters: {
					type: "object",
					properties: {
						query: {
							type: "string",
							description: "Semantic search query for prior chats. Use a concise phrase with the relevant topic, entity, preference, or project.",
						},
						limit: {
							type: "number",
							description: "Maximum snippets to return. Defaults to 5 and is capped at 20.",
						},
					},
					required: ["query"],
				},
			},
		},
		execute: async ({ query, limit }) => {
			const text = requiredStringArg(query, "query").trim()
			const settings = await loadSettings()
			const results = await searchPreviousChats(settings, text, { limit: optionalFiniteNumberArg(limit, "limit") })
			return {
				ok: true,
				text: formatPreviousChatResults(results),
				data: { count: results.length },
			}
		},
	},

]

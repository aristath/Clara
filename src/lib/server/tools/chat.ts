import { formatChatMemoryReviewCandidates, listChatMemoryReviewCandidates, markChatMemoryReviewed } from "../chat/memory-review"
import { formatPreviousChatResults, searchPreviousChats } from "../chat/search"
import { loadSettings } from "../core/settings"
import type { BuiltinTool } from "./types"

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
			const text = String(query ?? "").trim()
			if (!text) throw new Error("search_previous_chats requires a non-empty query")
			const settings = await loadSettings()
			const results = await searchPreviousChats(settings, text, { limit: typeof limit === "number" ? limit : undefined })
			return {
				ok: true,
				text: formatPreviousChatResults(results),
				data: { count: results.length },
			}
		},
	},

	{
		name: "list_chat_memory_review_candidates",
		definition: {
			type: "function",
			function: {
				name: "list_chat_memory_review_candidates",
				description: "Return bounded, profile-local chat transcript windows that have not yet been reviewed for durable memory candidates. Intended for scheduled memory-maintenance tasks.",
				parameters: {
					type: "object",
					properties: {
						limit: {
							type: "number",
							description: "Maximum review windows to return. Defaults to 4 and is capped at 20.",
						},
						window_messages: {
							type: "number",
							description: "Maximum messages in each review window. Defaults to 16 and is capped at 80.",
						},
						older_than_minutes: {
							type: "number",
							description: "Only include messages older than this many minutes. Defaults to 45.",
						},
					},
				},
			},
		},
		execute: async ({ limit, window_messages, older_than_minutes }) => {
			const candidates = listChatMemoryReviewCandidates({
				limit: typeof limit === "number" ? limit : undefined,
				windowMessages: typeof window_messages === "number" ? window_messages : undefined,
				olderThanMinutes: typeof older_than_minutes === "number" ? older_than_minutes : undefined,
			})
			return formatChatMemoryReviewCandidates(candidates)
		},
	},

	{
		name: "mark_chat_memory_reviewed",
		definition: {
			type: "function",
			function: {
				name: "mark_chat_memory_reviewed",
				description: "Advance the memory-review cursor for a chat session after a review window has been processed.",
				parameters: {
					type: "object",
					properties: {
						session_id: {
							type: "string",
							description: "Session id from a list_chat_memory_review_candidates item.",
						},
						through_message_id: {
							type: "number",
							description: "Highest message id from the processed review window.",
						},
					},
					required: ["session_id", "through_message_id"],
				},
			},
		},
		execute: async ({ session_id, through_message_id }) => {
			markChatMemoryReviewed(String(session_id ?? ""), Number(through_message_id))
			return `Marked session ${session_id} reviewed through message ${through_message_id}.`
		},
	},
]

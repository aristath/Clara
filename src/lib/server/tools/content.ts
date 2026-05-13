import { readUrl } from "../content/url-cache"
import { getDefaultContentSummarizer } from "../content/extractive-summarizer"
import { llmString } from "../llm/strings"
import { optionalBooleanArg, requiredStringArg, type BuiltinTool } from "./types"

export const contentTools: BuiltinTool[] = [
	{
		name: "read_url",
		definition: {
			type: "function",
			function: {
				name: "read_url",
				description: "",
				parameters: {
					type: "object",
					properties: {
						url: { type: "string", description: "" },
						include_content: { type: "boolean", description: "" },
						refresh: { type: "boolean", description: "" },
					},
					required: ["url"],
				},
			},
		},
		execute: async ({ url, include_content, refresh }) => {
			const result = await readUrl(requiredStringArg(url, "url"), {
				refresh: optionalBooleanArg(refresh, "refresh") === true,
				summarizer: getDefaultContentSummarizer(),
			})
			const includeContent = optionalBooleanArg(include_content, "include_content") === true || !result.summary.trim()
			const text = [
				llmString("tool_results.read_url.url_label", { url: result.url }),
				llmString("tool_results.read_url.cache_label", { cache_status: result.cacheStatus }),
				"",
				result.summary ? llmString("tool_results.read_url.summary_heading") : undefined,
				result.summary || undefined,
				includeContent ? "" : undefined,
				includeContent ? llmString("tool_results.read_url.content_heading") : undefined,
				includeContent ? result.content : undefined,
			].filter((part): part is string => typeof part === "string").join("\n")
			return {
				ok: true,
				text,
				data: {
					url: result.url,
					cache_status: result.cacheStatus,
					created_at: result.createdAt,
					last_accessed: result.lastAccessed,
					summary_chars: result.summary.length,
					content_chars: result.content.length,
				},
			}
		},
	},
]

import { readUrl } from "../content/url-cache"
import { getDefaultContentSummarizer } from "../content/extractive-summarizer"
import { getDefaultLlmContentSummarizer } from "../content/llm-summarizer"
import { optionalBooleanArg, requiredStringArg, type BuiltinTool } from "./types"

export const contentTools: BuiltinTool[] = [
	{
		name: "read_url",
		definition: {
			type: "function",
			function: {
				name: "read_url",
				description: "Read a URL through the global cached URL store. On cache miss it fetches, extracts article-like markdown, and stores the content in app.sqlite.",
				parameters: {
					type: "object",
					properties: {
						url: { type: "string", description: "Absolute http(s) URL to read." },
						include_content: { type: "boolean", description: "When true, include the full extracted markdown content even when a summary is available. If no summary is available, content is returned by default." },
						refresh: { type: "boolean", description: "When true, bypass the cache and refresh the stored content." },
					},
					required: ["url"],
				},
			},
		},
		execute: async ({ url, include_content, refresh }) => {
			const result = await readUrl(requiredStringArg(url, "url"), {
				refresh: optionalBooleanArg(refresh, "refresh") === true,
				summarizer: getDefaultContentSummarizer(),
				summaryFallbackSummarizer: getDefaultLlmContentSummarizer(),
			})
			const includeContent = optionalBooleanArg(include_content, "include_content") === true || !result.summary.trim()
			const text = [
				`URL: ${result.url}`,
				`Cache: ${result.cacheStatus}`,
				"",
				result.summary ? "## Summary" : undefined,
				result.summary || undefined,
				includeContent ? "" : undefined,
				includeContent ? "## Content" : undefined,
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

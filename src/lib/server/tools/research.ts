import { appendFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { userDataDir } from "../user-context"
import type { BuiltinTool } from "./types"

function researchNotesPath(): string {
	return join(userDataDir(), "research-notes.jsonl")
}

export const researchTools: BuiltinTool[] = [
	{
		name: "save_research_note",
		definition: {
			type: "function",
			function: {
				name: "save_research_note",
				description: "Persist a research note with citations. Use this after research so findings have source URLs, titles, dates, snippets, and confidence attached.",
				parameters: {
					type: "object",
					properties: {
						topic: { type: "string", description: "Short topic or entity name." },
						summary: { type: "string", description: "Factual summary of the finding." },
						confidence: { type: "string", enum: ["low", "medium", "high"], description: "Confidence in the finding." },
						sources: {
							type: "array",
							items: {
								type: "object",
								properties: {
									url: { type: "string" },
									title: { type: "string" },
									date: { type: "string" },
									snippet: { type: "string" },
								},
								required: ["url"],
							},
						},
					},
					required: ["topic", "summary", "sources"],
				},
			},
		},
		execute: async ({ topic, summary, confidence, sources }) => {
			const sourceList = Array.isArray(sources)
				? sources.filter((source) => source && typeof source === "object").map((source) => {
					const raw = source as Record<string, unknown>
					return {
						url: String(raw.url ?? ""),
						title: raw.title ? String(raw.title) : undefined,
						date: raw.date ? String(raw.date) : undefined,
						snippet: raw.snippet ? String(raw.snippet) : undefined,
					}
				}).filter((source) => source.url)
				: []
			if (sourceList.length === 0) throw new Error("save_research_note requires at least one source URL")
			const note = {
				createdAt: new Date().toISOString(),
				topic: String(topic ?? "").trim(),
				summary: String(summary ?? "").trim(),
				confidence: ["low", "medium", "high"].includes(String(confidence)) ? String(confidence) : "medium",
				sources: sourceList,
			}
			const path = researchNotesPath()
			await mkdir(userDataDir(), { recursive: true })
			await appendFile(path, `${JSON.stringify(note)}\n`, "utf-8")
			return {
				ok: true,
				text: `Saved research note for ${note.topic || "untitled topic"} with ${sourceList.length} source${sourceList.length === 1 ? "" : "s"}.`,
				data: { path, topic: note.topic, sources: sourceList.length },
			}
		},
	},
]

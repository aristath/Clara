import { appendFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { userDataDir } from "../core/users"
import { optionalStringArg, requiredStringArg, type BuiltinTool } from "./types"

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
			if (!Array.isArray(sources)) throw new Error("save_research_note requires sources to be an array")
			const sourceList = sources.map((source, index) => {
				if (!source || typeof source !== "object" || Array.isArray(source)) {
					throw new Error(`sources[${index}] must be an object`)
				}
				const raw = source as Record<string, unknown>
				return {
					url: requiredStringArg(raw.url, `sources[${index}].url`),
					title: optionalStringArg(raw.title, `sources[${index}].title`),
					date: optionalStringArg(raw.date, `sources[${index}].date`),
					snippet: optionalStringArg(raw.snippet, `sources[${index}].snippet`),
				}
			})
			if (sourceList.length === 0) throw new Error("save_research_note requires at least one source URL")
			const rawConfidence = optionalStringArg(confidence, "confidence") ?? "medium"
			if (!["low", "medium", "high"].includes(rawConfidence)) {
				throw new Error("confidence must be low, medium, or high")
			}
			const note = {
				createdAt: new Date().toISOString(),
				topic: requiredStringArg(topic, "topic").trim(),
				summary: requiredStringArg(summary, "summary").trim(),
				confidence: rawConfidence,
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

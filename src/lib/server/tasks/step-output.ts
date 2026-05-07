import { jsonrepair } from "jsonrepair"
import { extractJsonBlock } from "../extract-json"

const MAX_LOOP_SUMMARY_ITEMS = 20
const MAX_LOOP_SUMMARY_CHARS = 240

export function parseItems(raw: string, parseAs: "lines" | "json-array"): { items: string[]; warning?: string } {
	if (parseAs === "json-array") {
		try {
			const parsed = JSON.parse(raw)
			if (Array.isArray(parsed)) {
				return { items: parsed.map((x) => (typeof x === "string" ? x : JSON.stringify(x))) }
			}
			const warning = `JSON array expected but got ${typeof parsed}; falling back to line split`
			console.warn(`parseItems: ${warning}`)
			return { items: lineItems(raw), warning }
		} catch {
			const warning = "JSON parse failed; falling back to line split"
			console.warn(`parseItems: ${warning}`)
			return { items: lineItems(raw), warning }
		}
	}
	return { items: lineItems(raw) }
}

export function parseYesNoAnswer(raw: string): "true" | "false" {
	const normalized = raw.trim().toLowerCase()
	if (/^yes\b/.test(normalized)) return "true"
	if (/^no\b/.test(normalized)) return "false"
	if (/\byes\b/.test(normalized) && !/\bno\b/.test(normalized)) return "true"
	if (/\bno\b/.test(normalized) && !/\byes\b/.test(normalized)) return "false"
	throw new Error(`Condition answer must clearly start with yes or no. Received: ${raw.slice(0, 120)}`)
}

export function repairJson(raw: string): string {
	const stripped = raw
		.replace(/<think>[\s\S]*?<\/think>/gi, "")
		.replace(/<think>[\s\S]*$/gi, "")
		.trim()
	if (stripped === "") throw new Error("Step produced no output")
	// Extract the first balanced JSON block before jsonrepair. Without
	// this, prose around the JSON gets wrapped into a synthetic outer array
	// by jsonrepair, which breaks downstream loops expecting one JSON value.
	const extracted = extractJsonBlock(stripped)
	const repaired = jsonrepair(extracted)
	JSON.parse(repaired)
	return repaired
}

export function formatLoopSummary(count: number, iterationOutputs: string[] = []): string {
	const header = `Completed ${count} iteration${count !== 1 ? "s" : ""}`
	if (iterationOutputs.length === 0) return header

	const lines = iterationOutputs.slice(0, MAX_LOOP_SUMMARY_ITEMS).map((output, idx) => {
		const text = output.replace(/\s+/g, " ").trim() || "(empty)"
		const clipped = text.length > MAX_LOOP_SUMMARY_CHARS ? `${text.slice(0, MAX_LOOP_SUMMARY_CHARS)}...` : text
		return `- ${idx}: ${clipped}`
	})
	if (iterationOutputs.length > MAX_LOOP_SUMMARY_ITEMS) {
		lines.push(`- ... ${iterationOutputs.length - MAX_LOOP_SUMMARY_ITEMS} more iteration output${iterationOutputs.length - MAX_LOOP_SUMMARY_ITEMS === 1 ? "" : "s"} omitted`)
	}
	return `${header}:\n${lines.join("\n")}`
}

function lineItems(raw: string): string[] {
	return raw.split("\n").map((s) => s.trim()).filter(Boolean)
}

import { jsonrepair } from "jsonrepair"

const MAX_LOOP_SUMMARY_ITEMS = 20
const MAX_LOOP_SUMMARY_CHARS = 240

export function parseItems(raw: string, parseAs: "lines" | "json-array"): { items: string[] } {
	if (parseAs === "json-array") {
		const parsed: unknown = JSON.parse(raw)
		if (!Array.isArray(parsed)) throw new Error(`JSON array expected but got ${typeof parsed}`)
		return { items: parsed.map((x: unknown) => (typeof x === "string" ? x : JSON.stringify(x))) }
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

export function normalizeJsonOutput(raw: string): string {
	const trimmed = stripJsonFence(raw.trim())
	if (trimmed === "") throw new Error("Step produced no output")
	const parsed = parseJsonOutput(trimmed)
	return JSON.stringify(parsed)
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
		lines.push(
			`- ... ${iterationOutputs.length - MAX_LOOP_SUMMARY_ITEMS} more iteration output${iterationOutputs.length - MAX_LOOP_SUMMARY_ITEMS === 1 ? "" : "s"} omitted`,
		)
	}
	return `${header}:\n${lines.join("\n")}`
}

function lineItems(raw: string): string[] {
	return raw
		.split("\n")
		.map((s) => s.trim())
		.filter(Boolean)
}

function stripJsonFence(raw: string): string {
	const match = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(raw)
	return match ? match[1].trim() : raw
}

function parseJsonOutput(raw: string): unknown {
	try {
		return JSON.parse(raw)
	} catch (originalError) {
		const embedded = embeddedJson(raw)
		const candidate = embedded ?? raw
		const candidateStart = candidate.trimStart()[0]
		if (!embedded && candidateStart !== "{" && candidateStart !== "[") throw originalError
		try {
			return JSON.parse(jsonrepair(candidate))
		} catch {
			throw originalError
		}
	}
}

function embeddedJson(raw: string): string | null {
	const objectStart = raw.indexOf("{")
	const arrayStart = raw.indexOf("[")
	const starts = [objectStart, arrayStart].filter((index) => index >= 0)
	if (starts.length === 0) return null

	const start = Math.min(...starts)
	const end = Math.max(raw.lastIndexOf("}"), raw.lastIndexOf("]"))
	if (end < start) return null

	return raw.slice(start, end + 1).trim()
}

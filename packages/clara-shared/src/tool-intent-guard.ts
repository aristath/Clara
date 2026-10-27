import type { ToolIntentGuardSettings } from "./types.ts"

export interface ToolIntentMatch {
	matched: boolean
	matches: string[]
}

const DEFAULT_PRE_TURN_PHRASES = [
	"check",
	"verify",
	"look up",
	"search",
	"read",
	"open",
	"list",
	"inspect",
	"show me",
	"find",
	"latest",
	"current",
	"logs",
	"file",
	"repo",
	"database",
	"memory",
	"memories",
	"task",
	"service",
	"commit",
	"push",
	"deploy",
	"restart",
	"reboot",
	"run",
	"write",
	"save",
	"remember",
	"update",
	"create",
	"delete",
	"remove",
	"install",
]

const DEFAULT_POST_TURN_PHRASES = [
	"I'll read",
	"I will read",
	"I'll write",
	"I will write",
	"I'll save",
	"I will save",
	"I'll run",
	"I will run",
	"I'll search",
	"I will search",
	"I'll look up",
	"I will look up",
	"I'll create",
	"I will create",
	"I'll update",
	"I will update",
	"I'll commit",
	"I will commit",
	"I'll push",
	"I will push",
	"I'll deploy",
	"I will deploy",
	"I'll restart",
	"I will restart",
	"I'll remember",
	"I will remember",
	"I'll make a note",
	"I will make a note",
	"I'll store this",
	"I will store this",
	"I'll queue",
	"I will queue",
]

export function defaultToolIntentGuard(): ToolIntentGuardSettings {
	return {
		enabled: true,
		preTurnPhrases: [...DEFAULT_PRE_TURN_PHRASES],
		postTurnPhrases: [...DEFAULT_POST_TURN_PHRASES],
		preTurnNotice: [
			"[AUTOMATED CLARA NOTICE] The latest user message may require external action or current external state.",
			"Matched trigger phrase(s): {{matches}}",
			"If the request requires an action, perform it using the appropriate inline element or tool before saying the work is done. Inline elements execute actions too; do not make an additional tool call for an action already submitted through an inline element.",
			"If no external action is needed, answer normally. If the action cannot be performed, say that plainly.",
		].join("\n"),
		postTurnNotice: [
			"[AUTOMATED CLARA NOTICE] Your previous assistant message claimed or implied an external action, but no inline element or tool call was executed in this run.",
			"Matched action phrase(s): {{matches}}",
			"Perform the action using the appropriate inline element or tool, or state plainly that you cannot perform it. Inline elements are valid actions and do not need a duplicate tool call. Inspect any existing receipt or accepted job before repeating an action.",
			"Do not repeat the promise without performing the action.",
		].join("\n"),
	}
}

export function normalizeToolIntentGuard(input: unknown): ToolIntentGuardSettings {
	if (!isRecord(input)) return defaultToolIntentGuard()
	const defaults = defaultToolIntentGuard()
	return {
		enabled: typeof input.enabled === "boolean" ? input.enabled : defaults.enabled,
		preTurnPhrases: normalizePhraseList(input.preTurnPhrases, defaults.preTurnPhrases, true),
		postTurnPhrases: normalizePhraseList(input.postTurnPhrases, defaults.postTurnPhrases, true),
		preTurnNotice:
			typeof input.preTurnNotice === "string" && input.preTurnNotice.trim()
				? input.preTurnNotice
				: defaults.preTurnNotice,
		postTurnNotice:
			typeof input.postTurnNotice === "string" && input.postTurnNotice.trim()
				? input.postTurnNotice
				: defaults.postTurnNotice,
	}
}

export function toolIntentNotice(template: string, matches: string[]): string {
	return template.replaceAll("{{matches}}", matches.join(", "))
}

export function classifyToolIntent(text: string, phrases: string[]): ToolIntentMatch {
	const normalizedText = normalizeForMatch(text)
	if (!normalizedText) return { matched: false, matches: [] }

	const matches: string[] = []
	for (const phrase of normalizePhraseList(phrases, [])) {
		if (phraseMatches(normalizedText, phrase)) matches.push(phrase)
	}
	return { matched: matches.length > 0, matches }
}

export function phrasesToText(phrases: string[]): string {
	return normalizePhraseList(phrases, []).join("\n")
}

export function phrasesFromText(text: string): string[] {
	return normalizePhraseList(text.split(/\r?\n/), [])
}

function normalizePhraseList(value: unknown, fallback: string[], allowEmpty = false): string[] {
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		return [...fallback]
	}
	const seen = new Set<string>()
	const phrases: string[] = []
	for (const item of value as string[]) {
		const phrase = normalizePhrase(item)
		if (!phrase || seen.has(phrase.toLowerCase())) continue
		seen.add(phrase.toLowerCase())
		phrases.push(phrase)
	}
	return phrases.length > 0 || allowEmpty ? phrases : [...fallback]
}

function normalizePhrase(value: string): string {
	return value.trim().replace(/\s+/g, " ")
}

function phraseMatches(normalizedText: string, phrase: string): boolean {
	const normalizedPhrase = normalizeForMatch(phrase)
	if (!normalizedPhrase) return false
	if (/\s/.test(normalizedPhrase)) return normalizedText.includes(normalizedPhrase)
	const escaped = normalizedPhrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
	return new RegExp(`(^|[^a-z0-9_])${escaped}([^a-z0-9_]|$)`, "i").test(normalizedText)
}

function normalizeForMatch(value: string): string {
	return value.toLowerCase().replace(/[’]/g, "'").replace(/\s+/g, " ").trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

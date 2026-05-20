import type { ToolIntentGuardSettings } from "$lib/types/settings"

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
	"I'll check",
	"I will check",
	"Let me check",
	"I'm going to check",
	"I checked",
	"I'll read",
	"I read",
	"I'll write",
	"I wrote",
	"I'll save",
	"I saved",
	"I'll run",
	"I ran",
	"I'll search",
	"I searched",
	"I'll look up",
	"I found",
	"I'll create",
	"I created",
	"I'll update",
	"I updated",
	"I'll commit",
	"I committed",
	"I'll push",
	"I pushed",
	"I'll deploy",
	"I deployed",
	"I'll restart",
	"I restarted",
	"I'll remember",
	"I will remember",
	"I'll make a note",
	"I'll store this",
	"I saved this to memory",
	"I'll queue",
	"I queued",
]

export function defaultToolIntentGuard(): ToolIntentGuardSettings {
	return {
		enabled: true,
		preTurnPhrases: [...DEFAULT_PRE_TURN_PHRASES],
		postTurnPhrases: [...DEFAULT_POST_TURN_PHRASES],
	}
}

export function normalizeToolIntentGuard(input: unknown): ToolIntentGuardSettings {
	if (!isRecord(input)) return defaultToolIntentGuard()
	const defaults = defaultToolIntentGuard()
	return {
		enabled: typeof input.enabled === "boolean" ? input.enabled : defaults.enabled,
		preTurnPhrases: normalizePhraseList(input.preTurnPhrases, defaults.preTurnPhrases, true),
		postTurnPhrases: normalizePhraseList(input.postTurnPhrases, defaults.postTurnPhrases, true),
	}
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
	for (const item of value) {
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
	return value
		.toLowerCase()
		.replace(/[’]/g, "'")
		.replace(/\s+/g, " ")
		.trim()
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

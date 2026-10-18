import { callSlm } from "../integrations/slm"
import { cleanCompactOutput, compactSegments, compactSource, COMPACT_VERSION, type CompactRecord } from "./compact-view"
import type { IncomingChatMessage } from "./messages"

export interface CompactionModels {
	compress: (text: string, signal: AbortSignal) => Promise<string>
	slm: (prompt: string, signal: AbortSignal) => Promise<{ output: string; finish_reason: string | null }>
}

export const compactionSlm: CompactionModels["slm"] = (prompt, signal) =>
	callSlm({ prompt, temperature: 0, thinking: false }, signal)

/** Ordinary language, with conservative rejection of hedged or conflicting approvals. */
export function affirmativeMeaning(answer: string): boolean {
	const text = cleanCompactOutput(answer).toLowerCase()
	if (
		/\b(?:no|not|isn't|aren't|doesn't|don't|cannot|can't|different|differs|loses?|lost|omits?|omitted|missing|distort\w*|contradict\w*|but|however|except|mostly|partially|partly|approximately|roughly|uncertain|unsure|maybe|perhaps|probably|generally|essentially|largely|although|though)\b/i.test(
			text,
		)
	)
		return false
	return (
		/^(?:yes|true|equivalent|affirmative)\b/.test(text) ||
		/^(?:both|the (?:two|2) messages|these (?:two|2) messages|they)\b.*\b(?:same meaning|equivalent in meaning|semantically equivalent)\b/s.test(
			text,
		)
	)
}

function complete(result: { finish_reason: string | null }): boolean {
	return result.finish_reason === "stop"
}

/** The SLM is a best-effort compressor. Deterministic code owns acceptance and structure. */
export async function compactMessage(
	message: IncomingChatMessage & { id: number },
	models: CompactionModels,
	signal: AbortSignal,
	now = Date.now(),
): Promise<CompactRecord> {
	const segments = compactSegments(message)
	const methods: string[] = []
	let transientFailure = false
	for (const segment of segments) {
		if (segment.type !== "text") continue
		const original = segment.text
		try {
			const draft = cleanCompactOutput(await models.compress(original, signal))
			const result = await models.slm(
				`Original message:\n${original}\n\nShortened message:\n${draft}\n\nMake the shortened message even shorter while preserving the meaning of the original message. Keep requests as requests and completed actions as completed actions. Preserve negation, uncertainty, permissions, and warmth.`,
				signal,
			)
			const candidate = cleanCompactOutput(result.output)
			// Count Unicode characters, consistently on both sides, excluding markers and metadata.
			if (
				complete(result) &&
				candidate &&
				[...candidate].length <= [...original].length * 0.6 &&
				!unusableCandidate(candidate)
			) {
				segment.text = candidate
				methods.push("llmlingua+slm")
				continue
			}
			if (draft && [...draft].length < [...original].length) {
				const verdict = await models.slm(
					`Original message:\n${original}\n\nShortened message:\n${draft}\n\nDo these two messages carry the same meaning, including intent, uncertainty, decisions, and emotional tone? Answer yes or no.`,
					signal,
				)
				if (complete(verdict) && affirmativeMeaning(verdict.output)) {
					segment.text = draft
					methods.push("llmlingua-verified")
					continue
				}
				if (!complete(verdict) || !verdict.output.trim()) transientFailure = true
			}
			if (!complete(result) || !result.output.trim()) transientFailure = true
		} catch {
			signal.throwIfAborted()
			transientFailure = true
		}
		methods.push("original")
	}
	return {
		version: COMPACT_VERSION,
		source: compactSource(message),
		messageId: message.id,
		segments,
		methods,
		createdAt: now,
		...(transientFailure ? { retryAt: now + 300_000 } : {}),
	}
}

function unusableCandidate(text: string): boolean {
	return (
		/^(?:I (?:can't|cannot|will|would|need)|here(?:'s| is)|the (?:original|shortened) message|this (?:message|version)|to (?:shorten|compress)|(?:sure|certainly)[!,.:])/i.test(
			text,
		) || /\[(?:COMPACTED|TOOL (?:CALL|RESULT) COMPACTED|REASONING COMPACTED)/.test(text)
	)
}

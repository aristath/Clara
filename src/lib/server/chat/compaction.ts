import { resolveChatCompaction, type ChatCompactionSettings } from "@clara/shared"
import { callSubconcious } from "../integrations/subconcious"
import {
	cleanCompactOutput,
	compactSegments,
	hasCompactableText,
	compactSource,
	compactionFingerprint,
	COMPACT_VERSION,
	type CompactRecord,
} from "./compact-view"
import type { IncomingChatMessage } from "./messages"

export interface CompactionModels {
	subconcious: (
		prompt: string,
		signal: AbortSignal,
		model: string,
	) => Promise<{ output: string; finish_reason: string | null }>
}

export const compactionSubconcious: CompactionModels["subconcious"] = (prompt, signal, model) =>
	callSubconcious({ prompt, model, temperature: 0, thinking: false, max_tokens: 256 }, signal)

/** The subconscious model supplies a gist; deterministic code owns acceptance and structural markers. */
export async function compactMessage(
	message: IncomingChatMessage & { id: number },
	models: CompactionModels,
	signal: AbortSignal,
	now = Date.now(),
	settings: ChatCompactionSettings = resolveChatCompaction(),
): Promise<CompactRecord> {
	signal.throwIfAborted()
	const segments = compactSegments(message)
	const eligible = hasCompactableText(segments)
	const methods: string[] = []
	let transientFailure = false
	for (const segment of segments) {
		if (segment.type !== "text") continue
		const original = segment.text
		if (!eligible) {
			methods.push("original")
			continue
		}
		try {
			const result = await models.subconcious(`${settings.prompt}\n\n${original}`, signal, settings.model)
			const candidate = cleanCompactOutput(result.output)
			// Count Unicode characters, excluding markers and source headers, on both sides.
			if (
				result.finish_reason === "stop" &&
				candidate &&
				[...candidate].length <= [...original].length * 0.6 &&
				!unusableCandidate(candidate)
			) {
				segment.text = candidate
				methods.push("subconcious")
				continue
			}
			if (result.finish_reason !== "stop" || !candidate) transientFailure = true
		} catch {
			signal.throwIfAborted()
			transientFailure = true
		}
		methods.push("original")
	}
	return {
		version: COMPACT_VERSION,
		source: compactSource(message),
		recipe: compactionFingerprint(settings),
		messageId: message.id,
		segments,
		methods,
		createdAt: now,
		...(transientFailure ? { retryAt: now + 300_000 } : {}),
	}
}

function unusableCandidate(text: string): boolean {
	return (
		/^(?:I (?:can't|cannot|am unable to) (?:shorten|summarize|compress)|here(?:'s| is)|(?:sure|certainly)[!,.:])/i.test(
			text,
		) ||
		/\[(?:COMPACTED|SHORTCODE|TOOL (?:CALL|RESULT) COMPACTED|REASONING COMPACTED)|<clara_[a-z0-9_-]*(?:[\s/>]|$)/i.test(
			text,
		)
	)
}

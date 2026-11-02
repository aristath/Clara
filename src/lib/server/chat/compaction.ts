import { resolveChatCompaction, type ChatCompactionSettings } from "@clara/shared"
import { callSubconcious } from "../integrations/subconcious"
import { compactSegments, hasCompactableText, contextSource, type CompactRecord } from "./compact-view"
import { contextCall } from "./context-engine.ts"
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
	const outcomes: ({ output: string; finish_reason: string | null } | { failed: true })[] = []
	if (eligible)
		for (const segment of segments) {
			if (segment.type !== "text") continue
			try {
				const { output, finish_reason } = await models.subconcious(
					`${settings.prompt}\n\n${segment.text}`,
					signal,
					settings.model,
				)
				outcomes.push({ output, finish_reason })
			} catch {
				signal.throwIfAborted()
				outcomes.push({ failed: true })
			}
		}
	return contextCall("compact-finish", [contextSource(message), settings, now, outcomes, segments])
}

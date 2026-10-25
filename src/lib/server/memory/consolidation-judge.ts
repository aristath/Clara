import type { Settings } from "@clara/shared"
import { memoryCompletion } from "./model"
import { llmString } from "../llm/strings"

export type ConsolidationAction = "KEEP_EXISTING" | "KEEP_NEW" | "COMBINE" | "KEEP_BOTH"
export interface ConsolidationDecision {
	action: ConsolidationAction
	reason: string
	memory?: string
}
export type MemoryJudge = (existing: string, incoming: string, signal?: AbortSignal) => Promise<ConsolidationDecision>
export function parseConsolidationDecision(text: string): ConsolidationDecision {
	const value: unknown = JSON.parse(text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/u, "$1"))
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid memory comparison")
	const d = value as Record<string, unknown>
	if (
		!["KEEP_EXISTING", "KEEP_NEW", "COMBINE", "KEEP_BOTH"].includes(String(d.action)) ||
		typeof d.reason !== "string" ||
		!d.reason.trim() ||
		Object.keys(d).some((k) => !["action", "reason", "memory"].includes(k))
	)
		throw new Error("Invalid memory comparison action", { cause: value })
	if (d.action === "COMBINE" ? typeof d.memory !== "string" || !d.memory.trim() : d.memory !== undefined)
		throw new Error("Invalid combined memory", { cause: value })
	return d as unknown as ConsolidationDecision
}
/** A standalone comparison: no personality, conversation, tool schemas or ambient context. */
export function memoryJudge(settings: Settings): MemoryJudge {
	return async (existing, incoming, signal) => {
		const override = settings.memoryStore?.consolidationPrompt
		return parseConsolidationDecision(
			await memoryCompletion(
				settings,
				override?.trim() ? override : llmString("memory.consolidation.judge"),
				JSON.stringify({ existing, new: incoming }),
				signal,
			),
		)
	}
}

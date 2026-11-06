import { songyaRecall } from "./songya"
import { memoryContextFromSettings, type Settings, type MemoryRecallPreview } from "@clara/shared"
import { recallText } from "../chat/related-memories"
import type { FileChatMessage } from "../chat/markdown"
import { isContinuation } from "../chat/continuation"

/** Inspect exactly the results and diagnostics returned by Songya's policy. */
export async function lookupMessageMemories(settings: Settings, message: Pick<FileChatMessage, "role" | "content">) {
	const enabled = memoryContextFromSettings(settings).enabled
	const text = recallText(message)
	const status: MemoryRecallPreview["status"] = !enabled
		? "disabled"
		: !text
			? "no_text"
			: isContinuation(text)
				? "continuation"
				: "ready"
	if (status !== "ready") return { status, text, role: message.role, enabled, matches: [] }
	try {
		const [result] = await songyaRecall(settings, [text])
		return {
			status: result.status,
			text,
			role: message.role,
			enabled,
			matches: result.items,
			diagnostics: result.diagnostics?.map((d) => `${d.path}: ${d.message}`),
		}
	} catch (error) {
		return {
			status: "unavailable" as const,
			text,
			role: message.role,
			enabled,
			matches: [],
			diagnostics: [error instanceof Error ? error.message : String(error)],
		}
	}
}

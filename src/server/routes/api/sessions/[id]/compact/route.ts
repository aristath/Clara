import { error, json } from "$lib/server/http-kit"
import type { RequestHandler } from "$lib/server/http-kit"
import { errorMessage, errorStatus, firstNonEmpty } from "@clara/shared"
import {
	compactStoredConversation,
	resolveEffectiveContextWindow,
	resolvePlanningContextWindow,
	boundedSummaryMaxTokens,
} from "$lib/server/chat/compaction"
import { chatSessionIsLocked, getChatSession } from "$lib/server/chat/sessions"
import {
	activateContextSummary,
	loadActiveContextSnapshot,
	StaleContextSnapshotError,
} from "$lib/server/chat/context-store"
import { loadSettings } from "$lib/server/core/settings"
import { createLLMClient, fetchModelContextWindow } from "$lib/server/integrations/llm"
import { recordContextDiagnostic } from "$lib/server/chat/context-diagnostics"

export const POST: RequestHandler = async ({ params, request }) => {
	try {
		if (!getChatSession(params.id)) error(404, "Session not found")
		if (chatSessionIsLocked(params.id)) error(423, "Session is locked")

		const captured = loadActiveContextSnapshot(params.id)
		const messages = captured.messages
			.filter((message) => message.role === "user" || message.role === "assistant")
			.map((message) => ({
				id: message.id,
				kind: message.kind,
				role: message.role as "user" | "assistant",
				content: message.content,
			}))
		if (messages.length === 0) return json({ messages: [] })
		if (messages.filter((message) => message.role === "user").length < 2) {
			error(409, "Nothing older can be compacted without replacing the latest user request")
		}

		const settings = await loadSettings()
		if (!settings.defaultModel) error(400, "No model selected - configure one in settings")
		const configuredCompactionModel = settings.contextCompaction?.model?.trim()
		const compactionModel = firstNonEmpty(configuredCompactionModel, settings.defaultModel) ?? ""
		const modelContextWindow = await fetchModelContextWindow(
			settings.llmBaseUrl,
			settings.llmApiKey,
			settings.defaultModel,
			request.signal,
		)
		const effectiveContextWindow = resolvePlanningContextWindow(settings.contextSize, modelContextWindow)
		const compactionModelContextWindow =
			compactionModel === settings.defaultModel
				? modelContextWindow
				: await fetchModelContextWindow(
						settings.llmBaseUrl,
						settings.llmApiKey,
						compactionModel,
						request.signal,
					)
		const compactionContextWindow =
			resolveEffectiveContextWindow(undefined, compactionModelContextWindow) ?? effectiveContextWindow

		const compacted = await compactStoredConversation(
			createLLMClient(settings.llmBaseUrl, settings.llmApiKey),
			compactionModel,
			messages,
			request.signal,
			{
				keepRecentTokens: settings.contextCompaction?.keepRecentTokens ?? 16_000,
				summaryMaxTokens: boundedSummaryMaxTokens(
					settings.contextCompaction?.summaryMaxTokens ?? 8_000,
					effectiveContextWindow,
				),
				contextWindow: compactionContextWindow,
				wireModel: settings.defaultModel,
			},
		)

		let committed: ReturnType<typeof activateContextSummary>
		try {
			committed = activateContextSummary({
				sessionId: params.id,
				expectedSnapshotId: captured.snapshotId,
				content: compacted.summaryContent,
				sourceMessageIds: compacted.sourceMessageIds,
				retainedMessageIds: compacted.retainedMessageIds,
				mode: compacted.summaryMode,
				model: compactionModel,
			})
		} catch (commitError) {
			if (commitError instanceof StaleContextSnapshotError) {
				const winner = loadActiveContextSnapshot(params.id)
				return json({
					snapshotId: winner.snapshotId,
					summaryIds: winner.messages
						.filter((message) => message.kind === "summary")
						.map((message) => message.id),
					coveredThroughMessageId: winner.highWaterMessageId,
				})
			}
			throw commitError
		}
		recordContextDiagnostic("manual.completed", {
			sessionId: params.id,
			snapshotId: committed.snapshotId,
			mode: compacted.summaryMode,
		})
		return json({
			snapshotId: committed.snapshotId,
			summaryIds: [committed.summaryMessageId],
			coveredThroughMessageId: committed.highWaterMessageId,
		})
	} catch (err: unknown) {
		if (errorStatus(err)) throw err
		console.error("Failed to compact session:", errorMessage(err))
		recordContextDiagnostic("manual.failed", { sessionId: params.id, error: errorMessage(err) })
		throw err
	}
}

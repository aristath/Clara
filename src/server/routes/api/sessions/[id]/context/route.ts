import { error, json, type RequestHandler } from "$lib/server/http-kit"
import { requireUnlockedChatSession } from "$lib/server/chat/sessions"
import { SessionLockedError } from "$lib/server/chat/privacy"
import { chatStore } from "$lib/server/chat/file-store"
import { readContextSnapshot } from "$lib/server/chat/context-snapshot"
import { previewChatContext } from "$lib/server/chat/context-preview"
import { prepareChatRecall } from "$lib/server/memory/context"
import { ContextTemplateError } from "$lib/server/chat/context-template"

export const GET: RequestHandler = async ({ params, request, url }) => {
	try {
		const session = requireUnlockedChatSession(params.id)
		if (!session) error(404, "Session not found")
		const source = url.searchParams.get("source") ?? "sent"
		if (source !== "sent" && source !== "preview") error(400, "Context source must be sent or preview")
		const count = url.searchParams.get("count")
		if (count && source !== "preview") error(400, "Token counting requires a current preview")
		const temperature = url.searchParams.has("temperature")
			? Number(url.searchParams.get("temperature"))
			: undefined
		if (temperature !== undefined && (!Number.isFinite(temperature) || temperature < 0 || temperature > 2))
			error(400, "Invalid temperature")
		const snapshot =
			source === "sent"
				? readContextSnapshot(chatStore().directory, params.id)
				: await previewChatContext(
						params.id,
						request.signal,
						session.agent_id ?? undefined,
						temperature,
						!!count,
					)
		if (count === "only") return json({ count: snapshot?.tokenCount }, { headers: { "Cache-Control": "no-store" } })
		return json({ snapshot }, { headers: { "Cache-Control": "no-store" } })
	} catch (cause) {
		if (cause instanceof ContextTemplateError) error(503, cause.message)
		if (cause instanceof SessionLockedError) error(423, cause.message)
		throw cause
	}
}

/** Prepares current recall without sending a message or returning private prompt contents. */
export const POST: RequestHandler = async ({ params }) => {
	try {
		if (!requireUnlockedChatSession(params.id)) error(404, "Session not found")
		await prepareChatRecall(params.id)
		return json({ ok: true }, { headers: { "Cache-Control": "no-store" } })
	} catch (cause) {
		if (cause instanceof SessionLockedError) error(423, cause.message)
		throw cause
	}
}

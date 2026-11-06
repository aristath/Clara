import { vi } from "vitest"
import { HttpError, type RequestHandler } from "$lib/server/http-kit"
import { domainQueryAsync } from "$lib/server/core/domain-client"
import { CLARA_DIR } from "$lib/server/core/paths"
import { currentUserId } from "$lib/server/core/users"
import { enableTestCoreEffects } from "./test-core-owner"

/** Existing route assertions exercise the real Go handlers and execution callbacks. */
export function conversationRoutes(template: string) {
	const handler =
		(method: string): RequestHandler =>
		async (event) => {
			await enableTestCoreEffects(CLARA_DIR)
			let path = template.replace("[id]", encodeURIComponent(event.params?.id ?? ""))
			if (event.url) path += event.url.search
			const raw =
				event.request && ["POST", "PUT", "PATCH"].includes(method) ? await event.request.text() : undefined
			const reply = await domainQueryAsync({
				domain: "_test-http",
				method,
				path,
				raw,
				user: currentUserId(),
				...(vi.isFakeTimers() || vi.isMockFunction(Date.now) ? { now: Date.now() } : {}),
			})
			if (reply.error !== undefined) throw new HttpError(reply.status ?? 500, { message: reply.error })
			return Response.json(reply.result, { status: reply.status ?? 200, headers: reply.headers })
		}
	return { GET: handler("GET"), POST: handler("POST"), PUT: handler("PUT"), DELETE: handler("DELETE") }
}

/** Tests call the public deletion owner, including retained execution effects. */
export async function deleteChatSession(id: string): Promise<boolean> {
	const { DELETE } = conversationRoutes("/api/sessions/[id]")
	try {
		await DELETE({ params: { id } } as unknown as Parameters<typeof DELETE>[0])
		return true
	} catch (error) {
		if (error instanceof Error && (error as Error & { status?: number }).status === 404) return false
		throw error
	}
}

async function changeHistory(sessionId: string, method: "PUT" | "DELETE", value?: unknown): Promise<boolean> {
	const routes = conversationRoutes("/api/sessions/[id]/messages")
	const request = new Request("http://fixture/api/sessions/" + sessionId + "/messages", {
		method,
		...(value === undefined ? {} : { body: JSON.stringify(value) }),
	})
	try {
		await routes[method]({ params: { id: sessionId }, request } as unknown as Parameters<RequestHandler>[0])
		return true
	} catch (error) {
		if (error instanceof Error && (error as Error & { status?: number }).status === 404) return false
		throw error
	}
}
export function deleteChatMessages(sessionId: string) {
	return changeHistory(sessionId, "DELETE")
}
export function replaceChatMessages(
	sessionId: string,
	messages: { id?: number; role: string; content: unknown }[],
	expectedLastMessageId?: number | null,
) {
	return changeHistory(sessionId, "PUT", { messages, expectedLastMessageId })
}

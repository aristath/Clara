import { expect, it } from "vitest"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR } from "$lib/server/core/paths"
import { domainQueryAsync } from "$lib/server/core/domain-client"
import { queueChatMessage, retryQueuedChatMessage } from "$lib/server/chat/message-queue"
import { liveRunWrite } from "$lib/server/chat/live-engine"
import { normalizeContent } from "$lib/types/chat"
import { isHttpError } from "$lib/server/http-kit"

it("preserves native drain rejection through the remaining queued-message and steer callers", async () => {
	mkdirSync(join(CLARA_DIR, "users", "user-1"), { recursive: true })
	const drained = await domainQueryAsync({ domain: "playbook-queue", command: "drain" })
	expect(drained.error).toBeUndefined()
	for (const request of [
		() => queueChatMessage({ requestId: "late-input", content: normalizeContent("New input") }),
		() => retryQueuedChatMessage(1, "missing"),
		() => liveRunWrite("steer", { id: "missing", content: normalizeContent("New steer") }),
	]) {
		let failure: unknown
		try {
			await request()
		} catch (error) {
			failure = error
		}
		expect(isHttpError(failure)).toBe(true)
		expect(failure).toMatchObject({
			status: 503,
			body: { message: expect.stringContaining("admission is paused") as unknown },
		})
	}
})

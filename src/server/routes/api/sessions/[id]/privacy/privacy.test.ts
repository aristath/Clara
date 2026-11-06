import { conversationRoutes } from "../../../../../test-conversation-api"
import { fixtureSession, fixtureMessage } from "../../../../../../lib/server/chat/file-test-support"
import { chatStore } from "$lib/server/chat/file-store"
import { beforeAll, beforeEach, describe, expect, it } from "vitest"
let files: ReturnType<typeof chatStore>
const SESSION_ID = "private-route-session"
beforeAll(() => {
	files = chatStore()
})
beforeEach(() => {
	files.delete(SESSION_ID)
	fixtureSession(files, SESSION_ID, "Private route test", 1, 1, null)
	fixtureMessage(files, SESSION_ID, "user", "hidden message", 2)
})
const { POST: protect, DELETE: makePublic } = conversationRoutes("/api/sessions/[id]/privacy")
const { POST: unlock, DELETE: lock } = conversationRoutes("/api/sessions/[id]/unlock")
const { GET: messages } = conversationRoutes("/api/sessions/[id]/messages")
function event(method: string, body?: unknown) {
	return {
		params: { id: SESSION_ID },
		request: new Request(`http://test/api/sessions/${SESSION_ID}/privacy`, {
			method,
			headers: { "content-type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		}),
	} as never
}
describe("session privacy routes", () => {
	it("protects, blocks, unlocks, locks, and removes privacy", async () => {
		const protectedResponse = await protect(event("POST", { password: "route password" }))
		const protectedSession = (await protectedResponse.json()) as {
			name: string
			private: boolean
			locked: boolean
		}
		expect(protectedSession).toMatchObject({ private: true, locked: true })
		expect(protectedSession.name).toMatch(/^[a-f0-9]{64}$/)
		expect(
			(
				files.session(SESSION_ID) as {
					meta: string
				}
			).meta,
		).not.toContain("route password")
		await expect(messages(event("GET"))).rejects.toMatchObject({ status: 423 })
		await expect(unlock(event("POST", { password: "wrong" }))).rejects.toMatchObject({ status: 401 })
		const unlockedResponse = await unlock(event("POST", { password: "route password" }))
		await expect(unlockedResponse.json()).resolves.toMatchObject({ name: "Private route test", locked: false })
		expect(await messages(event("GET"))).toBeInstanceOf(Response)
		const lockedResponse = await lock(event("DELETE"))
		await expect(lockedResponse.json()).resolves.toMatchObject({ private: true, locked: true })
		await expect(makePublic(event("DELETE"))).rejects.toMatchObject({ status: 423 })
		await unlock(event("POST", { password: "route password" }))
		const publicResponse = await makePublic(event("DELETE"))
		await expect(publicResponse.json()).resolves.toMatchObject({ private: false, locked: false })
	})
})

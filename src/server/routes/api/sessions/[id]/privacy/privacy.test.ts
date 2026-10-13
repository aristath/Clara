import { fixtureSession, fixtureMessage } from "../../../../../../lib/server/chat/file-test-support"
import { chatStore } from "$lib/server/chat/file-store"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("$lib/server/core/user-db", async () => {
	const real = await vi.importActual<typeof import("$lib/server/core/user-db")>("$lib/server/core/user-db")
	const handle = real.createUserStateDb(":memory:")
	return {
		createUserStateDb: real.createUserStateDb,
		db: handle.db,
		stmts: handle.stmts,
		getUserStateHandle: () => handle,
	}
})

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

const { POST: protect, DELETE: makePublic } = await import("./route")
const { POST: unlock, DELETE: lock } = await import("../unlock/route")
const { GET: messages } = await import("../messages/route")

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
		const protectedSession = (await protectedResponse.json()) as { name: string; private: boolean; locked: boolean }
		expect(protectedSession).toMatchObject({ private: true, locked: true })
		expect(protectedSession.name).toMatch(/^[a-f0-9]{64}$/)
		expect((files.session(SESSION_ID) as { meta: string }).meta).not.toContain("route password")
		expect(() => messages(event("GET"))).toThrow(expect.objectContaining({ status: 423 }))
		await expect(unlock(event("POST", { password: "wrong" }))).rejects.toMatchObject({ status: 401 })

		const unlockedResponse = await unlock(event("POST", { password: "route password" }))
		await expect(unlockedResponse.json()).resolves.toMatchObject({ name: "Private route test", locked: false })
		expect(messages(event("GET"))).toBeInstanceOf(Response)

		const lockedResponse = await lock(event("DELETE"))
		await expect(lockedResponse.json()).resolves.toMatchObject({ private: true, locked: true })
		expect(() => makePublic(event("DELETE"))).toThrow(expect.objectContaining({ status: 423 }))

		await unlock(event("POST", { password: "route password" }))
		const publicResponse = await makePublic(event("DELETE"))
		await expect(publicResponse.json()).resolves.toMatchObject({ private: false, locked: false })
	})
})

import { afterEach, describe, expect, it, vi } from "vitest"
import { textContent } from "$lib/types/chat"
import { sessionStore } from "./session"

describe("sessionStore", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
		vi.restoreAllMocks()
	})

	it("encodes session ids in path segments", async () => {
		const fetchMock = vi.fn(async () => Response.json({ id: 1, created_at: 2 }))
		vi.stubGlobal("fetch", fetchMock)

		await sessionStore.loadMessages("folder/session")
		await sessionStore.appendMessage("folder/session", "user", textContent("hello"))
		await sessionStore.replaceMessages("folder/session", [{ role: "user", content: textContent("hello") }])
		await sessionStore.rename("folder/session", "renamed")
		await sessionStore.updateAgent("folder/session", null)
		await sessionStore.archive("folder/session", true)
		await sessionStore.remove("folder/session")

		const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit?]>
		expect(calls.map(([url]) => url)).toEqual([
			"/api/sessions/folder%2Fsession/messages",
			"/api/sessions/folder%2Fsession/messages",
			"/api/sessions/folder%2Fsession/messages",
			"/api/sessions/folder%2Fsession",
			"/api/sessions/folder%2Fsession",
			"/api/sessions/folder%2Fsession",
			"/api/sessions/folder%2Fsession",
		])
	})
})

import { afterEach, describe, expect, it, vi } from "vitest"
import { textContent } from "$lib/types/chat"
import { sessionStore, type SessionStore } from "./session"

describe("sessionStore", () => {
	afterEach(() => {
		sessionStore.update(() => ({ sessions: [], activeId: null, archived: false }))
		vi.unstubAllGlobals()
		vi.restoreAllMocks()
	})

	function getSnapshot(): SessionStore {
		let snapshot: SessionStore | undefined
		const unsubscribe = sessionStore.subscribe((state) => {
			snapshot = state
		})
		unsubscribe()
		if (!snapshot) throw new Error("session store did not publish a snapshot")
		return snapshot
	}

	it("encodes session ids in path segments", async () => {
		const fetchMock = vi.fn(async () => Response.json({ id: 1, created_at: 2 }))
		vi.stubGlobal("fetch", fetchMock)

		await sessionStore.loadMessages("folder/session")
		await sessionStore.appendMessage("folder/session", "user", textContent("hello"))
		await sessionStore.replaceMessages("folder/session", [{ role: "user", content: textContent("hello") }])
		await sessionStore.clearMessages("folder/session")
		await sessionStore.rename("folder/session", "renamed")
		await sessionStore.updateAgent("folder/session", null)
		await sessionStore.archive("folder/session", true)
		await sessionStore.remove("folder/session")

		const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit?]>
		expect(calls.map(([url]) => url)).toEqual([
			"/api/sessions/folder%2Fsession/messages",
			"/api/sessions/folder%2Fsession/messages",
			"/api/sessions/folder%2Fsession/messages",
			"/api/sessions/folder%2Fsession/messages",
			"/api/sessions/folder%2Fsession",
			"/api/sessions/folder%2Fsession",
			"/api/sessions/folder%2Fsession",
			"/api/sessions/folder%2Fsession",
		])
	})

	it("throws when replacing messages fails", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })))

		await expect(sessionStore.replaceMessages("session-1", [])).rejects.toThrow(
			"Failed to replace messages for session session-1: nope",
		)
	})

	it("throws when deleting messages fails", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })))

		await expect(sessionStore.clearMessages("session-1")).rejects.toThrow(
			"Failed to delete messages for session session-1: nope",
		)
	})

	it("uses the saved session returned by the rename endpoint", async () => {
		sessionStore.update(() => ({
			sessions: [{
				id: "session-1",
				name: "Old name",
				created_at: 1000,
				updated_at: 1000,
				agent_id: null,
				latest_message: null,
			}],
			activeId: "session-1",
			archived: false,
		}))

		vi.stubGlobal("fetch", vi.fn(async () => Response.json({
			id: "session-1",
			name: "Saved name",
			created_at: 1000,
			updated_at: 2000,
			agent_id: "magi",
			latest_message: "latest",
		})))

		await sessionStore.rename("session-1", "Unsaved local name")

		expect(getSnapshot().sessions[0]).toMatchObject({
			id: "session-1",
			name: "Saved name",
			updated_at: 2000,
			agent_id: "magi",
			latest_message: "latest",
		})
	})
})

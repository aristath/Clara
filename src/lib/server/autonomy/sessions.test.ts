import { testChatFiles, fixtureVisibleSessions, fixtureSession, fixtureSessionChange } from "../chat/file-test-support"
import { describe, expect, it } from "vitest"
import { autonomySessionId, ensureAutonomySession } from "./sessions"

describe("autonomy sessions", () => {
	it("creates one hidden generic session and reuses it", () => {
		const handle = testChatFiles()

		const first = ensureAutonomySession("generic", "user-1", 100, handle)
		const second = ensureAutonomySession("generic", "user-1", 200, handle)

		expect(first).toBe("system_autonomy_generic")
		expect(second).toBe(first)
		expect(fixtureVisibleSessions(handle)).toEqual([])
		const row = handle.session(first) as { meta: string }
		expect(JSON.parse(row.meta)).toEqual({
			system: { kind: "autonomy", autonomyKind: "generic", ownerUserId: "clara" },
		})
	})

	it("creates one hidden durable session for a user", () => {
		const handle = testChatFiles()

		const sessionId = ensureAutonomySession("user", "User-2", 100, handle)
		expect(sessionId).toBe(autonomySessionId("user", "user-2"))
		expect(handle.session(sessionId)).toMatchObject({ name: "User autonomy" })
		expect(fixtureVisibleSessions(handle)).toEqual([])
	})

	it("refuses to adopt a user-created session that occupies a reserved id", () => {
		const handle = testChatFiles()

		const sessionId = autonomySessionId("user", "user-1")
		fixtureSession(handle, sessionId, "Ordinary chat", 1, 1, null)
		expect(() => ensureAutonomySession("user", "user-1", 2, handle)).toThrow("already in use")
	})

	it("refuses to reuse a reserved session owned by a different principal", () => {
		const handle = testChatFiles()

		const sessionId = autonomySessionId("generic", "user-1")
		fixtureSession(handle, sessionId, "Wrong autonomy owner", 1, 1, null)
		fixtureSessionChange(handle, sessionId, {
			meta: JSON.parse(
				JSON.stringify({ system: { kind: "autonomy", autonomyKind: "generic", ownerUserId: "user-1" } }),
			),
			updated_at: 1,
		})
		expect(() => ensureAutonomySession("generic", "clara", 2, handle)).toThrow("incompatible metadata")
	})

	it("refuses to reuse a reserved session with a different autonomy kind", () => {
		const handle = testChatFiles()

		const sessionId = autonomySessionId("user", "user-1")
		fixtureSession(handle, sessionId, "Wrong autonomy kind", 1, 1, null)
		fixtureSessionChange(handle, sessionId, {
			meta: JSON.parse(
				JSON.stringify({ system: { kind: "autonomy", autonomyKind: "generic", ownerUserId: "user-1" } }),
			),
			updated_at: 1,
		})
		expect(() => ensureAutonomySession("user", "user-1", 2, handle)).toThrow("incompatible metadata")
	})
})

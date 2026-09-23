import { describe, expect, it } from "vitest"
import { createSessionsDb } from "../core/user-db"
import { autonomySessionId, ensureAutonomySession } from "./sessions"

describe("autonomy sessions", () => {
	it("creates one hidden generic session and reuses it", () => {
		const handle = createSessionsDb(":memory:")
		try {
			const first = ensureAutonomySession("generic", "ari", 100, handle)
			const second = ensureAutonomySession("generic", "ari", 200, handle)

			expect(first).toBe("system_autonomy_generic")
			expect(second).toBe(first)
			expect(handle.stmts.listSessions.all()).toEqual([])
			const row = handle.stmts.getSession.get(first) as { meta: string }
			expect(JSON.parse(row.meta)).toEqual({
				system: { kind: "autonomy", autonomyKind: "generic", ownerUserId: "clara" },
			})
		} finally {
			handle.db.close()
		}
	})

	it("creates one hidden durable session for a user", () => {
		const handle = createSessionsDb(":memory:")
		try {
			const sessionId = ensureAutonomySession("user", "Dafni", 100, handle)
			expect(sessionId).toBe(autonomySessionId("user", "dafni"))
			expect(handle.stmts.getSession.get(sessionId)).toMatchObject({ name: "User autonomy" })
			expect(handle.stmts.listSessions.all()).toEqual([])
		} finally {
			handle.db.close()
		}
	})

	it("refuses to adopt a user-created session that occupies a reserved id", () => {
		const handle = createSessionsDb(":memory:")
		try {
			const sessionId = autonomySessionId("user", "ari")
			handle.stmts.insertSession.run(sessionId, "Ordinary chat", 1, 1, null)
			expect(() => ensureAutonomySession("user", "ari", 2, handle)).toThrow("already in use")
		} finally {
			handle.db.close()
		}
	})

	it("refuses to reuse a reserved session owned by a different principal", () => {
		const handle = createSessionsDb(":memory:")
		try {
			const sessionId = autonomySessionId("generic", "ari")
			handle.stmts.insertSession.run(sessionId, "Wrong autonomy owner", 1, 1, null)
			handle.stmts.updateSessionMeta.run(
				JSON.stringify({ system: { kind: "autonomy", autonomyKind: "generic", ownerUserId: "ari" } }),
				1,
				sessionId,
			)
			expect(() => ensureAutonomySession("generic", "clara", 2, handle)).toThrow("incompatible metadata")
		} finally {
			handle.db.close()
		}
	})

	it("refuses to reuse a reserved session with a different autonomy kind", () => {
		const handle = createSessionsDb(":memory:")
		try {
			const sessionId = autonomySessionId("user", "ari")
			handle.stmts.insertSession.run(sessionId, "Wrong autonomy kind", 1, 1, null)
			handle.stmts.updateSessionMeta.run(
				JSON.stringify({ system: { kind: "autonomy", autonomyKind: "generic", ownerUserId: "ari" } }),
				1,
				sessionId,
			)
			expect(() => ensureAutonomySession("user", "ari", 2, handle)).toThrow("incompatible metadata")
		} finally {
			handle.db.close()
		}
	})
})

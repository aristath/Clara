import { describe, expect, it } from "vitest"
import { createSessionsDb } from "../core/user-db"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "../notifications/constants"
import { lockSession, makeSessionPublic, markSessionPrivate, publicSessionPrivacy, unlockSession } from "./privacy"

describe("chat privacy", () => {
	it("does not apply normal chat privacy operations to the system notification log", () => {
		const handle = createSessionsDb(":memory:")
		handle.stmts.insertSession.run(SYSTEM_NOTIFICATIONS_SESSION_ID, SYSTEM_NOTIFICATIONS_SESSION_ID, 1, 1, null)

		expect(markSessionPrivate(SYSTEM_NOTIFICATIONS_SESSION_ID, "password", handle)).toBe(false)
		expect(makeSessionPublic(SYSTEM_NOTIFICATIONS_SESSION_ID, handle)).toBe(false)
		expect(unlockSession(SYSTEM_NOTIFICATIONS_SESSION_ID, "password", handle)).toBe("not_found")
		expect(handle.stmts.getSession.get(SYSTEM_NOTIFICATIONS_SESSION_ID)).toMatchObject({ meta: "{}" })
		handle.db.close()
	})

	it("stores a password verifier in metadata and masks the title until unlock", () => {
		const handle = createSessionsDb(":memory:")
		handle.stmts.insertSession.run("private-1", "Athens plans", 1, 1, null)

		expect(markSessionPrivate("private-1", "correct horse", handle)).toBe(true)
		const locked = handle.stmts.getSession.get("private-1") as { id: string; name: string; meta: string }
		const metadata = JSON.parse(locked.meta) as Record<string, unknown>
		expect(locked.meta).not.toContain("correct horse")
		expect(metadata).toMatchObject({ privacy: { private: true, password: { algorithm: "scrypt" } } })
		expect(publicSessionPrivacy(locked)).toMatchObject({ private: true, locked: true })
		expect(publicSessionPrivacy(locked).name).toMatch(/^[a-f0-9]{64}$/)
		expect(publicSessionPrivacy(locked).name).not.toBe(locked.name)

		expect(unlockSession("private-1", "wrong", handle)).toBe("invalid")
		expect(unlockSession("private-1", "correct horse", handle)).toBe("ok")
		expect(publicSessionPrivacy(locked)).toEqual({ private: true, locked: false, name: "Athens plans" })

		expect(makeSessionPublic("private-1", handle)).toBe(true)
		const publicRow = handle.stmts.getSession.get("private-1") as { id: string; name: string; meta: string }
		expect(publicSessionPrivacy(publicRow)).toEqual({ private: false, locked: false, name: "Athens plans" })
		lockSession("private-1")
	})
})

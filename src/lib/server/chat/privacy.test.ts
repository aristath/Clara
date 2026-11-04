import { testChatFiles, fixtureSession } from "./file-test-support"
import { describe, expect, it } from "vitest"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "../notifications/constants"
import {
	lockSession,
	makeSessionPublic,
	markSessionPrivate,
	publicSessionPrivacy,
	sessionIsLocked,
	unlockSession,
} from "./privacy"

describe("chat privacy", () => {
	it("does not apply normal chat privacy operations to the system notification log", () => {
		const handle = testChatFiles()
		fixtureSession(handle, SYSTEM_NOTIFICATIONS_SESSION_ID, SYSTEM_NOTIFICATIONS_SESSION_ID, 1, 1, null)

		expect(markSessionPrivate(SYSTEM_NOTIFICATIONS_SESSION_ID, "password", handle)).toBe(false)
		expect(makeSessionPublic(SYSTEM_NOTIFICATIONS_SESSION_ID, handle)).toBe(false)
		expect(unlockSession(SYSTEM_NOTIFICATIONS_SESSION_ID, "password", handle)).toBe("not_found")
		expect(handle.session(SYSTEM_NOTIFICATIONS_SESSION_ID)).toMatchObject({ meta: "{}" })
	})

	it("stores a password verifier in metadata and masks the title until unlock", () => {
		const handle = testChatFiles()
		fixtureSession(handle, "private-1", "Athens plans", 1, 1, null)

		expect(markSessionPrivate("private-1", "correct horse", handle)).toBe(true)
		const locked = handle.session("private-1") as { id: string; name: string; meta: string }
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
		const publicRow = handle.session("private-1") as { id: string; name: string; meta: string }
		expect(publicSessionPrivacy(publicRow)).toEqual({ private: false, locked: false, name: "Athens plans" })
		lockSession("private-1")
	})
})

it("applies a private parent conversation's lock to its worker history", () => {
	const files = testChatFiles()
	fixtureSession(files, "parent")
	fixtureSession(files, "worker")
	files.update("worker", (chat) => {
		chat.metadata.meta = {
			system: { kind: "worker", jobId: "job", ownerUserId: files.userId, parentSessionId: "parent" },
		}
	})
	markSessionPrivate("parent", "test-password", files)
	expect(sessionIsLocked(files.session("worker")!, files.userId, files)).toBe(true)
	expect(unlockSession("parent", "test-password", files)).toBe("ok")
	expect(sessionIsLocked(files.session("worker")!, files.userId, files)).toBe(false)
	lockSession("parent", files)
})

it("retains malformed-verifier errors without changing the protected record or granting access", () => {
	const files = testChatFiles()
	fixtureSession(files, "broken-verifier")
	markSessionPrivate("broken-verifier", "known", files)
	files.update("broken-verifier", (chat) => {
		;(chat.metadata.meta.privacy as { password: unknown }).password = null
	})
	expect(() => unlockSession("broken-verifier", "known", files)).toThrow(TypeError)
	expect(publicSessionPrivacy(files.session("broken-verifier")!).locked).toBe(true)
})

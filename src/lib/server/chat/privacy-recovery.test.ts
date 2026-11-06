import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { restartTestCoreOwner } from "../../../server/test-core-owner"
import { readFileSync, writeFileSync, renameSync, mkdirSync, rmSync, existsSync } from "node:fs"
const fault = vi.hoisted(() => ({ mode: "", remaining: 0, plans: [] as string[], blocked: false, confirmed: 0 }))
vi.mock("./conversation-engine.ts", async (original) => {
	const actual = await original<typeof import("./conversation-engine.ts")>()
	const wrapped = <T>(input: Record<string, unknown>): T => {
		if (input.action === "mutation" && input.command === "privacy") {
			fault.plans.push(JSON.stringify(input.plan))
			if (fault.blocked) return { error: "fixture owner unavailable", storage: true } as T
			if (fault.remaining > 0) {
				fault.remaining--
				if (fault.mode === "pre") return { error: "fixture storage unavailable", storage: true } as T
				if (fault.mode === "delete") {
					const deleted = actual.conversationQuery<{ guard: unknown }>({ ...input, command: "delete" })
					return actual.conversationQuery<T>({ ...input, guard: deleted.guard })
				}
				if (fault.mode === "missing") {
					renameSync(files.path("chat"), files.path("chat") + ".held")
					return actual.conversationQuery<T>(input)
				}
				if (fault.mode === "before") {
					fault.blocked = true
					return { error: "fixture owner unavailable", storage: true } as T
				}
				const result = actual.conversationQuery<T>(input)
				if (fault.mode === "lost") {
					fault.blocked = true
					return { ...result, error: "fixture publication reply lost", storage: true }
				}
				return { ...result, error: "fixture flush unavailable", storage: true, retry: fault.mode === "flush" }
			}
		}
		const result = actual.conversationQuery<T>(input)
		if (input.action === "mutation" && input.command === "privacy" && !(result as { error?: string }).error)
			fault.confirmed++
		return result
	}
	return { ...actual, conversationQuery: Object.assign(wrapped, { async: actual.conversationQuery.async }) }
})
import { fixtureSession, testChatFiles } from "./file-test-support"
import type { FileChatStore } from "./file-store"
import {
	markSessionPrivate,
	makeSessionPublic,
	unlockSession,
	lockSession,
	publicSessionPrivacy,
	sessionIsLocked,
} from "./privacy"
import { subscribeSessionChanges } from "../audio/session-changes"
let files: FileChatStore
const row = () => files.session("chat")!
const locked = () => publicSessionPrivacy(row()).locked
const revision = () => files.read("chat")!.metadata.revision!
beforeEach(() => {
	fault.mode = ""
	fault.blocked = false
	fault.confirmed = 0
	fault.remaining = 0
	fault.plans = []
	files = testChatFiles()
	fixtureSession(files, "chat", "Private fixture")
	lockSession("chat", files, false)
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
})
afterEach(() => {
	vi.restoreAllMocks()
	lockSession("chat", files, false)
})
it("retains per-user unlocks through actual Go owner replacement and explicit locks", async () => {
	markSessionPrivate("chat", "known", files)
	expect(locked()).toBe(true)
	expect(unlockSession("chat", "known", files)).toBe("ok")
	const snapshot = row()
	await restartTestCoreOwner()
	expect(publicSessionPrivacy(snapshot).locked).toBe(false)
	expect(sessionIsLocked(row(), "another-user", files)).toBe(true)
	lockSession("chat", files)
	await restartTestCoreOwner()
	expect(publicSessionPrivacy(snapshot).locked).toBe(true)
	expect(unlockSession("chat", "known", files)).toBe("ok")
	expect(makeSessionPublic("chat", files)).toBe(true)
})
for (const mode of ["before", "lost", "flush"]) {
	it(`reconciles ${mode} publication loss with one fixed verifier and revision`, async () => {
		const initial = revision()
		fault.mode = mode
		fault.remaining = 1
		if (mode === "flush") expect(markSessionPrivate("chat", "known", files)).toBe(true)
		else {
			expect(() => markSessionPrivate("chat", "known", files)).toThrow()
			await restartTestCoreOwner()
			fault.blocked = false
			await vi.waitFor(() => expect(fault.confirmed).toBeGreaterThan(0))
			expect(publicSessionPrivacy(row()).private).toBe(true)
		}
		expect(revision()).toBe(initial + 1)
		expect(fault.plans.length).toBeGreaterThanOrEqual(2)
		expect(new Set(fault.plans).size).toBe(1)
		expect(unlockSession("chat", "known", files)).toBe("ok")
		const before = revision(),
			confirmed = fault.confirmed
		fault.mode = mode
		fault.remaining = 1
		if (mode === "flush") expect(makeSessionPublic("chat", files)).toBe(true)
		else {
			expect(() => makeSessionPublic("chat", files)).toThrow()
			await restartTestCoreOwner()
			fault.blocked = false
			await vi.waitFor(() => expect(fault.confirmed).toBeGreaterThan(confirmed))
			expect(publicSessionPrivacy(row()).private).toBe(false)
		}
		expect(revision()).toBe(before + 1)
	})
}
it("publishes subscriber changes only after the foreground unlock grant is applied", async () => {
	markSessionPrivate("chat", "known", files)
	await Promise.resolve()
	const observed: boolean[] = []
	const stop = subscribeSessionChanges(() => observed.push(locked()))
	try {
		unlockSession("chat", "known", files)
		await Promise.resolve()
		lockSession("chat", files)
		await Promise.resolve()
	} finally {
		stop()
	}
	expect(observed).toEqual([false, true])
})
it("retains a prepared verifier through failed writes and locks only its own completed operation", async () => {
	const initial = revision()
	fault.mode = "pre"
	fault.remaining = 2
	expect(() => markSessionPrivate("chat", "known", files)).toThrow("fixture storage")
	const plan = fault.plans[0]
	await vi.waitFor(() => expect(locked()).toBe(true))
	expect(fault.plans.every((value) => value === plan)).toBe(true)
	expect(revision()).toBe(initial + 1)
	expect(unlockSession("chat", "known", files)).toBe("ok")
})
it("never grants access from a failed unlock that later finishes in the background", async () => {
	markSessionPrivate("chat", "known", files)
	const before = revision()
	fault.mode = "pre"
	fault.remaining = 2
	expect(() => unlockSession("chat", "known", files)).toThrow("fixture storage")
	expect(locked()).toBe(true)
	await vi.waitFor(() => expect(revision()).toBe(before + 1))
	expect(locked()).toBe(true)
	expect(unlockSession("chat", "known", files)).toBe("ok")
})
it("does not revoke a newer accepted unlock when an older private publication is confirmed", async () => {
	fault.mode = "post"
	fault.remaining = 2
	expect(() => markSessionPrivate("chat", "known", files)).toThrow("fixture flush")
	expect(unlockSession("chat", "known", files)).toBe("ok")
	const before = revision()
	await new Promise((resolve) => setTimeout(resolve, 350))
	expect(locked()).toBe(false)
	expect(revision()).toBe(before)
})
it("does not reapply a superseded privacy change over newer metadata", async () => {
	fault.mode = "pre"
	fault.remaining = 2
	expect(() => markSessionPrivate("chat", "old password", files)).toThrow("fixture storage")
	expect(makeSessionPublic("chat", files)).toBe(true)
	files.update("chat", (chat) => {
		chat.metadata.name = "Newer title"
		chat.metadata.meta.custom = "Keep me"
	})
	const before = readFileSync(files.path("chat"), "utf8")
	await new Promise((resolve) => setTimeout(resolve, 350))
	expect(readFileSync(files.path("chat"), "utf8")).toBe(before)
	expect(publicSessionPrivacy(row())).toEqual({ private: false, locked: false, name: "Newer title" })
})
it("preserves damaged privacy records and keeps healthy chats usable", () => {
	markSessionPrivate("chat", "known", files)
	const path = files.path("chat"),
		bytes = readFileSync(path)
	writeFileSync(path, "damaged")
	expect(() => unlockSession("chat", "known", files)).toThrow()
	expect(readFileSync(path, "utf8")).toBe("damaged")
	fixtureSession(files, "healthy")
	expect(publicSessionPrivacy(files.session("healthy")!).private).toBe(false)
	writeFileSync(path, bytes)
	expect(unlockSession("chat", "known", files)).toBe("ok")
})
it("does not adopt a replacement conversation directory during an outage", () => {
	markSessionPrivate("chat", "known", files)
	const dir = files.directory,
		held = dir + ".held"
	renameSync(dir, held)
	mkdirSync(dir)
	try {
		expect(() => unlockSession("chat", "known", files)).toThrow()
		expect(() => markSessionPrivate("chat", "new", files)).toThrow()
	} finally {
		rmSync(dir, { recursive: true })
		renameSync(held, dir)
	}
	expect(unlockSession("chat", "known", files)).toBe("ok")
})

it("retains foreground header checks on damaged history without leaking a failed unlock grant", () => {
	markSessionPrivate("chat", "known", files)
	fixtureSession(files, "worker")
	files.update("worker", (chat) => {
		chat.metadata.meta.system = { kind: "worker", jobId: "job", ownerUserId: files.userId, parentSessionId: "chat" }
	})
	const path = files.path("chat"),
		good = readFileSync(path, "utf8"),
		damage = "\n<!-- clara:message -->\nbroken\n"
	writeFileSync(path, good + damage)
	expect(unlockSession("chat", "wrong", files)).toBe("invalid")
	expect(() => markSessionPrivate("chat", "blocked", files)).toThrow("Session is locked")
	expect(() => unlockSession("chat", "known", files)).toThrow(expect.objectContaining({ status: 422 }))
	expect(sessionIsLocked(files.session("worker")!, files.userId, files)).toBe(true)
	expect(locked()).toBe(true)
	expect(readFileSync(path, "utf8")).toBe(good + damage)
	writeFileSync(path, good)
	expect(unlockSession("chat", "known", files)).toBe("ok")
	const after = readFileSync(path, "utf8")
	writeFileSync(path, after + damage)
	expect(sessionIsLocked(files.session("worker")!, files.userId, files)).toBe(false)
	writeFileSync(path, after)
})

it("does not overwrite a newer password with an older retained private update", async () => {
	fault.mode = "pre"
	fault.remaining = 2
	expect(() => markSessionPrivate("chat", "old password", files)).toThrow("fixture storage")
	expect(markSessionPrivate("chat", "new password", files)).toBe(true)
	const after = readFileSync(files.path("chat"), "utf8")
	await new Promise((resolve) => setTimeout(resolve, 350))
	expect(readFileSync(files.path("chat"), "utf8")).toBe(after)
	expect(unlockSession("chat", "old password", files)).toBe("invalid")
	expect(unlockSession("chat", "new password", files)).toBe("ok")
})
it("does not recreate a conversation deleted after privacy preparation", () => {
	fault.mode = "delete"
	fault.remaining = 1
	expect(markSessionPrivate("chat", "known", files)).toBe(false)
	expect(files.session("chat")).toBeNull()
})
it("retains its exact privacy update while a known file is unavailable and resumes after restoration", async () => {
	const path = files.path("chat"),
		before = revision()
	fault.mode = "missing"
	fault.remaining = 1
	try {
		expect(() => markSessionPrivate("chat", "known", files)).toThrow("restore")
		expect(existsSync(path)).toBe(false)
	} finally {
		renameSync(path + ".held", path)
	}
	await vi.waitFor(() => expect(locked()).toBe(true))
	expect(revision()).toBe(before + 1)
	expect(new Set(fault.plans).size).toBe(1)
	expect(unlockSession("chat", "known", files)).toBe("ok")
})

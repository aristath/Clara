import runtime from "../core/runtime-config"
import { parseAutonomySessionMetadata } from "../chat/internal-sessions"
import {
	testChatFiles,
	fixtureVisibleSessions,
	fixtureSession,
	fixtureSessionChange,
	fixtureMessage,
} from "../chat/file-test-support"
import { describe, expect, it } from "vitest"
import { autonomySessionId, currentAutonomySessionId, ensureAutonomySession } from "./sessions.test-support"
import { searchPreviousChats } from "../chat/search"
import type { Settings } from "$lib/types/settings"

const LONG_AUTONOMY_REST_MS = 5 * 60 * 60 * 1000
const TOPIC_AUTONOMY_MAX_AGE_MS = runtime.autonomy.topicArchiveDays * 24 * 60 * 60 * 1000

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

	it.each([0, 20 * 60_000, LONG_AUTONOMY_REST_MS])("preserves the active thread after %i ms of rest", (rest) => {
		const handle = testChatFiles()
		const id = ensureAutonomySession("generic", "clara", 100, handle)
		fixtureMessage(handle, id, "assistant", "An unfinished thought", 150)
		expect(ensureAutonomySession("generic", "clara", 200 + rest, handle, 200)).toBe(id)
		expect(handle.messages(id)).toHaveLength(1)
		expect(handle.session(id)?.archived_at).toBeNull()
	})

	it("archives after more than five hours of actual rest and starts empty, without a handover", async () => {
		const handle = testChatFiles()
		const old = ensureAutonomySession("generic", "clara", 100, handle)
		fixtureMessage(handle, old, "assistant", "An exploration of paperfolding", 150)
		handle.update(old, (chat) => {
			chat.metadata.meta.advanced_tools_enabled = true
		})
		const before = handle.messages(old)
		const wake = 200 + LONG_AUTONOMY_REST_MS + 1
		const fresh = ensureAutonomySession("generic", "clara", wake, handle, 200)

		expect(fresh).not.toBe(old)
		expect(handle.session(old)?.archived_at).toBe(Math.floor(wake / 1000) * 1000)
		expect(handle.messages(old)).toEqual(before)
		expect(handle.messages(fresh)).toEqual([])
		expect(JSON.parse(handle.session(fresh)!.meta)).toEqual({
			system: { kind: "autonomy", autonomyKind: "generic", ownerUserId: "clara" },
		})
		expect(currentAutonomySessionId("generic", "clara", handle)).toBe(fresh)
		// A failed inference/startup retry must not archive the fresh empty conversation again.
		expect(ensureAutonomySession("generic", "clara", wake + 1, handle, 200)).toBe(fresh)
		expect(fixtureVisibleSessions(handle)).toEqual([])
		expect(await searchPreviousChats({} as Settings, "paperfolding", { files: handle })).toMatchObject([
			{ sessionId: old },
		])
	})

	it("does not confuse an unknown previous rest or user-reminder inactivity with a long generic rest", () => {
		const handle = testChatFiles()
		const generic = ensureAutonomySession("generic", "clara", 100, handle)
		const user = ensureAutonomySession("user", "user-1", 100, handle)
		expect(ensureAutonomySession("generic", "clara", LONG_AUTONOMY_REST_MS + 300, handle, null)).toBe(generic)
		expect(ensureAutonomySession("user", "user-1", LONG_AUTONOMY_REST_MS + 300, handle, 200)).toBe(user)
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

it("keeps topic histories separate from general autonomy and survives long rests", () => {
	const handle = testChatFiles()
	const generic = ensureAutonomySession("generic", "clara", 100, handle)
	const garden = ensureAutonomySession("generic", "clara", 100, handle, undefined, "garden.md")
	const news = ensureAutonomySession("generic", "clara", 100, handle, undefined, "news.md")
	expect(new Set([generic, garden, news]).size).toBe(3)
	fixtureMessage(handle, garden, "assistant", "A question about the garden", 150)
	fixtureMessage(handle, news, "assistant", "A different exploration", 150)
	const resumed = ensureAutonomySession("generic", "clara", LONG_AUTONOMY_REST_MS + 1000, handle, 200, "garden.md")
	expect(resumed).toBe(garden)
	expect(handle.messages(garden)).toHaveLength(1)
	expect(handle.messages(news)).toHaveLength(1)
	expect(handle.session(garden)?.archived_at).toBeNull()
	expect(parseAutonomySessionMetadata(handle.session(garden)?.meta)?.system.topic).toBe("garden.md")
	expect(currentAutonomySessionId("generic", "clara", handle)).toBe(generic)
	expect(currentAutonomySessionId("generic", "clara", handle, "news.md")).toBe(news)
	expect(fixtureVisibleSessions(handle)).toEqual([])
})

it.each(["artist.md", "body.md", "garden.md", "memory.md", "world.md"])(
	"archives %s at the configured age and starts an empty conversation with a new age window",
	async (topic) => {
		const handle = testChatFiles()
		const created = Date.UTC(2026, 9, 30, 12)
		const old = ensureAutonomySession("generic", "clara", created, handle, undefined, topic)
		fixtureMessage(handle, old, "assistant", "An exploration of paperfolding", created + 1000)
		const history = handle.messages(old)
		const deadline = created + TOPIC_AUTONOMY_MAX_AGE_MS
		expect(ensureAutonomySession("generic", "clara", deadline - 1, handle, deadline - 60_000, topic)).toBe(old)
		const fresh = ensureAutonomySession("generic", "clara", deadline, handle, deadline - 60_000, topic)
		expect(fresh).not.toBe(old)
		expect(handle.session(old)?.archived_at).toBe(deadline)
		expect(handle.messages(old)).toEqual(history)
		expect(handle.messages(fresh)).toEqual([])
		expect(parseAutonomySessionMetadata(handle.session(fresh)?.meta)?.system.topic).toBe(topic)
		expect(currentAutonomySessionId("generic", "clara", handle, topic)).toBe(fresh)
		expect(ensureAutonomySession("generic", "clara", deadline + 1, handle, deadline - 60_000, topic)).toBe(fresh)
		expect(
			ensureAutonomySession(
				"generic",
				"clara",
				deadline + TOPIC_AUTONOMY_MAX_AGE_MS - 1,
				handle,
				deadline,
				topic,
			),
		).toBe(fresh)
		const next = ensureAutonomySession(
			"generic",
			"clara",
			deadline + TOPIC_AUTONOMY_MAX_AGE_MS,
			handle,
			deadline,
			topic,
		)
		expect(next).not.toBe(fresh)
		expect(handle.messages(next)).toEqual([])
		expect(await searchPreviousChats({} as Settings, "paperfolding", { files: handle })).toMatchObject([
			{ sessionId: old },
		])
	},
)

it("does not apply topic age rotation to general autonomy or user reminder chats", () => {
	const handle = testChatFiles()
	const created = Date.UTC(2026, 9, 30, 12)
	const generic = ensureAutonomySession("generic", "clara", created, handle)
	const user = ensureAutonomySession("user", "user-1", created, handle)
	const now = created + TOPIC_AUTONOMY_MAX_AGE_MS
	expect(ensureAutonomySession("generic", "clara", now, handle, now - 60_000)).toBe(generic)
	expect(ensureAutonomySession("user", "user-1", now, handle, created)).toBe(user)
})

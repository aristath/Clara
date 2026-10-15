import { createPhoneNotificationStore, type PhoneNotificationStore } from "../phone-notifications/persistence"
import { testAutomationStore as createAutomationStore } from "$lib/server/automations/test-support"
import { normalizeContent } from "@clara/shared"
import { readChatRecord, writeChatRecord } from "../chat/file-records"
import { saveAssetBuffer, deleteAsset } from "../chat/assets"
import { mediaCatalog } from "../chat/media-catalog"
import { FileChatStore } from "../chat/file-store"
import { chatStore } from "../chat/file-store"
import { identityDirectory, saveIdentity } from "../core/identity"
import { runWithUserContext } from "../core/users"
import { fixtureSession, fixtureMessage, fixtureSessionChange, fixtureRunRecord } from "../chat/file-test-support"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { canonicalSha256HexLoose } from "@clara/pipe"
import type { SyncCursors } from "@clara/pipe"
import { createUserStateDb, getUserStateHandle } from "$lib/server/core/user-db"
import { createAppStore } from "$lib/server/core/app-store/index"
import type { AppHandle } from "$lib/server/core/app-store/index"
import { createTodoStore } from "$lib/server/todos/store"
import type { TodoHandle } from "$lib/server/todos/store"
import { createEventStore } from "$lib/server/events/store"
import type { EventHandle } from "$lib/server/events/store"
import { computeUserSync, redactedSettings } from "$lib/server/sync/changelog"
import type { SyncStores } from "$lib/server/sync/changelog"
import type { Settings } from "$lib/types/settings"
import {
	createNotificationStore,
	type NotificationStore,
	acknowledgeMobileNotifications,
	enqueueMobileNotification,
} from "$lib/server/notifications/store"
import { queueUserNotification } from "$lib/server/notifications/system-channel"
import { upsertPhoneNotification } from "$lib/server/phone-notifications/store"
import {
	completePhoneNotificationCommand,
	queuePhoneNotificationCommand,
} from "$lib/server/phone-notifications/commands"
import { completePhoneDeviceCommand, queuePhoneDeviceCommand } from "$lib/server/phone-device/commands"
import { configurePhoneContext, upsertPhonePlace } from "$lib/server/phone-context/store"
import {} from "$lib/server/automations/store"
import { claimAutomationLocalExecution } from "$lib/server/automations/local-grants"
import { autonomySessionMetadata } from "$lib/server/chat/internal-sessions"

vi.mock("$lib/server/status/store", () => ({
	readClaraStatus: () => ({ text: "testing", updatedAt: 111 }),
}))

vi.mock("$lib/server/core/settings", () => ({
	loadSettings: () => ({
		defaultModel: "test-model",
		soulUpdate: { enabled: true },
		contextSize: 128_000,
		contextCompaction: { enabled: true, reservePercent: 25, keepRecentTokens: 16_000, summaryMaxTokens: 8_000 },
		workspace: "/tmp/ws",
		// Float settings must survive the digest (regression: the box's
		// memoryContext.minScore = 0.35 crashed the strict canonical form).
		memoryContext: { enabled: true, limit: 5, minScore: 0.35, maxChars: 1600, timeoutMs: 10000 },
		// Secret-looking fields must NEVER appear in the redacted projection:
		llmApiKey: "super-secret-key",
		mcpServers: [{ name: "secret-mcp", url: "http://localhost:9999" }],
	}),
}))

type UserDb = ReturnType<typeof getUserStateHandle>

/** The two wire delta shapes (SPEC §6) — typed here for the test assertions. */
interface LogDelta {
	kind: "log"
	added: Record<string, unknown>[]
	deleted: number[]
	cursor: { id: number; del: number; upd?: number }
}
interface StateDelta {
	kind: "state"
	version: string
	snapshot?: Record<string, unknown>[]
}
type Delta = LogDelta | StateDelta

interface SyncResponse {
	entities: Record<string, Delta>
	batchSha256: string
	truncated: boolean
}

let dir: string
let userDb: UserDb
let appDb: AppHandle
let todoDb: TodoHandle
let eventDb: EventHandle
let notifications: NotificationStore
let incoming: PhoneNotificationStore
let stores: SyncStores

function logDeltaOf(response: SyncResponse, entity: string): LogDelta {
	const delta = response.entities[entity]
	if (delta.kind !== "log") throw new Error(`${entity} is not a log entity`)
	return delta
}

function stateDeltaOf(response: SyncResponse, entity: string): StateDelta {
	const delta = response.entities[entity]
	if (delta.kind !== "state") throw new Error(`${entity} is not a state entity`)
	return delta
}

function resCursors(res: SyncResponse): SyncCursors {
	const out: Record<string, { id: number; del: number } | string> = {}
	for (const [entity, delta] of Object.entries(res.entities)) {
		out[entity] = delta.kind === "log" ? delta.cursor : delta.version
	}
	return out
}

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "clara-sync-test-"))
	userDb = createUserStateDb(join(dir, "user.sqlite"))
	appDb = createAppStore(join(dir, "app.sqlite"))
	todoDb = createTodoStore(join(dir, "todos.sqlite"))
	eventDb = createEventStore(join(dir, "events"))
	notifications = createNotificationStore(join(dir, "notifications"), { chats: chatStore() })
	incoming = createPhoneNotificationStore(join(dir, "phone-notifications"))
	stores = { phoneNotifications: incoming, userDb, appDb, todoDb, eventDb, notifications, chats: chatStore() }
})

afterAll(() => {
	rmSync(dir, { recursive: true, force: true })
})

function seedSession(id: string): void {
	fixtureSession(stores.chats, id, "Session " + id, 1, 1, null)
}

function seedMessage(sessionId: string, content: string): number {
	return fixtureMessage(stores.chats, sessionId, "user", content, Date.now())
}

describe("computeUserSync (file chat changelog — SPEC §6)", () => {
	it("omits unreadable todos instead of sending a partial snapshot that deletes phone data", async () => {
		const todoDb = createTodoStore(join(dir, "incomplete-todos"))
		const recoveryStores = { ...stores, todoDb }
		const item = todoDb.createItem({ title: "Phone must retain this" })
		const path = join(todoDb.files.root, `active/${item.id}.json`)
		const bytes = readFileSync(path)
		const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		const before = (await computeUserSync({}, 500, recoveryStores)) as unknown as SyncResponse
		try {
			writeFileSync(path, "damaged")
			writeFileSync(path + ".bak", "damaged")
			todoDb.close()
			const response = (await computeUserSync(resCursors(before), 500, recoveryStores)) as unknown as SyncResponse
			expect(response.entities).not.toHaveProperty("todos")
			expect(response.entities.events).toBeDefined()
			expect(response.entities.settings).toBeDefined()
			expect(response.batchSha256).toBe(await canonicalSha256HexLoose(response.entities))
			writeFileSync(path, bytes)
			writeFileSync(path + ".bak", bytes)
			const recovered = (await computeUserSync({}, 500, recoveryStores)) as unknown as SyncResponse
			expect(stateDeltaOf(recovered, "todos").snapshot).toContainEqual(
				expect.objectContaining({ id: item.id, title: item.title }),
			)
		} finally {
			writeFileSync(path, bytes)
			writeFileSync(path + ".bak", bytes)
			warning.mockRestore()
			todoDb.deleteItem(item.id)
		}
	})
	it("omits unreadable events and calendar links without deleting phone data, then resumes", async () => {
		const eventDb = createEventStore(join(dir, "incomplete-events"))
		const recoveryStores = { ...stores, eventDb }
		const item = eventDb.createItem({ title: "Keep on phone", at: { year: 2026, month: 10, day: 15 } })
		const path = join(eventDb.files.root, `items/0000/${item.id}.json`)
		const bytes = readFileSync(path)
		const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		try {
			const before = (await computeUserSync({}, 500, recoveryStores)) as unknown as SyncResponse
			writeFileSync(path, "broken")
			writeFileSync(path + ".bak", "broken")
			const response = (await computeUserSync(resCursors(before), 500, recoveryStores)) as unknown as SyncResponse
			expect(response.entities).not.toHaveProperty("events")
			expect(response.entities).not.toHaveProperty("calendarLinks")
			expect(response.entities.settings).toBeDefined()
			expect(response.batchSha256).toBe(await canonicalSha256HexLoose(response.entities))
			writeFileSync(path, bytes)
			writeFileSync(path + ".bak", bytes)
			const recovered = (await computeUserSync({}, 500, recoveryStores)) as unknown as SyncResponse
			expect(stateDeltaOf(recovered, "events").snapshot).toContainEqual(
				expect.objectContaining({ id: item.id, title: item.title }),
			)
		} finally {
			warning.mockRestore()
			eventDb.close()
		}
	})
	it("omits unreadable notifications while other entities sync, then resumes without losing acknowledgments", async () => {
		const queue = createNotificationStore(join(dir, "unreadable-notifications"))
		const recoveryStores = { ...stores, notifications: queue }
		const id = queue.enqueue({
			dedupeKey: "safe",
			kind: "chat",
			title: "Clara",
			body: "Keep me",
			destination: "CHAT",
		})
		queue.acknowledge("notification-other-phone", [id], 1000)
		const path = join(queue.files.root, `items/0000/${id}.json`)
		const bytes = readFileSync(path)
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		try {
			const before = (await computeUserSync(
				{},
				500,
				recoveryStores,
				"notification-recovery-phone",
			)) as unknown as SyncResponse
			writeFileSync(path, "broken")
			writeFileSync(path + ".bak", "broken")
			const partial = (await computeUserSync(
				resCursors(before),
				500,
				recoveryStores,
				"notification-recovery-phone",
			)) as unknown as SyncResponse
			expect(partial.entities).not.toHaveProperty("notifications")
			expect(partial.entities.settings).toBeDefined()
			expect(partial.batchSha256).toBe(await canonicalSha256HexLoose(partial.entities))
			writeFileSync(path, bytes)
			writeFileSync(path + ".bak", bytes)
			const recovered = (await computeUserSync(
				{},
				500,
				recoveryStores,
				"notification-recovery-phone",
			)) as unknown as SyncResponse
			expect(stateDeltaOf(recovered, "notifications").snapshot).toHaveLength(1)
			expect(queue.pending("notification-other-phone")).toEqual([])
		} finally {
			warn.mockRestore()
			queue.close()
		}
	})
	it("syncs file-backed asset creation, rename and deletion without a SQLite asset table", async () => {
		await runWithUserContext("file-media-sync", async () => {
			const asset = await saveAssetBuffer(Buffer.from("document"), {
				filename: "Original.txt",
				mimeType: "text/plain",
			})
			const first = (await computeUserSync({}, 500, stores)) as unknown as SyncResponse
			expect(stateDeltaOf(first, "assets").snapshot).toContainEqual(
				expect.objectContaining({
					id: asset.id,
					filename: "Original.txt",
					storage_key: asset.id + ".txt",
					mime_type: "text/plain",
				}),
			)
			mediaCatalog().update(asset.id, { filename: "Renamed.txt" })
			const renamed = (await computeUserSync(resCursors(first), 500, stores)) as unknown as SyncResponse
			expect(stateDeltaOf(renamed, "assets").snapshot?.[0].filename).toBe("Renamed.txt")
			await deleteAsset(asset.id)
			const deleted = (await computeUserSync(resCursors(renamed), 500, stores)) as unknown as SyncResponse
			expect(stateDeltaOf(deleted, "assets").snapshot).toEqual([])
		})
	})
	it("keeps unrelated data syncing and preserves the phone's identity snapshot until damaged history is repaired", async () => {
		await runWithUserContext("sync-recovery", async () => {
			saveIdentity("soul", "readable soul", 0)
			saveIdentity("user", "readable user", 0)
			const before = (await computeUserSync({}, 500, stores)) as unknown as SyncResponse
			const path = join(identityDirectory("user"), "000001.md")
			const bytes = readFileSync(path)
			const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
			seedSession("identity-recovery")
			seedMessage("identity-recovery", "still arriving")
			try {
				writeFileSync(path, "damaged")
				const cursors = resCursors(before)
				for (let retry = 0; retry < 2; retry++) {
					const response = (await computeUserSync(cursors, 500, stores)) as unknown as SyncResponse
					expect(response.entities).not.toHaveProperty("identity")
					expect(
						logDeltaOf(response, "messages").added.some(
							(row) => row.content === JSON.stringify(normalizeContent("still arriving")),
						),
					).toBe(true)
					for (const entity of ["todos", "events", "settings", "status"])
						expect(response.entities[entity]).toBeDefined()
					expect(response.batchSha256).toBe(await canonicalSha256HexLoose(response.entities))
				}
				writeFileSync(path, bytes)
				const recovered = (await computeUserSync(cursors, 500, stores)) as unknown as SyncResponse
				expect(stateDeltaOf(recovered, "identity").version).toBe(stateDeltaOf(before, "identity").version)
				const newPhone = (await computeUserSync({}, 500, stores)) as unknown as SyncResponse
				expect(
					stateDeltaOf(newPhone, "identity")
						.snapshot?.map((row) => row.content)
						.sort(),
				).toEqual(["readable soul", "readable user"])
			} finally {
				writeFileSync(path, bytes)
				warning.mockRestore()
				stores.chats.delete("identity-recovery")
			}
		})
	})
	it("keeps worker sessions, messages and run records out of phone sync", async () => {
		const sessionId = "system_worker_test"
		try {
			seedSession(sessionId)
			fixtureSessionChange(stores.chats, sessionId, {
				meta: JSON.parse(JSON.stringify({ system: { kind: "worker", jobId: "job", ownerUserId: "user-1" } })),
				updated_at: Date.now(),
			})
			seedMessage(sessionId, "worker transcript")
			fixtureRunRecord(stores.chats, "worker-run", "Worker", sessionId, "done", Date.now(), Date.now())
			const response = (await computeUserSync({}, 500, stores, "worker-hidden-phone")) as unknown as SyncResponse
			expect(stateDeltaOf(response, "sessions").snapshot?.some((row) => row.id === sessionId)).toBe(false)
			expect(logDeltaOf(response, "messages").added.some((row) => row.session_id === sessionId)).toBe(false)
			expect(logDeltaOf(response, "runs").added.some((row) => row.id === "worker-run")).toBe(false)
		} finally {
			rmSync(join(stores.chats.directory, ".runs", "worker-run.json"), { force: true })
			stores.chats.delete(sessionId)
		}
	})
	it("does not sync internal autonomy sessions or their transcript", async () => {
		const sessionId = "system_autonomy_generic_test"
		try {
			seedSession(sessionId)
			fixtureSessionChange(stores.chats, sessionId, {
				meta: JSON.parse(JSON.stringify(autonomySessionMetadata("generic", "clara"))),
				updated_at: Date.now(),
			})
			seedMessage(sessionId, "hidden autonomy transcript")
			fixtureRunRecord(
				stores.chats,
				"hidden-autonomy-run",
				"Scheduled chat",
				sessionId,
				"done",
				Date.now(),
				Date.now(),
			)

			const response = (await computeUserSync(
				{},
				500,
				stores,
				"autonomy-hidden-phone",
			)) as unknown as SyncResponse

			expect(stateDeltaOf(response, "sessions").snapshot).not.toEqual(
				expect.arrayContaining([expect.objectContaining({ id: sessionId })]),
			)
			expect(logDeltaOf(response, "messages").added).not.toEqual(
				expect.arrayContaining([expect.objectContaining({ session_id: sessionId })]),
			)
			expect(logDeltaOf(response, "runs").added).not.toEqual(
				expect.arrayContaining([expect.objectContaining({ id: "hidden-autonomy-run" })]),
			)
		} finally {
			rmSync(join(stores.chats.directory, ".runs", "hidden-autonomy-run.json"), { force: true })
			stores.chats.delete(sessionId)
		}
	})

	it("does not sync the system notification session or its log messages", async () => {
		let notificationId: number | undefined
		try {
			seedSession("visible-session")
			seedMessage("visible-session", "visible message")
			notificationId = queueUserNotification(
				{ message: "hidden notification log", now: Date.now() },
				notifications,
			).notificationId

			const response = (await computeUserSync({}, 500, stores, "system-log-phone")) as unknown as SyncResponse

			expect(stateDeltaOf(response, "sessions").snapshot).toEqual(
				expect.arrayContaining([expect.objectContaining({ id: "visible-session" })]),
			)
			expect(stateDeltaOf(response, "sessions").snapshot).not.toEqual(
				expect.arrayContaining([expect.objectContaining({ id: "system_notifications" })]),
			)
			expect(logDeltaOf(response, "messages").added).toEqual(
				expect.arrayContaining([expect.objectContaining({ session_id: "visible-session" })]),
			)
			expect(logDeltaOf(response, "messages").added).not.toEqual(
				expect.arrayContaining([expect.objectContaining({ session_id: "system_notifications" })]),
			)
			expect(stateDeltaOf(response, "notifications").snapshot).toMatchObject([
				{ id: notificationId, body: "hidden notification log" },
			])
		} finally {
			if (notificationId !== undefined) {
				notifications.files.commit([], [notificationId], null)
			}
			stores.chats.delete("visible-session")
			stores.chats.delete("system_notifications")
			rmSync(join(stores.chats.directory, ".sync"), { recursive: true, force: true })
		}
	})
	it("baseline sync returns everything with a verifiable checksum", async () => {
		seedSession("s1")
		seedMessage("s1", "hello")
		seedMessage("s1", "world")
		const summaryId = fixtureMessage(stores.chats, "s1", "assistant", "internal summary", 2)
		stores.chats.update("s1", (chat) => {
			chat.messages.find((m) => m.id === summaryId)!.kind = "summary"
		})
		fixtureRunRecord(stores.chats, "run-1", "test run", "s1", "done", 1, 1)
		todoDb.createItem({ title: "Buy milk", tags: ["grocery"], sortOrder: 0 })
		todoDb.createItem({ title: "Walk dog", priority: "low", dependencyIds: [1] })
		const dentist = eventDb.createItem({
			title: "Dentist",
			at: { year: 2026, month: 8, day: 21, hour: 10, timeZone: "Europe/Athens" },
			duration: "PT30M",
		})
		saveIdentity("soul", "v1", 0)
		saveIdentity("soul", "v2", 1)
		saveIdentity("user", "me", 0)
		saveIdentity("soul", "another private identity", 0, "other-user")

		const res = (await computeUserSync({}, 500, stores)) as unknown as SyncResponse
		expect(res.truncated).toBe(false)

		// Every entity present.
		for (const entity of [
			"messages",
			"runs",
			"todos",
			"sessions",
			"events",
			"assets",
			"settings",
			"identity",
			"status",
		]) {
			expect(res.entities[entity]).toBeDefined()
		}

		// Checksum independently verifiable (the app's job).
		expect(res.batchSha256).toBe(await canonicalSha256HexLoose(res.entities))

		// Log class.
		const messages = logDeltaOf(res, "messages")
		expect(messages.added).toHaveLength(2)
		expect(messages.added[0].content).toBe(JSON.stringify(normalizeContent("hello")))
		expect(messages.added.map((message) => message.id)).not.toContain(summaryId)
		expect(messages.cursor).toEqual({ id: summaryId, del: 0, upd: 0 })
		expect(messages.deleted).toEqual([])

		const runs = logDeltaOf(res, "runs")
		expect(runs.added).toHaveLength(1)
		expect(runs.added[0].id).toBe("run-1")
		expect(typeof runs.added[0].rowid).toBe("number")

		// State class: snapshots with versions.
		const sessions = stateDeltaOf(res, "sessions")
		expect(sessions.snapshot).toHaveLength(1)
		expect(sessions.snapshot?.[0].id).toBe("s1")
		expect(typeof sessions.version).toBe("string")

		// Todos: JSON columns canonicalized to strings, REAL to string, dependencies merged.
		const todos = stateDeltaOf(res, "todos")
		expect(todos.snapshot).toHaveLength(2)
		const milk = todos.snapshot?.find((t) => t.id === 1)
		expect(milk?.tags).toBe('["grocery"]')
		expect(milk?.sort_order).toBe("0")
		const dog = todos.snapshot?.find((t) => t.id === 2)
		expect(JSON.parse(String(dog?.dependencies))).toEqual([1])

		// Events: at column is a canonical JSON string.
		const events = stateDeltaOf(res, "events")
		expect(events.snapshot).toHaveLength(1)
		expect(JSON.parse(String(events.snapshot?.[0].at))).toMatchObject({ year: 2026, month: 8, day: 21, hour: 10 })
		expect(events.snapshot?.[0].created_at).toBe(eventDb.files.get(dentist.id)!.createdAt)
		expect(events.snapshot?.[0].updated_at).toBe(eventDb.files.get(dentist.id)!.updatedAt)

		// Identity: latest version per key only.
		const identity = stateDeltaOf(res, "identity")
		expect(identity.snapshot).toHaveLength(2)
		const clara = identity.snapshot?.find((r) => r.id === "soul")
		expect(clara?.version).toBe(2)
		expect(clara?.content).toBe("v2")

		// Settings: redacted projection only.
		const settings = stateDeltaOf(res, "settings")
		const snapshot = settings.snapshot?.[0]
		expect(snapshot?.defaultModel).toBe("test-model")
		expect(snapshot?.soulUpdate).toEqual({ enabled: true })
		expect((snapshot?.userPreferences as Record<string, unknown>)?.contextSize).toBe(128_000)
		expect((snapshot?.userPreferences as Record<string, unknown>)?.contextCompaction).toBeUndefined()
		expect((snapshot?.userPreferences as Record<string, unknown>)?.workspace).toBe("/tmp/ws")
		const serialized = JSON.stringify(snapshot)
		expect(serialized).not.toContain("super-secret-key")
		expect(serialized).not.toContain("secret-mcp")

		// Status.
		const status = stateDeltaOf(res, "status")
		expect(status.snapshot?.[0].text).toBe("testing")
	})

	it("incremental sync after cursors is a no-op", async () => {
		const res = (await computeUserSync({}, 500, stores)) as unknown as SyncResponse
		const res2 = (await computeUserSync(resCursors(res), 500, stores)) as unknown as SyncResponse

		expect(logDeltaOf(res2, "messages")).toMatchObject({ added: [], deleted: [] })
		expect(logDeltaOf(res2, "runs")).toMatchObject({ added: [], deleted: [] })
		// State entities: version present, NO snapshot (client echoes the version).
		for (const entity of ["todos", "sessions", "events", "assets", "settings", "identity", "status"]) {
			const delta = stateDeltaOf(res2, entity)
			expect(delta.version).toBe(stateDeltaOf(res, entity).version)
			expect(delta.snapshot).toBeUndefined()
		}
	})

	it("a newly paired phone skips old transcripts but receives every later message", async () => {
		seedSession("lazy-history")
		seedMessage("lazy-history", "old transcript")

		const baseline = (await computeUserSync({}, 500, stores, undefined, "on-demand")) as unknown as SyncResponse
		expect(logDeltaOf(baseline, "messages").added).toEqual([])
		expect(stateDeltaOf(baseline, "sessions").snapshot).toEqual(
			expect.arrayContaining([expect.objectContaining({ id: "lazy-history" })]),
		)

		seedMessage("lazy-history", "new after pairing")
		const next = (await computeUserSync(
			resCursors(baseline),
			500,
			stores,
			undefined,
			"on-demand",
		)) as unknown as SyncResponse
		expect(logDeltaOf(next, "messages").added).toEqual([
			expect.objectContaining({
				session_id: "lazy-history",
				content: JSON.stringify(normalizeContent("new after pairing")),
			}),
		])
	})

	it("syncs durable notifications per device until that device acknowledges", async () => {
		const phoneAKey = "notification-phone-a"
		const phoneBKey = "notification-phone-b"
		const id = enqueueMobileNotification(
			{
				dedupeKey: "chat:sync-test",
				kind: "chat",
				title: "General",
				body: "A finished reply",
				destination: "CHAT",
				entityId: "s1",
			},
			notifications,
		)
		const phoneA = (await computeUserSync({}, 500, stores, phoneAKey)) as unknown as SyncResponse
		const phoneB = (await computeUserSync({}, 500, stores, phoneBKey)) as unknown as SyncResponse
		expect(stateDeltaOf(phoneA, "notifications").snapshot).toMatchObject([{ id, body: "A finished reply" }])
		expect(stateDeltaOf(phoneB, "notifications").snapshot).toHaveLength(1)

		acknowledgeMobileNotifications(phoneAKey, [id], Date.now(), notifications)
		const afterAck = (await computeUserSync(resCursors(phoneA), 500, stores, phoneAKey)) as unknown as SyncResponse
		const otherPhone = (await computeUserSync(
			resCursors(phoneB),
			500,
			stores,
			phoneBKey,
		)) as unknown as SyncResponse
		expect(stateDeltaOf(afterAck, "notifications").snapshot).toEqual([])
		expect(stateDeltaOf(otherPhone, "notifications").snapshot).toBeUndefined()
	})

	it("syncs pending phone actions only to the notification's authenticated device", async () => {
		const deviceA = "phone-a-public-key"
		const deviceB = "phone-b-public-key"
		const notificationId = "dbb46462-8d91-4a96-a3c1-33437eb0105f"
		upsertPhoneNotification(
			{
				id: notificationId,
				lifecycle: "posted",
				packageName: "org.example.chat",
				appName: "Example Chat",
				channelId: "messages",
				title: "Alex",
				text: "Are you free?",
				clearable: true,
				postedAt: Date.now(),
				observedAt: Date.now(),
			},
			deviceA,
			incoming,
		)
		const command = queuePhoneNotificationCommand({ notificationId, action: "dismiss" }, Date.now(), incoming)

		const phoneA = (await computeUserSync({}, 500, stores, deviceA)) as unknown as SyncResponse
		const phoneB = (await computeUserSync({}, 500, stores, deviceB)) as unknown as SyncResponse
		expect(stateDeltaOf(phoneA, "phoneCommands").snapshot).toEqual([
			expect.objectContaining({ id: command.id, action: "dismiss", notification_id: notificationId }),
		])
		expect(stateDeltaOf(phoneB, "phoneCommands").snapshot).toEqual([])

		expect(
			completePhoneNotificationCommand({ id: command.id, status: "denied" }, deviceB, Date.now(), incoming),
		).toBe(false)
		expect(
			completePhoneNotificationCommand({ id: command.id, status: "denied" }, deviceA, Date.now(), incoming),
		).toBe(true)
		const after = (await computeUserSync(resCursors(phoneA), 500, stores, deviceA)) as unknown as SyncResponse
		expect(stateDeltaOf(after, "phoneCommands").snapshot).toEqual([])
	})

	it("syncs pending device handoffs only to their targeted authenticated phone", async () => {
		const deviceA = "phone-a-public-key"
		const deviceB = "phone-b-public-key"
		const command = queuePhoneDeviceCommand(
			deviceA,
			{ kind: "message_compose", recipient: "+306900000000", body: "On my way" },
			Date.now(),
			userDb.db,
		)

		const phoneA = (await computeUserSync({}, 500, stores, deviceA)) as unknown as SyncResponse
		const phoneB = (await computeUserSync({}, 500, stores, deviceB)) as unknown as SyncResponse
		expect(stateDeltaOf(phoneA, "deviceCommands").snapshot).toEqual([
			expect.objectContaining({
				id: command.id,
				kind: "message_compose",
				recipient: "+306900000000",
				body: "On my way",
			}),
		])
		expect(stateDeltaOf(phoneB, "deviceCommands").snapshot).toEqual([])

		expect(completePhoneDeviceCommand({ id: command.id, status: "denied" }, deviceB, Date.now(), userDb.db)).toBe(
			false,
		)
		expect(completePhoneDeviceCommand({ id: command.id, status: "denied" }, deviceA, Date.now(), userDb.db)).toBe(
			true,
		)
		const after = (await computeUserSync(resCursors(phoneA), 500, stores, deviceA)) as unknown as SyncResponse
		expect(stateDeltaOf(after, "deviceCommands").snapshot).toEqual([])
	})

	it("syncs global and device-bound automations without leaking another phone's rules or runs", async () => {
		const deviceA = "automation-phone-a"
		const deviceB = "automation-phone-b"
		const automationStore = createAutomationStore(userDb.db)
		const globalRule = automationStore.createRule(
			{
				id: "60000000-0000-4000-8000-000000000001",
				name: "Global Clara event",
				trigger: { kind: "clara", eventTypes: ["chat.finished"] },
				action: { kind: "record" },
				authority: "observation",
			},
			10_000,
		)
		const phoneARule = automationStore.createRule(
			{
				id: "60000000-0000-4000-8000-000000000002",
				name: "Phone A charging",
				devicePubkey: deviceA,
				trigger: { kind: "charging", state: "connected" },
				action: { kind: "notify", title: "Charging", body: "Phone A is charging" },
				authority: "execution",
			},
			10_001,
		)
		const phoneAGrant = claimAutomationLocalExecution(
			{ id: phoneARule.id, expected_revision: phoneARule.revision },
			deviceA,
			automationStore,
			10_500,
			"61000000-0000-4000-8000-000000000001",
		)
		const phoneBRule = automationStore.createRule(
			{
				id: "60000000-0000-4000-8000-000000000003",
				name: "Phone B charging",
				devicePubkey: deviceB,
				trigger: { kind: "charging", state: "connected" },
				action: { kind: "record" },
				authority: "observation",
			},
			10_002,
		)
		automationStore.beginRun(globalRule.id, "global-event", { eventType: "chat.finished" }, 11_000)
		automationStore.beginRun(phoneARule.id, "phone-a-event", { state: "connected" }, 11_001)
		automationStore.beginRun(phoneBRule.id, "phone-b-event", { state: "connected" }, 11_002)

		const phoneA = (await computeUserSync({}, 500, stores, deviceA)) as unknown as SyncResponse
		const phoneB = (await computeUserSync({}, 500, stores, deviceB)) as unknown as SyncResponse
		const withoutDevice = (await computeUserSync({}, 500, stores)) as unknown as SyncResponse

		expect(stateDeltaOf(phoneA, "automationRules").snapshot?.map((row) => row.id)).toEqual([
			globalRule.id,
			phoneARule.id,
		])
		expect(
			stateDeltaOf(phoneA, "automationRuns")
				.snapshot?.map((row) => row.rule_id)
				.sort(),
		).toEqual([globalRule.id, phoneARule.id].sort())
		expect(stateDeltaOf(phoneB, "automationRules").snapshot?.map((row) => row.id)).toEqual([
			globalRule.id,
			phoneBRule.id,
		])
		expect(
			stateDeltaOf(phoneB, "automationRuns")
				.snapshot?.map((row) => row.rule_id)
				.sort(),
		).toEqual([globalRule.id, phoneBRule.id].sort())
		expect(stateDeltaOf(withoutDevice, "automationRules").snapshot).toEqual([])
		expect(stateDeltaOf(withoutDevice, "automationRuns").snapshot).toEqual([])

		const phoneARules = stateDeltaOf(phoneA, "automationRules").snapshot ?? []
		expect(phoneARules[1]).toMatchObject({
			scope: "device",
			trigger: { kind: "charging", state: "connected" },
			action: { body: "Phone A is charging", kind: "notify", title: "Charging" },
			revision: 1,
			local_execution: {
				grant_id: phoneAGrant.id,
				rule_revision: 1,
				rule_digest: phoneAGrant.ruleDigest,
				issued_at: 10_500,
			},
		})
		expect(phoneARules[1]).not.toHaveProperty("device_pubkey")
	})

	it("syncs context authority and named places only to their authenticated phone", async () => {
		const deviceA = "phone-context-sync-a"
		const deviceB = "phone-context-sync-b"
		configurePhoneContext(
			{
				locationMode: "background",
				precision: "approximate",
				activityEnabled: true,
				deviceStateEnabled: true,
				bluetoothEnabled: false,
				approvedBluetoothDevices: [],
				retentionDays: 14,
				sampleIntervalMinutes: 60,
			},
			deviceA,
			10_000,
			userDb.db,
		)
		upsertPhonePlace(
			{
				id: "55555555-5555-4555-8555-555555555555",
				name: "Workshop",
				latitude: 40.1,
				longitude: 22.2,
				radiusMeters: 200,
				enabled: true,
			},
			deviceA,
			10_001,
			userDb.db,
		)

		const phoneA = (await computeUserSync({}, 500, stores, deviceA)) as unknown as SyncResponse
		const phoneB = (await computeUserSync({}, 500, stores, deviceB)) as unknown as SyncResponse
		expect(stateDeltaOf(phoneA, "contextPreferences").snapshot).toEqual([
			expect.objectContaining({
				id: "preferences",
				locationMode: "background",
				precision: "approximate",
				retentionDays: 14,
			}),
		])
		expect(stateDeltaOf(phoneA, "contextPlaces").snapshot).toEqual([
			expect.objectContaining({ id: "55555555-5555-4555-8555-555555555555", name: "Workshop" }),
		])
		expect(stateDeltaOf(phoneB, "contextPreferences").snapshot).toEqual([
			expect.objectContaining({ id: "preferences", locationMode: "off" }),
		])
		expect(stateDeltaOf(phoneB, "contextPlaces").snapshot).toEqual([])
	})

	it("syncs a streaming assistant row once when it is committed", async () => {
		seedSession("s-update")
		const inserted = fixtureMessage(stores.chats, "s-update", "assistant", "", Date.now(), "streaming")
		const before = (await computeUserSync({}, 500, stores)) as unknown as SyncResponse

		stores.chats.updateMessage(stores.chats.findMessage(inserted)!.chat.metadata.id, inserted, (message) => {
			message.content = normalizeContent("final answer")
		})
		const whileOpen = (await computeUserSync(resCursors(before), 500, stores)) as unknown as SyncResponse
		expect(logDeltaOf(whileOpen, "messages").added).toEqual([])

		stores.chats.updateMessage(stores.chats.findMessage(inserted)!.chat.metadata.id, inserted, (m) => {
			m.state = "final"
			m.finalized_at = Date.now()
		})
		const after = (await computeUserSync(resCursors(before), 500, stores)) as unknown as SyncResponse
		const messages = logDeltaOf(after, "messages")
		expect(messages.added).toEqual([
			expect.objectContaining({
				id: Number(inserted),
				content: JSON.stringify(normalizeContent("final answer")),
			}),
		])
		expect(messages.cursor.upd).toBeGreaterThan(0)

		const replay = (await computeUserSync(resCursors(after), 500, stores)) as unknown as SyncResponse
		expect(logDeltaOf(replay, "messages").added).toEqual([])
	})

	it("reports run completion once through the update cursor", async () => {
		fixtureRunRecord(stores.chats, "run-update", "chat", "s-update", "running", 1, 1)
		const before = (await computeUserSync({}, 500, stores)) as unknown as SyncResponse

		const runPath = join(stores.chats.directory, ".runs", "run-update.json")
		writeChatRecord(runPath, {
			...readChatRecord<Record<string, unknown>>(runPath),
			status: "done",
			summary: "finished",
			updatedAt: 2,
		})
		const after = (await computeUserSync(resCursors(before), 500, stores)) as unknown as SyncResponse
		const runs = logDeltaOf(after, "runs")
		expect(runs.added).toEqual([
			expect.objectContaining({ id: "run-update", status: "done", summary: "finished", updated_at: 2 }),
		])
		expect(runs.cursor.upd).toBeGreaterThan(0)

		const replay = (await computeUserSync(resCursors(after), 500, stores)) as unknown as SyncResponse
		expect(logDeltaOf(replay, "runs").added).toEqual([])
	})

	it("does not replay historical updates for rows delivered by the append snapshot", async () => {
		const isolatedUserDb = createUserStateDb(join(dir, "fresh-message-updates.sqlite"))
		const isolatedStores = {
			...stores,
			userDb: isolatedUserDb,
			chats: new FileChatStore(join(dir, `isolated-${crypto.randomUUID()}-chats`)),
		}
		try {
			fixtureSession(isolatedStores.chats, "s-fresh-updates", "Fresh updates", 1, 1, null)
			const inserted = fixtureMessage(isolatedStores.chats, "s-fresh-updates", "assistant", "", 1)
			for (let revision = 1; revision <= 600; revision++) {
				isolatedStores.chats.updateMessage(
					isolatedStores.chats.findMessage(inserted)!.chat.metadata.id,
					inserted,
					(message) => {
						message.content = normalizeContent(`revision-${revision}`)
					},
				)
			}

			const first = (await computeUserSync({}, 1, isolatedStores)) as unknown as SyncResponse
			const messages = logDeltaOf(first, "messages")
			expect(first.truncated).toBe(false)
			expect(messages.added).toEqual([
				expect.objectContaining({ content: JSON.stringify(normalizeContent("revision-600")) }),
			])
			expect(messages.cursor.upd).toBe(0)

			const replay = (await computeUserSync(resCursors(first), 1, isolatedStores)) as unknown as SyncResponse
			expect(logDeltaOf(replay, "messages").added).toEqual([])
		} finally {
			isolatedUserDb.db.close()
		}
	})

	it("session delete cascades to tombstones exactly once", async () => {
		seedSession("s-del")
		seedMessage("s-del", "a")
		seedMessage("s-del", "b")
		const before = (await computeUserSync({}, 500, stores)) as unknown as SyncResponse
		const cursors = resCursors(before)

		// Cascade delete: the AFTER DELETE trigger on messages must fire per row.
		stores.chats.delete("s-del")
		const after = (await computeUserSync(cursors, 500, stores)) as unknown as SyncResponse
		expect(logDeltaOf(after, "messages").deleted).toHaveLength(2)

		// Replay: already-reported tombstones must not repeat.
		const replay = (await computeUserSync(resCursors(after), 500, stores)) as unknown as SyncResponse
		expect(logDeltaOf(replay, "messages").deleted).toEqual([])
	})

	it("advances delete cursors by tombstone sequence rather than deleted row id", async () => {
		const isolatedUserDb = createUserStateDb(join(dir, "sparse-message-delete.sqlite"))
		const isolatedStores = {
			...stores,
			userDb: isolatedUserDb,
			chats: new FileChatStore(join(dir, `isolated-${crypto.randomUUID()}-chats`)),
		}
		try {
			fixtureSession(isolatedStores.chats, "s-sparse", "Sparse ids", 1, 1, null)
			isolatedStores.chats.update("s-sparse", (chat) => {
				chat.messages.push({
					id: 1_000_000,
					session_id: "s-sparse",
					role: "user",
					content: normalizeContent("first"),
					created_at: 1,
					state: "final",
				})
			})
			const before = (await computeUserSync({}, 500, isolatedStores)) as unknown as SyncResponse

			isolatedStores.chats.update("s-sparse", (chat) => {
				chat.messages = []
			})
			const firstDelete = (await computeUserSync(
				resCursors(before),
				500,
				isolatedStores,
			)) as unknown as SyncResponse
			const firstMessages = logDeltaOf(firstDelete, "messages")
			const firstSequence = firstMessages.cursor.del
			expect(firstMessages.deleted).toEqual([1_000_000])
			expect(firstMessages.cursor.del).toBe(firstSequence)

			isolatedStores.chats.update("s-sparse", (chat) => {
				chat.messages.push({
					id: 2_000_000,
					session_id: "s-sparse",
					role: "user",
					content: normalizeContent("second"),
					created_at: 2,
					state: "final",
				})
			})
			const afterAdd = (await computeUserSync(
				resCursors(firstDelete),
				500,
				isolatedStores,
			)) as unknown as SyncResponse
			isolatedStores.chats.update("s-sparse", (chat) => {
				chat.messages = []
			})
			const corruptedLegacyCursors = resCursors(afterAdd)
			corruptedLegacyCursors.messages = { ...logDeltaOf(afterAdd, "messages").cursor, del: 1_000_000 }
			const recovered = (await computeUserSync(
				corruptedLegacyCursors,
				500,
				isolatedStores,
			)) as unknown as SyncResponse
			const recoveredMessages = logDeltaOf(recovered, "messages")
			expect(recoveredMessages.deleted).toEqual([1_000_000, 2_000_000])
			expect(recoveredMessages.cursor.del).toBe(firstSequence + 1)
			const replay = (await computeUserSync(
				resCursors(recovered),
				500,
				isolatedStores,
			)) as unknown as SyncResponse
			expect(logDeltaOf(replay, "messages").deleted).toEqual([])
		} finally {
			isolatedUserDb.db.close()
		}
	})

	it("truncation at batchCap advances the cursor only past reported rows", async () => {
		// Cursor first, then 6 fresh messages in a fresh session.
		const cursors = resCursors((await computeUserSync({}, 500, stores)) as unknown as SyncResponse)
		seedSession("s-big")
		for (let i = 0; i < 6; i++) seedMessage("s-big", "big-" + i)

		const page1 = (await computeUserSync(cursors, 4, stores)) as unknown as SyncResponse
		expect(page1.truncated).toBe(true)
		const p1 = logDeltaOf(page1, "messages")
		expect(p1.added).toHaveLength(4)
		expect(p1.cursor.id).toBe(p1.added[3].id)

		const page2 = (await computeUserSync(resCursors(page1), 4, stores)) as unknown as SyncResponse
		expect(page2.truncated).toBe(false)
		expect(logDeltaOf(page2, "messages").added).toHaveLength(2)
	})

	it("does not starve fresh state behind a truncated message backlog", async () => {
		const cursors = resCursors((await computeUserSync({}, 500, stores)) as unknown as SyncResponse)
		seedSession("s-state-priority")
		for (let i = 0; i < 6; i++) seedMessage("s-state-priority", `history-${i}`)
		const fresh = eventDb.createItem({
			title: "Fresh phone event",
			allDay: true,
			at: { year: 2026, month: 8, day: 27, timeZone: "UTC" },
		})

		const page = (await computeUserSync(cursors, 2, stores)) as unknown as SyncResponse

		expect(page.truncated).toBe(true)
		expect(logDeltaOf(page, "messages").added).toHaveLength(2)
		expect(stateDeltaOf(page, "events").snapshot).toContainEqual(
			expect.objectContaining({ id: fresh.id, title: "Fresh phone event" }),
		)
	})

	it("state version changes when a row changes", async () => {
		const a = (await computeUserSync({}, 500, stores)) as unknown as SyncResponse
		const sessionsA = stateDeltaOf(a, "sessions")
		const created = todoDb.createItem({ title: "New" })
		const b = (await computeUserSync(resCursors(a), 500, stores)) as unknown as SyncResponse
		const todosB = stateDeltaOf(b, "todos")
		expect(todosB.version).not.toBe(stateDeltaOf(a, "todos").version)
		expect(todosB.snapshot?.some((t) => t.id === created.id)).toBe(true)
		// Sessions unchanged → no snapshot.
		expect(stateDeltaOf(b, "sessions").snapshot).toBeUndefined()
		expect(sessionsA.version).toBe(stateDeltaOf(b, "sessions").version)
	})
})

describe("redactedSettings", () => {
	it("never includes secret fields even when present", () => {
		// SAFETY: test object deliberately carries secret fields that must be dropped.
		const out = redactedSettings({
			defaultModel: "m",
			soulUpdate: { enabled: false },
			contextSize: 8,
			workspace: "/w",
			llmApiKey: "KEY",
			mcpServers: [{ name: "x" }],
		} as unknown as Settings)
		expect(JSON.stringify(out)).not.toContain("KEY")
		expect(JSON.stringify(out)).not.toContain("mcpServers")
	})

	it("survives float settings (regression: memoryContext.minScore crashed the strict canonical)", async () => {
		const a = (await computeUserSync({}, 500, stores)) as unknown as SyncResponse
		const settings = stateDeltaOf(a, "settings")
		expect(settings.version).toBeTypeOf("string")
		const row = (settings.snapshot ?? []).find((r) => r.id === "settings") as
			| {
					userPreferences: { memoryContext: { minScore: number } }
			  }
			| undefined
		expect(row?.userPreferences.memoryContext.minScore).toBe(0.35)
		expect(a.batchSha256).toBe(await canonicalSha256HexLoose(a.entities))
	})
})

it("preserves phone messages during a damaged file and delivers healthy changes and later repair", async () => {
	const { readFileSync, writeFileSync } = await import("node:fs")
	seedSession("sync-damaged")
	const damagedId = seedMessage("sync-damaged", "Original retained history")
	seedSession("sync-healthy")
	const healthyDeletedId = seedMessage("sync-healthy", "Healthy initial history")
	const initial = (await computeUserSync({}, 500, stores)) as unknown as SyncResponse
	const path = stores.chats.path("sync-damaged"),
		original = readFileSync(path, "utf8")
	writeFileSync(path, "Incomplete edit")
	stores.chats.deleteMessage("sync-healthy", healthyDeletedId)
	seedMessage("sync-healthy", "Fresh healthy response")
	const damaged = (await computeUserSync(resCursors(initial), 500, stores)) as unknown as SyncResponse
	expect(logDeltaOf(damaged, "messages").deleted).not.toContain(damagedId)
	expect(logDeltaOf(damaged, "messages").deleted).toContain(healthyDeletedId)
	expect(logDeltaOf(damaged, "messages").added).toContainEqual(
		expect.objectContaining({ content: expect.stringContaining("Fresh healthy response") as unknown }),
	)
	expect(stateDeltaOf(damaged, "sessions").snapshot).toContainEqual(
		expect.objectContaining({ id: "sync-damaged", history_error: expect.any(String) as unknown }),
	)
	writeFileSync(path, original.replace("Original retained history", "Recovered changed history"))
	const repaired = (await computeUserSync(resCursors(damaged), 500, stores)) as unknown as SyncResponse
	expect(logDeltaOf(repaired, "messages").added).toContainEqual(
		expect.objectContaining({ content: expect.stringContaining("Recovered changed history") as unknown }),
	)
	expect(stores.chats.hasUnreadableChats()).toBe(false)
})

it("does not reread unchanged archives for metadata polling or phone sync, including direct edits", async () => {
	const { vi } = await import("vitest"),
		{ readFileSync, writeFileSync } = await import("node:fs")
	for (let index = 0; index < 12; index++) {
		seedSession(`cached-${index}`)
		seedMessage(`cached-${index}`, `Initial ${index}`)
	}
	await computeUserSync({}, 500, stores)
	const read = vi.spyOn(stores.chats, "readArchive")
	stores.chats.sessions()
	await computeUserSync({}, 500, stores)
	expect(read).not.toHaveBeenCalled()
	const path = stores.chats.path("cached-7")
	writeFileSync(path, readFileSync(path, "utf8").replace("Initial 7", "Externally edited 7"))
	await computeUserSync({}, 500, stores)
	expect(read.mock.calls.map(([id]) => id)).toEqual(["cached-7"])
	read.mockRestore()
})

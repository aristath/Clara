import Database from "better-sqlite3"
import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createHash } from "node:crypto"
import { createNotificationStore, type NotificationStore } from "./store"
import { notificationRelativePath, parseState, readNotificationJson } from "./records"
import { migrateNotifications, readNotificationMigrationSource } from "./migrate"
import { queueUserNotification, loadRecentNotifications } from "./system-channel"
import { testChatFiles } from "../chat/file-test-support"
import { getUserStateHandle } from "../core/user-db"
import { runWithUserContext, userDataDir } from "../core/users"

const roots: string[] = [],
	handles: NotificationStore[] = []
const root = () => {
	const path = mkdtempSync(join(tmpdir(), "clara-notification-files-"))
	roots.push(path)
	return path
}
const store = (path = root(), options: Parameters<typeof createNotificationStore>[1] = {}) => {
	const result = createNotificationStore(path, options)
	handles.push(result)
	return result
}
const input = {
	dedupeKey: "notice",
	kind: "proactive" as const,
	title: "Clara",
	body: "Hello",
	destination: "CHAT",
	createdAt: 100,
	expiresAt: 10000,
}
afterEach(() => {
	vi.restoreAllMocks()
	for (const handle of handles.splice(0)) handle.close()
	vi.useRealTimers()
	for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})
const damage = (path: string) => {
	writeFileSync(path, "broken")
	writeFileSync(path + ".bak", "broken")
}
function source(path: string, wal = false) {
	mkdirSync(path, { recursive: true, mode: 0o700 })
	const db = new Database(join(path, ".state.sqlite"))
	if (wal) db.pragma("journal_mode=WAL")
	db.exec(`CREATE TABLE mobile_notifications(id INTEGER PRIMARY KEY AUTOINCREMENT,dedupe_key TEXT UNIQUE,kind TEXT,title TEXT,body TEXT,destination TEXT,entity_id TEXT,target_device_pubkey TEXT,silent INTEGER,created_at INTEGER,expires_at INTEGER);
 CREATE TABLE mobile_notification_receipts(notification_id INTEGER,device_pubkey TEXT,delivered_at INTEGER,PRIMARY KEY(notification_id,device_pubkey));
 INSERT INTO mobile_notifications VALUES(123,'original','chat','Private chat','Generic private notice','CHAT','session-1',NULL,1,10,9000000000000);
 INSERT INTO mobile_notifications VALUES(1001,'expired','problem','Clara','Old','CHAT',NULL,'phone-a',0,1,2);
 INSERT INTO mobile_notifications VALUES(2000,'deleted','proactive','Clara','Deleted','CHAT',NULL,NULL,0,1,2);
 DELETE FROM mobile_notifications WHERE id=2000;
 INSERT INTO mobile_notification_receipts VALUES(123,'phone-a',20);
 INSERT INTO mobile_notification_receipts VALUES(123,'phone-b',30);
 INSERT INTO mobile_notification_receipts VALUES(2000,'phone-b',50);`)
	return db
}
function hashes(path: string) {
	return Object.fromEntries(
		[".state.sqlite", ".state.sqlite-wal", ".state.sqlite-shm"]
			.filter((name) => existsSync(join(path, name)))
			.map((name) => [
				name,
				createHash("sha256")
					.update(readFileSync(join(path, name)))
					.digest("hex"),
			]),
	)
}

describe("notification files and recovery", () => {
	it("retains acknowledgments, original kind and creation time across duplicate updates and restart", () => {
		const path = root(),
			queue = store(path),
			id = queue.enqueue(input)
		queue.acknowledge("phone-a", [id], 200)
		expect(
			queue.enqueue({
				...input,
				kind: "problem",
				body: "Updated",
				createdAt: 300,
				silent: true,
				devicePubkey: "phone-b",
			}),
		).toBe(id)
		const reopened = store(path)
		expect(reopened.files.get(id)).toMatchObject({
			kind: "proactive",
			created_at: 100,
			silent: 1,
			receipts: { "phone-a": 200 },
			target_device_pubkey: "phone-b",
			body: "Updated",
		})
		expect(reopened.pending("phone-a", 400)).toEqual([])
		expect(reopened.pending("phone-b", 400)).toHaveLength(1)
	})
	it("delivers broadcasts independently to phones paired later and limits pending results to 200 in ID order", () => {
		const queue = store()
		for (let i = 0; i < 205; i++) queue.enqueue({ ...input, dedupeKey: `notice-${i}` })
		const pending = queue.pending("first", 101)
		expect(pending).toHaveLength(200)
		expect(pending.map((item) => item.id)).toEqual(Array.from({ length: 200 }, (_, i) => i + 1))
		queue.acknowledge(
			"first",
			pending.map((item) => item.id),
			150,
		)
		expect(queue.pending("first", 200)).toHaveLength(5)
		expect(queue.pending("newly-paired", 200)).toHaveLength(200)
	})
	it("isolates users and preserves the default seven-day expiry and routing fields", () => {
		const a = store(),
			b = store()
		const id = a.enqueue({
			...input,
			createdAt: 100,
			expiresAt: undefined,
			entityId: "thread",
			devicePubkey: "phone-a",
			silent: true,
		})
		expect(a.files.get(id)).toMatchObject({
			expires_at: 100 + 7 * 86400000,
			entity_id: "thread",
			target_device_pubkey: "phone-a",
			silent: 1,
		})
		expect(b.pending("phone-a", 101)).toEqual([])
	})
	it("keeps corrupted records intact and retries reads without declaring an empty queue", () => {
		const path = root(),
			queue = store(path),
			id = queue.enqueue(input)
		const bytes = readFileSync(join(path, notificationRelativePath(id)))
		damage(join(path, notificationRelativePath(id)))
		expect(() => queue.pending("phone", 200)).toThrow("Complete notification snapshot unavailable")
		expect(() => store(path).pending("phone", 200)).toThrow()
		expect(readFileSync(join(path, notificationRelativePath(id)), "utf8")).toBe("broken")
		writeFileSync(join(path, notificationRelativePath(id)), bytes)
		writeFileSync(join(path, notificationRelativePath(id)) + ".bak", bytes)
		expect(queue.pending("phone", 200)).toHaveLength(1)
	})
	it("replays interrupted publication after restart without losing the logical creation or reusing its ID", () => {
		vi.useFakeTimers()
		vi.setSystemTime(1000)
		const path = root(),
			queue = store(path)
		const write = queue.files.records.write.bind(queue.files.records)
		vi.spyOn(queue.files.records, "write").mockImplementation((relative, value, parse) => {
			if (relative.startsWith("items/")) throw new Error("temporary I/O failure")
			return write(relative, value, parse)
		})
		const id = queue.enqueue(input)
		expect(queue.files.get(id)?.body).toBe("Hello")
		expect(() => queue.pending("phone", 200)).toThrow()
		queue.close()
		const reopened = store(path)
		expect(reopened.pending("phone", 200).map((item) => item.id)).toEqual([id])
		expect(reopened.enqueue({ ...input, dedupeKey: "next" })).toBeGreaterThan(id)
		expect(readdirSync(join(path, "operations"))).toEqual([])
	})
	it("retains an acknowledgment through an interrupted write and replays it idempotently", () => {
		vi.useFakeTimers()
		vi.setSystemTime(1000)
		const path = root(),
			queue = store(path),
			id = queue.enqueue(input)
		const write = queue.files.records.write.bind(queue.files.records)
		vi.spyOn(queue.files.records, "write").mockImplementation((relative, value, parse) => {
			if (relative.startsWith("items/")) throw new Error("temporary I/O failure")
			return write(relative, value, parse)
		})
		expect(queue.acknowledge("phone-a", [id], 300)).toBe(1)
		queue.close()
		const reopened = store(path)
		expect(reopened.pending("phone-a", 400)).toEqual([])
		expect(reopened.pending("phone-b", 400)).toHaveLength(1)
		expect(reopened.acknowledge("phone-a", [id], 500)).toBe(0)
		expect(reopened.files.get(id)?.receipts).toEqual({ "phone-a": 300 })
	})
	it("retries history saves and does not duplicate a message when cleanup fails after saving it", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(1000)
		const chats = testChatFiles(),
			queue = store(root(), { chats })
		const save = chats.update.bind(chats)
		const attempt = vi.spyOn(chats, "update").mockImplementation(() => {
			throw new Error("history unavailable")
		})
		const result = queueUserNotification({ message: "Remember me", now: 1000 }, queue)
		expect(queue.files.get(result.notificationId)).toBeTruthy()
		expect(loadRecentNotifications(chats)).toEqual([])
		attempt.mockImplementation(save)
		const remove = queue.files.remove.bind(queue.files)
		const interrupted = vi.spyOn(queue.files, "remove").mockImplementation((relative) => {
			if (relative.startsWith("operations/")) throw new Error("cleanup unavailable")
			remove(relative)
		})
		await vi.advanceTimersByTimeAsync(3001)
		expect(loadRecentNotifications(chats)).toEqual([{ text: "Remember me", createdAt: 1000 }])
		interrupted.mockImplementation(remove)
		await vi.advanceTimersByTimeAsync(3001)
		expect(chats.messages("system_notifications").map((message) => message.id)).toEqual([result.messageId])
		expect(readdirSync(join(queue.files.root, "operations"))).toEqual([])
	})
	it("recovers pending history after a cold reopen", () => {
		const chats = testChatFiles(),
			path = root(),
			queue = store(path, { chats })
		const attempt = vi.spyOn(chats, "update").mockImplementation(() => {
			throw new Error("history unavailable")
		})
		const result = queueUserNotification({ message: "After restart" }, queue)
		queue.close()
		attempt.mockRestore()
		const reopened = store(path, { chats })
		expect(reopened.pending("phone")).toHaveLength(1)
		expect(chats.messages("system_notifications").map((message) => message.id)).toEqual([result.messageId])
	})
	it("recovers interrupted expiry deletion without resurrecting the recovery copy", () => {
		vi.useFakeTimers()
		vi.setSystemTime(1000)
		const path = root(),
			queue = store(path),
			id = queue.enqueue({ ...input, expiresAt: 200 })
		const remove = queue.files.remove.bind(queue.files)
		vi.spyOn(queue.files, "remove").mockImplementation((relative) => {
			if (relative.startsWith("items/")) {
				rmSync(join(path, relative))
				throw new Error("delete interrupted")
			}
			remove(relative)
		})
		expect(queue.pending("phone", 201)).toEqual([])
		queue.close()
		expect(store(path).files.get(id)).toBeNull()
	})
	it("refuses unsafe ID allocation when a counter copy is missing", () => {
		const path = root(),
			queue = store(path)
		queue.enqueue(input)
		rmSync(join(path, "state.json.bak"))
		expect(() => store(path).enqueue({ ...input, dedupeKey: "new" })).toThrow()
	})
	it("initializes a fresh user before their first shared state database and protects legacy users", () => {
		const user = `notification-fresh-${Date.now()}`
		runWithUserContext(user, () => {
			const state = getUserStateHandle()
			expect(existsSync(join(userDataDir(user), "notifications/initialized"))).toBe(true)
			expect(
				state.db
					.prepare(
						"SELECT name FROM sqlite_master WHERE name IN ('mobile_notifications','mobile_notification_receipts')",
					)
					.all(),
			).toEqual([])
			state.db.close()
		})
		const path = root()
		writeFileSync(join(path, ".state.sqlite"), "legacy")
		expect(() =>
			store(join(path, "notifications"), { legacySources: [join(path, ".state.sqlite")] }).pending("phone"),
		).toThrow("migration is required")
	})
})

describe("offline notification migration", () => {
	it("migrates all users and exact receipts/high-water/expiry, retaining orphan receipts in untouched SQLite including WAL", () => {
		const path = root(),
			directory = join(path, "users/inactive"),
			db = source(directory, true)
		mkdirSync(join(path, "shared"), { mode: 0o700 })
		writeFileSync(join(path, "shared/users.json"), JSON.stringify({ users: [{ id: "registry-only" }] }))
		try {
			const before = hashes(directory),
				expected = readNotificationMigrationSource(directory)
			expect(migrateNotifications(path, { dryRun: true }).users.map((row) => row.user)).toEqual([
				"inactive",
				"registry-only",
			])
			expect(existsSync(join(directory, "notifications"))).toBe(false)
			const result = migrateNotifications(path)
			expect(result.users[0]).toMatchObject({ notifications: 2, orphanReceipts: 1, status: "migrated" })
			expect(migrateNotifications(path, { verify: true }).users.every((row) => row.status === "verified")).toBe(
				true,
			)
			expect(hashes(directory)).toEqual(before)
			const queue = store(join(directory, "notifications"))
			expect(queue.files.snapshot(true).items).toEqual(expected.items)
			expect(readNotificationJson(join(queue.files.root, "state.json"), parseState).nextId).toBe(2001)
			expect(queue.pending("phone-a", 100).map((item) => item.id)).toEqual([])
			expect(queue.enqueue({ ...input, dedupeKey: "new", createdAt: 100 })).toBe(2001)
			expect(migrateNotifications(path).users.every((row) => row.status === "preserved-existing")).toBe(true)
			expect(queue.files.get(1001)).toBeNull()
			expect(
				db.prepare("SELECT * FROM mobile_notification_receipts WHERE notification_id=2000").all(),
			).toHaveLength(1)
		} finally {
			db.close()
		}
	})
	it("resumes interrupted migration and preserves a conflicting newer destination", () => {
		const path = root(),
			directory = join(path, "users/user-1")
		source(directory).close()
		const sourceData = readNotificationMigrationSource(directory)
		const fingerprint = createHash("sha256").update(JSON.stringify(sourceData)).digest("hex")
		const destination = join(directory, "notifications")
		mkdirSync(join(destination, "items/0000"), { recursive: true, mode: 0o700 })
		writeFileSync(
			join(destination, "state.json"),
			JSON.stringify({
				revision: 0,
				nextId: sourceData.nextId,
				migrationFingerprint: fingerprint,
				migrationComplete: false,
			}),
			{ mode: 0o600 },
		)
		writeFileSync(join(destination, notificationRelativePath(123)) + ".bak", JSON.stringify(sourceData.items[0]), {
			mode: 0o600,
		})
		expect(migrateNotifications(path).users[0].status).toBe("migrated")
		rmSync(join(destination, "initialized"))
		writeFileSync(
			join(destination, notificationRelativePath(123)),
			JSON.stringify({ ...sourceData.items[0], revision: 2, body: "Newer" }),
		)
		expect(() => migrateNotifications(path)).toThrow("differs")
		expect(existsSync(join(destination, "initialized"))).toBe(false)
	})
})

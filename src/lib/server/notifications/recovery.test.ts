import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FileChatStore } from "../chat/file-store"
import { postUserNotification } from "./system-channel"
import { PushStore, type PushSubscription } from "./push-store"
import { GoTransportError } from "../core/go-engine"
import { restartTestCoreOwner } from "../../../server/test-core-owner"
const native = vi.hoisted(() => ({ root: "", command: "", phase: "" }))
vi.mock("../chat/conversation-engine.ts", async (original) => {
	const actual = await original<typeof import("../chat/conversation-engine.ts")>()
	const query = <T>(input: Record<string, unknown>): T => {
		const selected = input.action === "notification" && input.command === native.command
		if (selected) native.command = ""
		if (selected && native.phase === "before")
			throw new GoTransportError("Notification publication interrupted", true)
		const value = actual.conversationQuery<T>(input)
		if (selected) throw new GoTransportError("Notification publication reply lost", true)
		return value
	}
	return { ...actual, conversationQuery: Object.assign(query, { async: actual.conversationQuery.async }) }
})
beforeAll(() => {
	native.root = mkdtempSync(join(tmpdir(), "notification-recovery-"))
})
afterAll(() => rmSync(native.root, { recursive: true, force: true }))
function fault(command: string, phase: string) {
	Object.assign(native, { command, phase })
}

function files() {
	const root = mkdtempSync(join(native.root, "profile-"))
	return { store: new PushStore(root), files: new FileChatStore(join(root, "chats"), "notification-test", false) }
}
const row = (): PushSubscription => ({
	id: "endpoint",
	fid: "fixture_firebase_installation",
	platform: "web",
	binding: "fixture-session",
	afterId: 0,
	failures: 0,
	retryAt: 0,
})
for (const phase of ["before", "after"]) {
	it(`retains one notification and its unread receipt after publication interruption ${phase} its reply`, async () => {
		const context = files()
		fault("post", phase)
		const receipt = postUserNotification({ message: "A durable notice" }, context.files)
		await restartTestCoreOwner()
		expect(context.files.messages("system_notifications").map((m) => m.id)).toEqual([receipt.messageId])
		expect(readFileSync(context.files.path("system_notifications"), "utf8")).toContain("clara:read-pending")
	})
	it(`recovers registration, failure settlement and unsubscribe ${phase} their replies`, () => {
		const { store, files: history } = files()
		const request = {
			input: {
				id: "fixture_installation_1234",
				fid: "fixture_firebase_installation",
				platform: "web",
				userId: "one",
			},
			userId: "one",
			cookie: "one.1800000000000.fixture",
			profiles: [store.directory],
			chatDirectory: history.directory,
		}
		fault("register", phase)
		const registered = store.query<PushSubscription>("register", request)
		expect(store.read()).toEqual([registered])
		const message = postUserNotification({ message: "Pending" }, history)
		fault("settle", phase)
		store.query("settle", {
			subscription: registered,
			messageId: message.messageId,
			code: "messaging/server-unavailable",
			now: 1000,
		})
		expect(store.read()[0]).toMatchObject({ failures: 1, retryAt: 16000, afterId: 0 })
		fault("remove", phase)
		store.query("remove", { id: request.input.id, binding: registered.binding })
		expect(store.read()).toEqual([])
	})
}
it("does not modify a replacement registration or increment a replayed failure twice", () => {
	const { store, files: history } = files(),
		sent = row()
	writeFileSync(store.path, JSON.stringify([sent]))
	const messageId = postUserNotification({ message: "Pending" }, history).messageId
	const settlement = { subscription: sent, messageId, code: "messaging/server-unavailable", now: 1000 }
	store.query("settle", settlement)
	store.query("settle", settlement)
	expect(store.read()[0].failures).toBe(1)
	const replacement = { ...sent, fid: "replacement_installation" }
	writeFileSync(store.path, JSON.stringify([replacement]))
	store.query("settle", { ...settlement, code: undefined })
	expect(store.read()).toEqual([replacement])
})
it("retains an unavailable registry and rejects replacement of its observed directory", async () => {
	const { store } = files()
	writeFileSync(store.path, JSON.stringify([row()]))
	store.read()
	renameSync(store.path, store.path + ".retained")
	expect(() => store.read()).toThrow()
	await restartTestCoreOwner()
	expect(() => store.read()).toThrow()
	expect(readFileSync(store.path + ".retained", "utf8")).toContain("endpoint")
	renameSync(store.path + ".retained", store.path)
	renameSync(store.directory, store.directory + ".retained")
	expect(() => store.read()).toThrow()
	renameSync(store.directory + ".retained", store.directory)
	expect(store.read()).toEqual([row()])
})

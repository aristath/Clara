import { readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { chatStore } from "../chat/file-store"
import { createRequestCookies } from "../../../server/cookies"
import { ensureUserDir, runWithUserContext, saveProfiles } from "../core/users"
import { postUserNotification, loadRecentNotifications } from "./system-channel"
import { registerPush, removePush, removeBrowserPushOnLogout, deliverPush } from "./push"
import { pushStore } from "./push-store"
import { pushMessage } from "./firebase"

it("preserves captured notification publication, registration, delivery and canonical files", async () => {
	let now = 1700000000000
	const clock = vi.spyOn(Date, "now").mockImplementation(() => now)
	const results: { name: string; value?: unknown; error?: string }[] = []
	async function save(name: string, work: () => unknown) {
		try {
			const value = await work()
			results.push({ name, value: JSON.parse(JSON.stringify(value ?? null)) })
		} catch (error) {
			results.push({ name, error: error instanceof Error ? error.message : String(error) })
		}
	}
	const one = "notice-one",
		two = "notice-two",
		files = chatStore(one),
		store = pushStore(one)
	ensureUserDir(one)
	ensureUserDir(two)
	await saveProfiles([
		{ id: one, label: "One" },
		{ id: two, label: "Two" },
	])
	const cookies = createRequestCookies(null),
		other = createRequestCookies(null)
	cookies.set("clara_auth", `${one}.1700086400000.fixture.signature`, { path: "/" })
	other.set("clara_auth", `${two}.1700086400000.fixture.signature`, { path: "/" })
	const input = { id: "fixture_installation_1234", fid: "firebase_fixture_1234", platform: "web", userId: one }
	await save("publish old", () => postUserNotification({ message: " Old note ", dedupeKey: "old", now }, files))
	await save("register", () => registerPush(one, input, cookies))
	await save("registered bytes", () => readFileSync(store.path, "utf8"))
	now += 1000
	await save("publish first", () =>
		postUserNotification({ message: "  Selected café α🐶\nreflection.  ", dedupeKey: "first", now }, files),
	)
	await save("repeat publication", () =>
		postUserNotification({ message: "Selected café α🐶\nreflection.", dedupeKey: "first", now }, files),
	)
	await save("conflicting publication", () =>
		postUserNotification({ message: "Different", dedupeKey: "first", now }, files),
	)
	await save("publish second", () =>
		postUserNotification({ message: "Second note", dedupeKey: "second", now }, files),
	)
	await save("renew pending", () => registerPush(one, input, cookies))
	const sends: { id: string; messageId: number }[] = []
	let calls = 0
	await save("deliver partially", () =>
		deliverPush(
			store,
			files,
			(row, messageId) => {
				sends.push({ id: row.id, messageId })
				return ++calls === 2
					? Promise.reject(Object.assign(new Error("Unavailable"), { code: "messaging/server-unavailable" }))
					: Promise.resolve()
			},
			now,
		),
	)
	await save("partial registry", () => store.read())
	await save("partial bytes", () => readFileSync(store.path, "utf8"))
	await save("before retry", () =>
		deliverPush(
			store,
			files,
			(row, messageId) => {
				sends.push({ id: row.id, messageId })
				return Promise.resolve()
			},
			now + 14999,
		),
	)
	now += 15000
	await save("retry", () =>
		deliverPush(
			store,
			files,
			(row, messageId) => {
				sends.push({ id: row.id, messageId })
				return Promise.resolve()
			},
			now,
		),
	)
	await save("accepted registry", () => store.read())
	await save("accepted bytes", () => readFileSync(store.path, "utf8"))
	await save("android payload", () => pushMessage({ ...store.read()[0], platform: "android" }, 3))
	await save("web payload", () => pushMessage(store.read()[0], 3))
	await save("unrelated unsubscribe", () => removePush(one, input.id, other))
	await save("still registered", () => store.read())
	await save("transfer", () => registerPush(two, { ...input, userId: two }, other))
	await save("old owner", () => store.read())
	await save("transferred bytes", () => readFileSync(pushStore(two).path, "utf8"))
	await save("logout", () => removeBrowserPushOnLogout(two, other))
	await save("new owner after logout", () => pushStore(two).read())
	await save("recent notes", () => runWithUserContext(one, () => loadRecentNotifications()))
	const canonical: Record<string, string> = {}
	canonical[one + "/push.json"] = readFileSync(store.path, "utf8")
	canonical[two + "/push.json"] = readFileSync(pushStore(two).path, "utf8")
	canonical[one + "/system_notifications.md"] = readFileSync(files.path("system_notifications"), "utf8")
	clock.mockRestore()
	const actual = { results, sends, canonical }
	const path = join(process.cwd(), "packages/conversations/testdata/notifications-predecessor.json")
	expect(actual).toEqual(JSON.parse(readFileSync(path, "utf8")))
})

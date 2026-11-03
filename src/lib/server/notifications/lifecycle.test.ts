import { afterEach, expect, it, vi } from "vitest"
import { writeFileSync, renameSync } from "node:fs"
import { ensureUserDir, saveProfiles } from "../core/users"
import { chatStore } from "../chat/file-store"
import { pushStore, type PushSubscription } from "./push-store"
import { postUserNotification } from "./system-channel"
import { startPushDelivery, stopPushDelivery } from "./push"

const sender = vi.hoisted(() => ({ send: vi.fn<(row: PushSubscription, messageId: number) => Promise<void>>() }))
vi.mock("./firebase", () => ({ firebaseReady: () => true, sendFirebasePush: sender.send }))
afterEach(() => vi.useRealTimers())
it("keeps healthy profiles delivering while a provider result waits for local repair, and drains on stop", async () => {
	vi.useFakeTimers()
	for (const user of ["blocked", "healthy"]) {
		ensureUserDir(user)
		writeFileSync(
			pushStore(user).path,
			JSON.stringify([
				{
					id: user,
					fid: user + "_fixture_installation",
					platform: "web",
					binding: "fixture",
					afterId: 0,
					failures: 0,
					retryAt: 0,
				},
			]),
		)
		postUserNotification({ message: "One" }, chatStore(user))
	}
	await saveProfiles([
		{ id: "blocked", label: "Blocked" },
		{ id: "healthy", label: "Healthy" },
	])
	const blocked = pushStore("blocked")
	let retained = false
	sender.send.mockImplementation((row) => {
		if (row.id === "blocked") {
			renameSync(blocked.path, blocked.path + ".retained")
			retained = true
		}
		return Promise.resolve()
	})
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	try {
		startPushDelivery()
		await vi.waitFor(() => expect(sender.send).toHaveBeenCalledTimes(2))
		postUserNotification({ message: "Two" }, chatStore("healthy"))
		await vi.advanceTimersByTimeAsync(15001)
		await vi.waitFor(() => expect(sender.send).toHaveBeenCalledTimes(3))
		expect(sender.send.mock.calls.filter(([row]) => row.id === "blocked")).toHaveLength(1)
		let stopped = false
		const stopping = stopPushDelivery().then(() => {
			stopped = true
		})
		await Promise.resolve()
		expect(stopped).toBe(false)
		renameSync(blocked.path + ".retained", blocked.path)
		retained = false
		await vi.advanceTimersByTimeAsync(250)
		await stopping
		expect(blocked.read()[0].afterId).toBeGreaterThan(0)
		expect(warning).toHaveBeenCalled()
	} finally {
		if (retained) renameSync(blocked.path + ".retained", blocked.path)
		await vi.advanceTimersByTimeAsync(250)
		await stopPushDelivery()
		warning.mockRestore()
	}
})

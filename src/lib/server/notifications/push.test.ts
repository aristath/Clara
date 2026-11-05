import { beforeEach, expect, it } from "vitest"
import { readFileSync, writeFileSync } from "node:fs"
import { createHash, generateKeyPairSync, sign } from "node:crypto"
import { createRequestCookies } from "../../../server/cookies"
import { setAuthCookies } from "../core/auth-test-support"
import { ensureUserDir, saveProfiles } from "../core/users-test-support"
import { buildPairedDevicesStore } from "../mobile/devices-test-support"
import { CLARA_DIR } from "../core/paths"
import { chatStore } from "../chat/file-store"
import { resetTestChatFiles } from "../chat/file-test-support"
import { postUserNotification } from "./system-channel"
import { pushStore, type PushSubscription } from "./push-store"
import { pushSubscriptionActive, registerPush, removeBrowserPushOnLogout, removePush } from "./push"
import { POST, GET } from "../../../server/routes/api/push/subscriptions/route"
import { beginDeviceAuthentication, finishDeviceAuthentication, redeemWebHandoff } from "../mobile/access-test-support"
import { issuePairingToken } from "../mobile/pairing-test-support"
import type { RequestEvent } from "../http-kit"
const clientId = "installation_test_1234"
const cookies = (userId = "push-one") => {
	const value = createRequestCookies(null)
	setAuthCookies(value, userId)
	return value
}
const row = (changes: Partial<PushSubscription> = {}): PushSubscription => ({
	id: "endpoint",
	fid: "firebase_installation_1",
	platform: "web",
	binding: "session",
	afterId: 0,
	failures: 0,
	retryAt: 0,
	...changes,
})
beforeEach(async () => {
	for (const user of ["push-one", "push-two"]) {
		ensureUserDir(user)
		writeFileSync(pushStore(user).path, "[]\n")
		resetTestChatFiles(chatStore(user))
	}
	await saveProfiles([
		{ id: "push-one", label: "One" },
		{ id: "push-two", label: "Two" },
	])
})
it("preserves a damaged registry and keeps notification history usable", () => {
	const store = pushStore("push-one")
	writeFileSync(store.path, "damaged")
	expect(() => store.read()).toThrow()
	expect(readFileSync(store.path, "utf8")).toBe("damaged")
	expect(postUserNotification({ message: "Still saved" }, chatStore("push-one")).messageId).toBeGreaterThan(0)
})
it("starts at current history, retains pending cursors on renewal and transfers an installation between profiles", async () => {
	const first = cookies(),
		input = { id: clientId, fid: "firebase_installation_1", platform: "web", userId: "push-one" }
	const baseline = postUserNotification({ message: "Old" }, chatStore("push-one"))
	const registered = await registerPush("push-one", input, first)
	expect(registered.afterId).toBe(baseline.messageId)
	postUserNotification({ message: "New" }, chatStore("push-one"))
	expect((await registerPush("push-one", input, first)).afterId).toBe(baseline.messageId)
	await registerPush("push-two", { ...input, userId: "push-two" }, cookies("push-two"))
	expect(pushStore("push-one").read()).toEqual([])
	expect(pushStore("push-two").read()).toHaveLength(1)
})
it("binds unsubscribe and display checks to the current authenticated session", async () => {
	const first = cookies(),
		second = cookies()
	const registered = await registerPush(
		"push-one",
		{ id: clientId, fid: "firebase_installation_1", platform: "web", userId: "push-one" },
		first,
	)
	removePush("push-one", clientId, second)
	expect(pushStore("push-one").read()).toHaveLength(1)
	const event = {
		request: new Request("http://localhost/api/push/subscriptions"),
		params: {},
		locals: { userId: "push-one" },
		cookies: first,
		url: new URL(`http://localhost/api/push/subscriptions?id=${registered.id}&binding=old-session`),
	} as RequestEvent
	expect(await (await GET(event)).json()).toEqual({ active: false })
	event.url.searchParams.set("binding", registered.binding)
	expect(await (await GET(event)).json()).toEqual({ active: true })
	removeBrowserPushOnLogout("push-one", first)
	expect(pushStore("push-one").read()).toEqual([])
})
it("rejects Android registration through a desktop session and suppresses revoked, expired and re-paired devices", async () => {
	const request = new Request("http://localhost/api/push/subscriptions", {
		method: "POST",
		body: JSON.stringify({ id: clientId, fid: "firebase_installation_1", platform: "android" }),
	})
	await expect(
		POST({ locals: { userId: "push-one" }, cookies: cookies(), request, url: new URL(request.url), params: {} }),
	).rejects.toMatchObject({ status: 403 })
	const devices = buildPairedDevicesStore(CLARA_DIR),
		id = devices.registerDevice("notification-test-key", "Phone", "push-one")!
	const subscription = row({
		deviceId: id,
		binding: devices.deviceBinding(id)!.binding,
	})
	writeFileSync(pushStore("push-one").path, JSON.stringify([subscription]))
	const active = (userId = "push-one") => pushSubscriptionActive(userId, subscription.id, subscription.binding, null)
	expect(active()).toBe(true)
	expect(active("push-two")).toBe(false)
	devices.revokeDevice(id)
	expect(active()).toBe(false)
	devices.repairDevice("notification-test-key", "Phone", "push-one")
	expect(active()).toBe(false)
	const expired = row({ expiresAt: 100 })
	writeFileSync(pushStore("push-one").path, JSON.stringify([expired]))
	expect(pushSubscriptionActive("push-one", expired.id, expired.binding, null)).toBe(false)
})
it("registers a real paired Android session with the unchanged native binding and invalidates it on rotation", async () => {
	const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
	const publicKey = keys.publicKey.export({ type: "spki", format: "der" }).toString("base64")
	const pair = () => {
		const c = beginDeviceAuthentication({ publicKey, pairingToken: issuePairingToken("push-one").token })
		const result = finishDeviceAuthentication({
			id: c.id,
			signature: sign("sha256", Buffer.from(c.message), keys.privateKey).toString("base64"),
		})
		const jar = createRequestCookies(null)
		redeemWebHandoff(result.handoff, jar)
		return jar
	}
	const first = pair()
	const input = { id: clientId, fid: "firebase_installation_1", platform: "android" }
	const registered = await registerPush("push-one", input, first)
	const { SHARED_DIR } = await import("../core/paths")
	const record = JSON.parse(readFileSync(`${SHARED_DIR}/paired-devices.json`, "utf8")) as {
		devices: {
			id: number
			token: string
		}[]
	}
	const device = record.devices.find((d: { id: number }) => d.id === registered.deviceId)
	expect(registered.binding).toBe(createHash("sha256").update(device!.token).digest("hex"))
	expect(pushSubscriptionActive("push-one", registered.id, registered.binding, null)).toBe(true)
	const next = pair()
	expect(pushSubscriptionActive("push-one", registered.id, registered.binding, null)).toBe(false)
	const renewed = await registerPush("push-one", input, next)
	expect(renewed.binding).not.toBe(registered.binding)
	expect(pushSubscriptionActive("push-one", renewed.id, renewed.binding, null)).toBe(true)
	buildPairedDevicesStore(CLARA_DIR).revokeDevice(renewed.deviceId!)
	expect(pushSubscriptionActive("push-one", renewed.id, renewed.binding, null)).toBe(false)
})

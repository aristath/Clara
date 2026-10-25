import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { generateKeyPairSync, sign } from "node:crypto"
import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { buildPairedDevicesStore } from "./devices"
import { SecurityFiles } from "../core/security-records"
import { issuePairingToken } from "./pairing"
import { createRequestCookies } from "../../../server/cookies"

const state = vi.hoisted(() => ({ store: null as ReturnType<typeof buildPairedDevicesStore> | null }))
vi.mock("../core/app-store", () => ({ getAppHandle: () => state.store! }))
import {
	AUTH_CHALLENGE_MS,
	AUTH_DOMAIN,
	DEVICE_COOKIE,
	DEVICE_SESSION_SECONDS,
	WEB_HANDOFF_MS,
	authenticatedDevice,
	beginDeviceAuthentication,
	finishDeviceAuthentication,
	logoutDevice,
	redeemWebHandoff,
} from "./access"

// Loading every HTTP route is suite setup, not part of the handoff’s five-second deadline.
let createApp: typeof import("../../../server/app").createApp
beforeAll(async () => {
	;({ createApp } = await import("../../../server/app"))
}, 30_000)

let directory: string
const now = 10_000
const deviceKey = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" })
type Keys = ReturnType<typeof deviceKey>
const keyText = (keys: Keys) => keys.publicKey.export({ type: "spki", format: "der" }).toString("base64")
function challenge(keys: Keys, pairingToken?: string) {
	return beginDeviceAuthentication(
		{ publicKey: keyText(keys), label: "Test phone", ...(pairingToken ? { pairingToken } : {}) },
		now,
	)
}
function response(keys: Keys, value: { id: string; message: string }) {
	return { id: value.id, signature: sign("sha256", Buffer.from(value.message), keys.privateKey).toString("base64") }
}
function pair(keys = deviceKey(), user = "user-1") {
	const token = issuePairingToken(user, now).token
	const c = challenge(keys, token)
	return { keys, token, c, result: finishDeviceAuthentication(response(keys, c), now) }
}
function cookiesFor(handoff: string) {
	const cookies = createRequestCookies(null)
	redeemWebHandoff(handoff, cookies, now)
	return cookies
}
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "clara-mobile-auth-"))
	mkdirSync(join(directory, "shared"))
	state.store = buildPairedDevicesStore(new SecurityFiles(directory))
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

describe("paired web access", () => {
	it("pairs the QR profile, creates a secure browser session, and authenticates after storage reopening", () => {
		const { keys, result } = pair(undefined, "second-profile")
		expect(result.userId).toBe("second-profile")
		const cookies = cookiesFor(result.handoff)
		expect(cookies.responseHeaders()[0]).toContain("HttpOnly; Secure; SameSite=Strict")
		expect(cookies.responseHeaders()[0]).toContain("Path=/")
		expect(authenticatedDevice(cookies, now)).toMatchObject({ user: "second-profile", label: "Test phone" })
		state.store = buildPairedDevicesStore(new SecurityFiles(directory))
		expect(authenticatedDevice(cookies, now)).toMatchObject({ user: "second-profile" })
		const renewal = challenge(keys)
		const next = finishDeviceAuthentication(response(keys, renewal), now)
		expect(authenticatedDevice(cookiesFor(next.handoff), now)?.user).toBe("second-profile")
		expect(Object.keys(next).sort()).toEqual(["expiresAt", "handoff", "userId"])
	})
	it("consumes challenges, pairing tokens and browser handoffs exactly once", () => {
		const { keys, token, c, result } = pair()
		expect(c.message.startsWith(AUTH_DOMAIN)).toBe(true)
		expect(() => finishDeviceAuthentication(response(keys, c), now)).toThrow("already used")
		// A valid signature for a new key still cannot reuse the QR token.
		const different = deviceKey()
		const again = challenge(different, token)
		expect(() => finishDeviceAuthentication(response(different, again), now)).toThrow("already used")
		cookiesFor(result.handoff)
		expect(() => cookiesFor(result.handoff)).toThrow("already used")
	})
	it("rejects signatures made by another device and burns the attempted challenge", () => {
		const keys = deviceKey(),
			c = challenge(keys, issuePairingToken("user-1", now).token)
		expect(() => finishDeviceAuthentication(response(deviceKey(), c), now)).toThrow("signature rejected")
		expect(() => finishDeviceAuthentication(response(keys, c), now)).toThrow("already used")
	})
	it("expires authentication, handoffs and sessions, while allowing device-key renewal", () => {
		const expired = deviceKey(),
			c = challenge(expired, issuePairingToken("user-1", now).token)
		expect(() => finishDeviceAuthentication(response(expired, c), now + AUTH_CHALLENGE_MS)).toThrow("expired")
		const a = pair()
		expect(() => redeemWebHandoff(a.result.handoff, createRequestCookies(null), now + WEB_HANDOFF_MS)).toThrow(
			"expired",
		)
		const b = pair(),
			cookies = cookiesFor(b.result.handoff)
		expect(authenticatedDevice(cookies, now + DEVICE_SESSION_SECONDS * 1000)).toBeNull()
		const renewed = challenge(b.keys)
		expect(finishDeviceAuthentication(response(b.keys, renewed), now).userId).toBe("user-1")
	})
	it("rejects tampering, wrong cookie identity, revocation and a stale handoff after re-pairing", () => {
		const { keys, result } = pair(),
			cookies = cookiesFor(result.handoff)
		const raw = cookies.get(DEVICE_COOKIE)!
		const [payload, mac] = raw.split(".")
		const tampered = Buffer.from(
			JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), user: "someone-else" }),
		).toString("base64url")
		expect(authenticatedDevice(createRequestCookies(`${DEVICE_COOKIE}=${tampered}.${mac}`), now)).toBeNull()
		const next = finishDeviceAuthentication(response(keys, challenge(keys)), now)
		state.store!.revokeDevice(authenticatedDevice(cookies, now)!.id)
		expect(authenticatedDevice(cookies, now)).toBeNull()
		expect(() => cookiesFor(next.handoff)).toThrow("changed")
		expect(() => finishDeviceAuthentication(response(keys, challenge(keys)), now)).toThrow("revoked")
		const repaired = pair(keys)
		expect(authenticatedDevice(cookies, now)).toBeNull()
		expect(authenticatedDevice(cookiesFor(repaired.result.handoff), now)?.user).toBe("user-1")
	})
	it("explicit logout revokes the identity instead of allowing silent native login", () => {
		const { keys, result } = pair(),
			cookies = cookiesFor(result.handoff)
		// Use real time for the public logout entry point.
		vi.spyOn(Date, "now").mockReturnValue(now + DEVICE_SESSION_SECONDS * 1000 + 1)
		try {
			logoutDevice(cookies)
		} finally {
			vi.restoreAllMocks()
		}
		expect(cookies.get(DEVICE_COOKIE)).toBeUndefined()
		expect(() => finishDeviceAuthentication(response(keys, challenge(keys)), now)).toThrow("revoked")
	})
	it("rejects unsupported keys and malformed authentication input", () => {
		const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 })
			.publicKey.export({ type: "spki", format: "der" })
			.toString("base64")
		for (const publicKey of [null, "broken", rsa])
			expect(() => beginDeviceAuthentication({ publicKey }, now)).toThrow()
		expect(() =>
			beginDeviceAuthentication({ publicKey: keyText(deviceKey()), pairingToken: "short" }, now),
		).toThrow()
	})
})

it("runs the browser handoff through the real HTTP routes and invalidates web access on logout", async () => {
	const app = createApp(),
		keys = deviceKey()
	const post = (path: string, body: unknown) =>
		app.request(`https://clara.example${path}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		})
	for (const body of [null, [], "invalid"]) expect((await post("/api/mobile/challenge", body)).status).toBe(400)
	const token = issuePairingToken("user-1").token
	const first = await post("/api/mobile/challenge", { publicKey: keyText(keys), pairingToken: token })
	expect(first.status).toBe(200)
	const c = (await first.json()) as { id: string; message: string }
	const authenticated = await post("/api/mobile/authenticate", response(keys, c))
	expect(authenticated.status).toBe(200)
	const result = (await authenticated.json()) as { handoff: string }
	const session = await app.request("https://clara.example/api/mobile/session", {
		method: "POST",
		body: new URLSearchParams({ handoff: result.handoff }).toString(),
	})
	expect(session.status).toBe(303)
	expect(session.headers.get("Location")).toBe("/app/chat")
	const cookie = session.headers
		.getSetCookie()
		.find((value) => value.startsWith(DEVICE_COOKIE + "="))!
		.split(";")[0]
	const status = await app.request("https://clara.example/api/auth/status", { headers: { Cookie: cookie } })
	expect(await status.json()).toMatchObject({ authenticated: true, activeUserId: "user-1" })
	expect(
		(await app.request("https://clara.example/api/auth/logout", { method: "POST", headers: { Cookie: cookie } }))
			.status,
	).toBe(200)
	const after = await app.request("https://clara.example/api/auth/status", { headers: { Cookie: cookie } })
	expect(await after.json()).toMatchObject({ authenticated: false })
})

it("rejects a paired identity whose profile is no longer available", async () => {
	const keys = deviceKey()
	const c = beginDeviceAuthentication({
		publicKey: keyText(keys),
		pairingToken: issuePairingToken("removed-profile").token,
	})
	const result = await createApp().request("https://clara.example/api/mobile/authenticate", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(response(keys, c)),
	})
	expect(result.status).toBe(401)
	expect(state.store!.findDeviceByPubkey(keyText(keys))).toBeNull()
})

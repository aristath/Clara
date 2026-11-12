import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { generateKeyPairSync, sign } from "node:crypto"
import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { buildPairedDevicesStore } from "./devices-test-support"
import { createRequestCookies } from "../../../server/cookies"

import {
	issuePairingToken,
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
} from "./access-test-support"

let directory: string
let store: ReturnType<typeof buildPairedDevicesStore>
const now = 10_000
const deviceKey = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" })
type Keys = ReturnType<typeof deviceKey>
const keyText = (keys: Keys) => keys.publicKey.export({ type: "spki", format: "der" }).toString("base64")
function challenge(keys: Keys, pairingToken?: string) {
	return beginDeviceAuthentication(
		directory,
		{ publicKey: keyText(keys), label: "Test phone", ...(pairingToken ? { pairingToken } : {}) },
		now,
	)
}
function response(keys: Keys, value: { id: string; message: string }) {
	return { id: value.id, signature: sign("sha256", Buffer.from(value.message), keys.privateKey).toString("base64") }
}
function pair(keys = deviceKey(), user = "user-1") {
	const token = issuePairingToken(directory, user, now).token
	const c = challenge(keys, token)
	return { keys, token, c, result: finishDeviceAuthentication(directory, response(keys, c), now) }
}
function cookiesFor(handoff: string) {
	const cookies = createRequestCookies(null)
	redeemWebHandoff(directory, handoff, cookies, now)
	return cookies
}
beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "clara-mobile-auth-"))
	mkdirSync(join(directory, "shared"))
	store = buildPairedDevicesStore(directory)
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

describe("paired web access", () => {
	it("pairs the QR profile, creates a secure browser session, and authenticates after storage reopening", () => {
		const { keys, result } = pair(undefined, "second-profile")
		expect(result.userId).toBe("second-profile")
		const cookies = cookiesFor(result.handoff)
		expect(cookies.responseHeaders()[0]).toContain("HttpOnly; Secure; SameSite=Strict")
		expect(cookies.responseHeaders()[0]).toContain("Path=/")
		expect(authenticatedDevice(directory, cookies, now)).toMatchObject({
			user: "second-profile",
			label: "Test phone",
		})
		store = buildPairedDevicesStore(directory)
		expect(authenticatedDevice(directory, cookies, now)).toMatchObject({ user: "second-profile" })
		const renewal = challenge(keys)
		const next = finishDeviceAuthentication(directory, response(keys, renewal), now)
		expect(authenticatedDevice(directory, cookiesFor(next.handoff), now)?.user).toBe("second-profile")
		expect(Object.keys(next).sort()).toEqual(["expiresAt", "handoff", "userId"])
	})
	it("consumes challenges, pairing tokens and browser handoffs exactly once", () => {
		const { keys, token, c, result } = pair()
		expect(c.message.startsWith(AUTH_DOMAIN)).toBe(true)
		expect(() => finishDeviceAuthentication(directory, response(keys, c), now)).toThrow("already used")
		// A valid signature for a new key still cannot reuse the QR token.
		const different = deviceKey()
		const again = challenge(different, token)
		expect(() => finishDeviceAuthentication(directory, response(different, again), now)).toThrow("already used")
		cookiesFor(result.handoff)
		expect(() => cookiesFor(result.handoff)).toThrow("already used")
	})
	it("rejects signatures made by another device and burns the attempted challenge", () => {
		const keys = deviceKey(),
			c = challenge(keys, issuePairingToken(directory, "user-1", now).token)
		expect(() => finishDeviceAuthentication(directory, response(deviceKey(), c), now)).toThrow("signature rejected")
		expect(() => finishDeviceAuthentication(directory, response(keys, c), now)).toThrow("already used")
	})
	it("expires authentication, handoffs and sessions, while allowing device-key renewal", () => {
		const expired = deviceKey(),
			c = challenge(expired, issuePairingToken(directory, "user-1", now).token)
		expect(() => finishDeviceAuthentication(directory, response(expired, c), now + AUTH_CHALLENGE_MS)).toThrow(
			"expired",
		)
		const a = pair()
		expect(() =>
			redeemWebHandoff(directory, a.result.handoff, createRequestCookies(null), now + WEB_HANDOFF_MS),
		).toThrow("expired")
		const b = pair(),
			cookies = cookiesFor(b.result.handoff)
		expect(authenticatedDevice(directory, cookies, now + DEVICE_SESSION_SECONDS * 1000)).toBeNull()
		const renewed = challenge(b.keys)
		expect(finishDeviceAuthentication(directory, response(b.keys, renewed), now).userId).toBe("user-1")
	})
	it("rejects tampering, wrong cookie identity, revocation and a stale handoff after re-pairing", () => {
		const { keys, result } = pair(),
			cookies = cookiesFor(result.handoff)
		const raw = cookies.get(DEVICE_COOKIE)!
		const [payload, mac] = raw.split(".")
		const tampered = Buffer.from(
			JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), user: "someone-else" }),
		).toString("base64url")
		expect(
			authenticatedDevice(directory, createRequestCookies(`${DEVICE_COOKIE}=${tampered}.${mac}`), now),
		).toBeNull()
		const next = finishDeviceAuthentication(directory, response(keys, challenge(keys)), now)
		store!.revokeDevice(authenticatedDevice(directory, cookies, now)!.id)
		expect(authenticatedDevice(directory, cookies, now)).toBeNull()
		expect(() => cookiesFor(next.handoff)).toThrow("changed")
		expect(() => finishDeviceAuthentication(directory, response(keys, challenge(keys)), now)).toThrow("revoked")
		const repaired = pair(keys)
		expect(authenticatedDevice(directory, cookies, now)).toBeNull()
		expect(authenticatedDevice(directory, cookiesFor(repaired.result.handoff), now)?.user).toBe("user-1")
	})
	it("explicit logout revokes the identity instead of allowing silent native login", () => {
		const { keys, result } = pair(),
			cookies = cookiesFor(result.handoff)
		// Use real time for the public logout entry point.
		vi.spyOn(Date, "now").mockReturnValue(now + DEVICE_SESSION_SECONDS * 1000 + 1)
		try {
			logoutDevice(directory, cookies)
		} finally {
			vi.restoreAllMocks()
		}
		expect(cookies.get(DEVICE_COOKIE)).toBeUndefined()
		expect(() => finishDeviceAuthentication(directory, response(keys, challenge(keys)), now)).toThrow("revoked")
	})
	it("rejects unsupported keys and malformed authentication input", () => {
		const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 })
			.publicKey.export({ type: "spki", format: "der" })
			.toString("base64")
		for (const publicKey of [null, "broken", rsa])
			expect(() => beginDeviceAuthentication(directory, { publicKey }, now)).toThrow()
		expect(() =>
			beginDeviceAuthentication(directory, { publicKey: keyText(deviceKey()), pairingToken: "short" }, now),
		).toThrow()
	})
})

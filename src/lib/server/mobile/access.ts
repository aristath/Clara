import { createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto"
import { getAppHandle } from "../core/app-store"
import { consumePairingToken } from "../edge/pairing"
import type { PairedDevice } from "../edge/devices"
import { error, type Cookies } from "../http-kit"

export const DEVICE_COOKIE = "__Host-clara_device"
export const DEVICE_SESSION_SECONDS = 60 * 60
export const AUTH_CHALLENGE_MS = 60_000
export const WEB_HANDOFF_MS = 30_000
export const AUTH_DOMAIN = "clara-web-auth-v1\n"
interface Challenge {
	key: string
	label: string
	pairingToken?: string
	message: string
	expires: number
}
interface Handoff {
	deviceId: number
	generation: string
	expires: number
}
const challenges = new Map<string, Challenge>()
const handoffs = new Map<string, Handoff>()
const base64 = /^[A-Za-z0-9+/]+={0,2}$/
const opaque = /^[A-Za-z0-9_-]{40,100}$/
const fresh = () => randomBytes(32).toString("base64url")
const generation = (secret: string) => createHmac("sha256", secret).update("web-session-generation").digest("base64url")
function prune<T extends { expires: number }>(entries: Map<string, T>, now: number) {
	for (const [key, value] of entries) if (value.expires <= now) entries.delete(key)
}
function publicKey(value: unknown): string {
	if (typeof value !== "string" || value.length > 256 || !base64.test(value)) error(400, "Invalid device key")
	try {
		const key = createPublicKey({ key: Buffer.from(value, "base64"), format: "der", type: "spki" })
		if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1")
			error(400, "Device key must use P-256")
		return key.export({ format: "der", type: "spki" }).toString("base64")
	} catch {
		error(400, "Invalid device key")
	}
}
export function beginDeviceAuthentication(
	input: {
		publicKey?: unknown
		label?: unknown
		pairingToken?: unknown
	},
	now = Date.now(),
) {
	const key = publicKey(input.publicKey)
	const label = typeof input.label === "string" ? input.label.trim() : "Android"
	if (
		!label ||
		label.length > 100 ||
		[...label].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
	)
		error(400, "Invalid device label")
	if (
		input.pairingToken !== undefined &&
		(typeof input.pairingToken !== "string" || !opaque.test(input.pairingToken))
	)
		error(400, "Invalid pairing authorization")
	prune(challenges, now)
	if (challenges.size >= 1024) error(429, "Too many authentication attempts")
	const id = fresh(),
		message = AUTH_DOMAIN + fresh()
	challenges.set(id, {
		key,
		label,
		pairingToken: input.pairingToken,
		message,
		expires: now + AUTH_CHALLENGE_MS,
	})
	return { id, message, expiresAt: now + AUTH_CHALLENGE_MS }
}
export function finishDeviceAuthentication(input: { id?: unknown; signature?: unknown }, now = Date.now()) {
	if (
		typeof input.id !== "string" ||
		typeof input.signature !== "string" ||
		input.signature.length > 256 ||
		!base64.test(input.signature)
	)
		error(400, "Invalid authentication response")
	const challenge = challenges.get(input.id)
	challenges.delete(input.id)
	if (!challenge || challenge.expires <= now) error(401, "Authentication challenge expired or already used")
	const valid = verify(
		"sha256",
		Buffer.from(challenge.message),
		{
			key: Buffer.from(challenge.key, "base64"),
			format: "der",
			type: "spki",
		},
		Buffer.from(input.signature, "base64"),
	)
	if (!valid) error(401, "Device signature rejected")
	const devices = getAppHandle()
	let device = devices.findDeviceByPubkey(challenge.key)
	if (challenge.pairingToken) {
		const userId = consumePairingToken(challenge.pairingToken, now)
		if (!userId) error(401, "Pairing authorization expired or already used")
		if (!devices.repairDevice(challenge.key, challenge.label, userId))
			devices.registerDevice(challenge.key, challenge.label, userId)
		device = devices.findDeviceByPubkey(challenge.key)
	}
	if (!device) error(401, "Device is not paired or has been revoked")
	devices.touchLastSeen(challenge.key)
	const row = devices.getDevice(device.id)!
	// Only the server sees the registry's long-lived random secret.
	const secret = deviceSecret(row.id)
	prune(handoffs, now)
	const handoff = fresh()
	handoffs.set(handoff, { deviceId: row.id, generation: generation(secret), expires: now + WEB_HANDOFF_MS })
	return { handoff, expiresAt: now + WEB_HANDOFF_MS, userId: row.user }
}
function deviceSecret(id: number): string {
	// The public facade deliberately omits secrets; use its single security owner.
	const device = getAppHandle().deviceSessionSecret(id)
	if (!device) error(401, "Device is not paired or has been revoked")
	return device
}
function equal(a: string, b: string): boolean {
	const left = Buffer.from(a),
		right = Buffer.from(b)
	return left.length === right.length && timingSafeEqual(left, right)
}
export function redeemWebHandoff(value: unknown, cookies: Cookies, now = Date.now()): PairedDevice {
	if (typeof value !== "string" || !opaque.test(value)) error(401, "Invalid browser handoff")
	const handoff = handoffs.get(value)
	handoffs.delete(value)
	if (!handoff || handoff.expires <= now) error(401, "Browser handoff expired or already used")
	const device = getAppHandle().getDevice(handoff.deviceId)
	if (!device || device.revoked || !equal(handoff.generation, generation(deviceSecret(device.id))))
		error(401, "Device authorization changed")
	const payload = Buffer.from(
		JSON.stringify({
			id: device.id,
			user: device.user,
			expires: now + DEVICE_SESSION_SECONDS * 1000,
			nonce: fresh(),
		}),
	).toString("base64url")
	const signature = createHmac("sha256", deviceSecret(device.id)).update(payload).digest("base64url")
	cookies.set(DEVICE_COOKIE, `${payload}.${signature}`, {
		path: "/",
		secure: true,
		httpOnly: true,
		sameSite: "strict",
		maxAge: DEVICE_SESSION_SECONDS,
	})
	// Never let a prior desktop profile override this paired session.
	cookies.delete("clara_auth", { path: "/" })
	cookies.delete("clara_user", { path: "/" })
	return device
}
export function authenticatedDevice(cookies: Cookies, now = Date.now()): PairedDevice | null {
	return readDeviceCookie(cookies, now)
}
function readDeviceCookie(cookies: Cookies, now: number, allowExpired = false): PairedDevice | null {
	const raw = cookies.get(DEVICE_COOKIE)
	if (!raw || raw.length > 2048) return null
	try {
		const [payload, signature, extra] = raw.split(".")
		if (!payload || !signature || extra !== undefined) return null
		const value = JSON.parse(Buffer.from(payload, "base64url").toString()) as {
			id?: unknown
			user?: unknown
			expires?: unknown
		}
		if (
			!Number.isSafeInteger(value.id) ||
			typeof value.expires !== "number" ||
			!Number.isSafeInteger(value.expires) ||
			(!allowExpired && value.expires <= now)
		)
			return null
		const device = getAppHandle().getDevice(value.id as number)
		if (!device || device.revoked || device.user !== value.user) return null
		const expected = createHmac("sha256", deviceSecret(device.id)).update(payload).digest("base64url")
		return equal(signature, expected) ? device : null
	} catch {
		return null
	}
}
export function logoutDevice(cookies: Cookies): void {
	const device = readDeviceCookie(cookies, Date.now(), true)
	if (device) getAppHandle().revokeDevice(device.id)
	cookies.delete(DEVICE_COOKIE, { path: "/" })
}

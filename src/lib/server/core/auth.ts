import { authenticatedDevice, DEVICE_COOKIE } from "../mobile/access"
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import type { Cookies } from "$lib/server/http-kit"
import type { UserProfileDetails } from "$lib/types/user"
import { authCall } from "./auth-engine.ts"
import { seedSoul } from "./identity"
import { ensureUserDir, requireUserId } from "./users.ts"

const AUTH_COOKIE_NAME = "clara_auth"
export const USER_COOKIE_NAME = "clara_user"

const AUTH_SESSION_TTL_SECONDS = 60 * 60 * 24 * 365
const AUTH_SESSION_TTL_MS = AUTH_SESSION_TTL_SECONDS * 1000
interface LoginFailure {
	ok: false
	status: "invalid" | "locked"
	remainingAttempts: number
	lockedUntil: number | null
}

interface LoginSuccess {
	ok: true
	userId: string
}

export type LoginResult = LoginSuccess | LoginFailure

export async function loginWithPin(rawUserId: string, rawPin: unknown, now = Date.now()): Promise<LoginResult> {
	const result = authCall<LoginResult>("login", {
		user: rawUserId,
		pin: rawPin,
		loginNow: Number.isFinite(now) ? now : String(now),
	})
	if (!result.ok) return result
	const userId = result.userId
	ensureUserDir(userId)
	await new Promise<void>((resolve) => {
		// Await healthy initialization, but let authentication finish when
		// identity recovery takes over. The seed retains its queued work.
		void seedSoul(userId, resolve).then(resolve, (err: unknown) => {
			console.warn("SOUL initialization deferred:", err instanceof Error ? err.message : String(err))
			resolve()
		})
	})
	return { ok: true, userId }
}

export async function authenticatedUserIdFromCookies(cookies: Cookies, now = Date.now()): Promise<string | null> {
	try {
		if (cookies.get(DEVICE_COOKIE)) {
			const device = authenticatedDevice(cookies, now)
			return device && (await currentUserProfileDetails(device.user)) ? device.user : null
		}
		const cookie = cookies.get(AUTH_COOKIE_NAME)
		if (!cookie) return null
		const session = parseSessionCookie(cookie)
		if (!session || session.expiresAt <= now || !verifySessionSignature(session)) return null
		return (await currentUserProfileDetails(session.userId)) ? session.userId : null
	} catch {
		// Unavailable browser credentials/profiles must not break independently
		// service-authenticated or public requests.
		return null
	}
}

export function setAuthCookies(cookies: Cookies, userId: string, now = Date.now()): void {
	const expiresAt = now + AUTH_SESSION_TTL_MS
	const nonce = randomBytes(16).toString("base64url")
	const signature = signSession(userId, expiresAt, nonce)
	const value = [userId, String(expiresAt), nonce, signature].join(".")
	cookies.set(AUTH_COOKIE_NAME, value, authCookieOptions())
	cookies.set(USER_COOKIE_NAME, userId, authCookieOptions())
}

export function clearAuthCookies(cookies: Cookies): void {
	cookies.delete(AUTH_COOKIE_NAME, { path: "/" })
	cookies.delete(USER_COOKIE_NAME, { path: "/" })
}

export async function currentUserProfileDetails(userId: string): Promise<UserProfileDetails | null> {
	return authCall("details", { user: userId })
}
export async function updateCurrentUserProfile(
	userId: string,
	input: { label?: unknown; pin?: unknown },
): Promise<UserProfileDetails> {
	return authCall("updateProfile", { user: userId, input })
}
function authCookieOptions() {
	return {
		path: "/",
		sameSite: "lax",
		secure: false,
		httpOnly: true,
		maxAge: AUTH_SESSION_TTL_SECONDS,
	} as const
}

interface ParsedSessionCookie {
	userId: string
	expiresAt: number
	nonce: string
	signature: string
}

function parseSessionCookie(value: string): ParsedSessionCookie | null {
	const [rawUserId, rawExpiresAt, nonce, signature] = value.split(".")
	if (!rawUserId || !rawExpiresAt || !nonce || !signature) return null
	let userId: string
	try {
		userId = requireUserId(rawUserId, "userId")
	} catch {
		return null
	}
	if (userId !== rawUserId) return null
	const expiresAt = Number(rawExpiresAt)
	if (!Number.isSafeInteger(expiresAt)) return null
	return { userId, expiresAt, nonce, signature }
}

function verifySessionSignature(session: ParsedSessionCookie): boolean {
	const expected = signSession(session.userId, session.expiresAt, session.nonce)
	const expectedBuffer = Buffer.from(expected)
	const actualBuffer = Buffer.from(session.signature)
	return expectedBuffer.length === actualBuffer.length && timingSafeEqual(expectedBuffer, actualBuffer)
}

function signSession(userId: string, expiresAt: number, nonce: string): string {
	return createHmac("sha256", authSecret()).update(`${userId}.${expiresAt}.${nonce}`).digest("base64url")
}

function authSecret(): string {
	return authCall("secret")
}

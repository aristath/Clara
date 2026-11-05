// Test-only predecessor input helpers. Production cookie/session decisions live
// in the Go application. Keep these signing inputs for compatibility comparisons.
import { createHmac, randomBytes } from "node:crypto"
import type { Cookies } from "$lib/server/http-kit"
import type { UserProfileDetails } from "$lib/types/user"
import { authCall } from "./auth-engine.ts"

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

export function loginWithPin(rawUserId: string, rawPin: unknown, now = Date.now()): LoginResult {
	return authCall<LoginResult>("login", {
		user: rawUserId,
		pin: rawPin,
		loginNow: Number.isFinite(now) ? now : String(now),
	})
}

export { authenticatedUserIdFromCookies } from "./auth"

export function setAuthCookies(cookies: Cookies, userId: string, now = Date.now()): void {
	const expiresAt = now + AUTH_SESSION_TTL_MS
	const nonce = randomBytes(16).toString("base64url")
	const signature = signSession(userId, expiresAt, nonce)
	const value = [userId, String(expiresAt), nonce, signature].join(".")
	cookies.set(AUTH_COOKIE_NAME, value, authCookieOptions())
	cookies.set(USER_COOKIE_NAME, userId, authCookieOptions())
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

function signSession(userId: string, expiresAt: number, nonce: string): string {
	return createHmac("sha256", authSecret()).update(`${userId}.${expiresAt}.${nonce}`).digest("base64url")
}

function authSecret(): string {
	return authCall("secret")
}

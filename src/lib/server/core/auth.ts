import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import type { Cookies } from "$lib/server/http-kit"
import type { UserProfileDetails } from "$lib/types/user"
import { getAppHandle } from "./app-db"
import { seedSoul } from "./identity"
import {
	ensureUserDir,
	loadProfileRecords,
	requireUserId,
	saveProfileRecords,
	type StoredUserProfile,
} from "./users.ts"

const AUTH_COOKIE_NAME = "clara_auth"
export const USER_COOKIE_NAME = "clara_user"

const AUTH_SECRET_SETTING_KEY = "auth_secret"
const AUTH_ATTEMPTS_SETTING_KEY = "auth_attempts"
const AUTH_SESSION_TTL_SECONDS = 60 * 60 * 24 * 365
const AUTH_SESSION_TTL_MS = AUTH_SESSION_TTL_SECONDS * 1000
const DEFAULT_PIN = "0000"
const PIN_PATTERN = /^\d{4}$/
const MAX_FAILED_ATTEMPTS = 3
const LOCKOUT_MS = 3 * 60 * 60 * 1000

interface AuthAttemptRecord {
	failures: number
	lockedUntil: number | null
	updatedAt: number
}

type AuthAttemptState = Record<string, AuthAttemptRecord>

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

function validatePin(value: unknown): string {
	if (typeof value !== "string" || !PIN_PATTERN.test(value)) throw new Error("PIN must be 4 digits")
	return value
}

export async function loginWithPin(rawUserId: string, rawPin: unknown, now = Date.now()): Promise<LoginResult> {
	const userId = requireUserId(rawUserId, "userId")
	const pin = validatePin(rawPin)
	const profile = await getProfileRecord(userId)
	if (!profile) return recordFailedLogin(userId, now)

	const attempts = readAuthAttempts()
	const current = attempts[userId]
	if (current?.lockedUntil && current.lockedUntil > now) {
		return {
			ok: false,
			status: "locked",
			remainingAttempts: 0,
			lockedUntil: current.lockedUntil,
		}
	}

	if (!verifyProfilePin(profile, pin)) return recordFailedLogin(userId, now)

	delete attempts[userId]
	writeAuthAttempts(attempts)
	ensureUserDir(userId)
	try {
		seedSoul(userId)
	} catch (err) {
		console.warn("SOUL initialization deferred:", err instanceof Error ? err.message : String(err))
	}
	return { ok: true, userId }
}

export async function authenticatedUserIdFromCookies(cookies: Cookies, now = Date.now()): Promise<string | null> {
	const cookie = cookies.get(AUTH_COOKIE_NAME)
	if (!cookie) return null
	const session = parseSessionCookie(cookie)
	if (!session || session.expiresAt <= now) return null
	if (!verifySessionSignature(session)) return null
	const profile = await getProfileRecord(session.userId)
	return profile ? session.userId : null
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
	const profile = await getProfileRecord(userId)
	return profile ? profileDetails(profile) : null
}

export async function updateCurrentUserProfile(
	userId: string,
	input: { label?: unknown; pin?: unknown },
): Promise<UserProfileDetails> {
	const id = requireUserId(userId, "userId")
	const records = await loadProfileRecords()
	const index = records.findIndex((profile) => profile.id === id)
	if (index < 0) throw new Error("Unknown user")

	const current = records[index]
	const label = input.label === undefined ? current.label : normalizeLabel(input.label)
	const pin = input.pin === undefined || input.pin === "" ? null : validatePin(input.pin)
	const updated: StoredUserProfile = {
		...current,
		label,
		...(pin ? hashPin(pin) : {}),
	}
	records[index] = updated
	await saveProfileRecords(records)
	return profileDetails(updated)
}

function normalizeLabel(value: unknown): string {
	if (typeof value !== "string") throw new Error("Name must be a string")
	const label = value.trim()
	if (!label) throw new Error("Name is required")
	return label
}

async function getProfileRecord(userId: string): Promise<StoredUserProfile | null> {
	const id = requireUserId(userId, "userId")
	const profiles = await loadProfileRecords()
	return profiles.find((profile) => profile.id === id) ?? null
}

function verifyProfilePin(profile: StoredUserProfile, pin: string): boolean {
	if (!profile.pinHash || !profile.pinSalt) return pin === DEFAULT_PIN
	return profile.pinHash === hashPinWithSalt(pin, profile.pinSalt)
}

function hashPin(pin: string): Pick<StoredUserProfile, "pinHash" | "pinSalt"> {
	const pinSalt = randomBytes(16).toString("base64url")
	return {
		pinSalt,
		pinHash: hashPinWithSalt(pin, pinSalt),
	}
}

function hashPinWithSalt(pin: string, salt: string): string {
	return createHash("sha256").update(`${salt}:${pin}`).digest("base64url")
}

function profileDetails(profile: StoredUserProfile): UserProfileDetails {
	return {
		id: profile.id,
		label: profile.label,
		pinConfigured: Boolean(profile.pinHash && profile.pinSalt),
	}
}

function recordFailedLogin(userId: string, now: number): LoginFailure {
	const attempts = readAuthAttempts()
	const current = attempts[userId]
	const failures = current?.lockedUntil && current.lockedUntil <= now ? 1 : (current?.failures ?? 0) + 1
	const lockedUntil = failures >= MAX_FAILED_ATTEMPTS ? now + LOCKOUT_MS : null
	attempts[userId] = {
		failures,
		lockedUntil,
		updatedAt: now,
	}
	writeAuthAttempts(attempts)
	return {
		ok: false,
		status: lockedUntil ? "locked" : "invalid",
		remainingAttempts: Math.max(0, MAX_FAILED_ATTEMPTS - failures),
		lockedUntil,
	}
}

function readAuthAttempts(): AuthAttemptState {
	const raw = getAppHandle().getAppSetting<AuthAttemptState>(AUTH_ATTEMPTS_SETTING_KEY)
	return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}
}

function writeAuthAttempts(state: AuthAttemptState): void {
	getAppHandle().setAppSetting(AUTH_ATTEMPTS_SETTING_KEY, state)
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
	const handle = getAppHandle()
	const existing = handle.getAppSetting<string>(AUTH_SECRET_SETTING_KEY)
	if (typeof existing === "string" && existing.length >= 32) return existing
	const created = randomBytes(32).toString("base64url")
	handle.setAppSetting(AUTH_SECRET_SETTING_KEY, created)
	return created
}

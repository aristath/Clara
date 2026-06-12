import { timingSafeEqual } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { firstNonEmpty } from "@clara/shared"
import { SHARED_DIR } from "./paths"
import { sanitizeUserId } from "./users"

export const SERVICE_TOKEN_HEADER = "x-clara-service-token"
export const SERVICE_USER_HEADER = "x-clara-service-user"
export const SERVICE_AUTH_CONFIG_PATH = join(SHARED_DIR, "service-auth.json")

export function serviceAuthToken(): string | null {
	try {
		const parsed = JSON.parse(readFileSync(SERVICE_AUTH_CONFIG_PATH, "utf8")) as { token?: unknown }
		const token = typeof parsed.token === "string" ? parsed.token.trim() : ""
		return token || null
	} catch {
		return null
	}
}

export function requireServiceAuthToken(): string {
	const token = serviceAuthToken()
	if (!token) throw new Error(`Missing service auth token at ${SERVICE_AUTH_CONFIG_PATH}`)
	return token
}

export function serviceAuthHeaders(userId?: string): Record<string, string> {
	return {
		[SERVICE_TOKEN_HEADER]: requireServiceAuthToken(),
		...(userId ? { [SERVICE_USER_HEADER]: userId } : {}),
	}
}

export function serviceUserIdFromRequest(request: Request): string | null {
	return firstNonEmpty(request.headers.get(SERVICE_USER_HEADER)) ?? null
}

export function resolveRequestUserId(input: {
	authenticatedUserId: string | null
	fallbackUserId: string
	request: Request
	serviceAuthenticated: boolean
}): string {
	const serviceUserId = input.serviceAuthenticated ? serviceUserIdFromRequest(input.request) : null
	// eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- `||` here intentionally lets an empty/whitespace-only authenticatedUserId fall through to the next source; `??` would keep "" and firstNonEmpty would trim, both altering the value handed to sanitizeUserId
	return sanitizeUserId(input.authenticatedUserId || serviceUserId || input.fallbackUserId)
}

export function isServiceRequestAuthenticated(request: Request, expectedToken = serviceAuthToken()): boolean {
	if (!expectedToken) return false
	return (
		tokenMatches(request.headers.get(SERVICE_TOKEN_HEADER), expectedToken) ||
		tokenMatches(bearerToken(request.headers.get("authorization")), expectedToken)
	)
}

function bearerToken(value: string | null): string | null {
	if (!value) return null
	const [scheme, token] = value.trim().split(/\s+/, 2)
	return scheme?.toLowerCase() === "bearer" ? (token ?? null) : null
}

function tokenMatches(candidate: string | null, expectedToken: string): boolean {
	const token = candidate?.trim() ?? ""
	if (!token || !expectedToken) return false
	const tokenBytes = Buffer.from(token)
	const expectedBytes = Buffer.from(expectedToken)
	if (tokenBytes.length !== expectedBytes.length) return false
	return timingSafeEqual(tokenBytes, expectedBytes)
}

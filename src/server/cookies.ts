import type { CookieOptions, Cookies } from "$lib/server/http-kit"

export interface RequestCookies extends Cookies {
	responseHeaders(): string[]
}

export function createRequestCookies(cookieHeader: string | null): RequestCookies {
	const values = parseCookieHeader(cookieHeader)
	const responseCookies: string[] = []

	return {
		get(name: string) {
			return values.get(name)
		},
		set(name: string, value: string, options: CookieOptions = {}) {
			values.set(name, value)
			responseCookies.push(serializeCookie(name, value, options))
		},
		delete(name: string, options: Pick<CookieOptions, "path"> = {}) {
			values.delete(name)
			responseCookies.push(
				serializeCookie(name, "", {
					path: options.path ?? "/",
					expires: new Date(0),
					maxAge: 0,
				}),
			)
		},
		responseHeaders() {
			return [...responseCookies]
		},
	}
}

function parseCookieHeader(header: string | null): Map<string, string> {
	const values = new Map<string, string>()
	if (!header) return values
	for (const part of header.split(";")) {
		const index = part.indexOf("=")
		if (index < 0) continue
		const name = part.slice(0, index).trim()
		const rawValue = part.slice(index + 1).trim()
		if (!name) continue
		values.set(name, decodeCookieValue(rawValue))
	}
	return values
}

function serializeCookie(name: string, value: string, options: CookieOptions): string {
	const parts = [`${name}=${encodeURIComponent(value)}`]
	if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.floor(options.maxAge)}`)
	if (options.expires) parts.push(`Expires=${options.expires.toUTCString()}`)
	if (options.path) parts.push(`Path=${options.path}`)
	if (options.httpOnly) parts.push("HttpOnly")
	if (options.secure) parts.push("Secure")
	if (options.sameSite) parts.push(`SameSite=${sameSiteValue(options.sameSite)}`)
	return parts.join("; ")
}

function sameSiteValue(value: CookieOptions["sameSite"]): string {
	if (value === "strict") return "Strict"
	if (value === "none") return "None"
	return "Lax"
}

function decodeCookieValue(value: string): string {
	try {
		return decodeURIComponent(value)
	} catch {
		return value
	}
}

export interface CookieOptions {
	path?: string
	sameSite?: "strict" | "lax" | "none"
	secure?: boolean
	httpOnly?: boolean
	maxAge?: number
	expires?: Date
}

export interface Cookies {
	get(name: string): string | undefined
	set(name: string, value: string, options?: CookieOptions): void
	delete(name: string, options?: Pick<CookieOptions, "path">): void
}

export interface RequestEvent {
	request: Request
	url: URL
	params: Record<string, string>
	locals: { userId: string }
	cookies: Cookies
}

export type RequestHandler = (event: RequestEvent) => Response | Promise<Response>

export class HttpError extends Error {
	status: number
	body: unknown

	constructor(status: number, body: unknown = statusText(status)) {
		super(errorMessage(status, body))
		this.name = "HttpError"
		this.status = status
		this.body = body
	}
}

export class RedirectError extends Error {
	status: number
	location: string

	constructor(status: number, location: string) {
		super(`Redirect to ${location}`)
		this.name = "RedirectError"
		this.status = status
		this.location = location
	}
}

export function json(data: unknown, init?: ResponseInit): Response {
	const headers = new Headers(init?.headers)
	if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json")
	return new Response(JSON.stringify(data), { ...init, headers })
}

export function error(status: number, body?: unknown): never {
	throw new HttpError(status, errorBody(status, body))
}

export function redirect(status: number, location: string): never {
	throw new RedirectError(status, location)
}

export function isHttpError(value: unknown): value is HttpError {
	return (
		value instanceof HttpError ||
		Boolean(value && typeof value === "object" && "status" in value && "body" in value)
	)
}

export function isRedirectError(value: unknown): value is RedirectError {
	return (
		value instanceof RedirectError ||
		Boolean(value && typeof value === "object" && "status" in value && "location" in value)
	)
}

function statusText(status: number): string {
	return STATUS_TEXT[status] ?? "Error"
}

function errorBody(status: number, body: unknown): unknown {
	if (body === undefined) return { message: statusText(status) }
	if (typeof body === "string") return { message: body }
	return body
}

function errorMessage(status: number, body: unknown): string {
	if (typeof body === "string") return body
	if (body && typeof body === "object" && "message" in body) {
		const message = (body as { message?: unknown }).message
		if (typeof message === "string" && message) return message
	}
	return statusText(status)
}

const STATUS_TEXT: Record<number, string> = {
	400: "Bad Request",
	401: "Unauthorized",
	403: "Forbidden",
	404: "Not Found",
	409: "Conflict",
	413: "Payload Too Large",
	500: "Internal Server Error",
	503: "Service Unavailable",
}

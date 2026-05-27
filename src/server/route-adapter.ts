import type { Context } from "hono"
import { isHttpError, isRedirectError, json, type RequestEvent, type RequestHandler } from "$lib/server/http-kit"
import type { RequestCookies } from "./cookies"

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE"

export type RouteModule = Partial<Record<HttpMethod, RequestHandler>>

export interface AppBindings {
	Variables: {
		cookies: RequestCookies
		userId: string
	}
}

export async function dispatchRoute(c: Context<AppBindings>, handler: RequestHandler): Promise<Response> {
	const cookies = c.get("cookies")
	try {
		return await handler(requestEvent(c, cookies))
	} catch (err) {
		return responseFromThrown(err, c.req.path.startsWith("/api/"))
	}
}

export function responseFromThrown(err: unknown, preferJson: boolean): Response {
	if (isRedirectError(err)) {
		return new Response(null, {
			status: err.status,
			headers: { Location: err.location },
		})
	}
	if (isHttpError(err)) {
		const message = errorMessage(err.body, err.message)
		if (preferJson) return json({ message }, { status: err.status })
		return new Response(message, { status: err.status })
	}
	throw err
}

function requestEvent(c: Context<AppBindings>, cookies: RequestCookies): RequestEvent {
	return {
		request: c.req.raw,
		url: new URL(c.req.raw.url),
		params: c.req.param() as Record<string, string>,
		locals: { userId: c.get("userId") },
		cookies,
	}
}

export function withCookieHeaders(response: Response, cookies: RequestCookies): Response {
	const setCookies = cookies.responseHeaders()
	if (setCookies.length === 0) return response
	const headers = new Headers(response.headers)
	for (const cookie of setCookies) headers.append("Set-Cookie", cookie)
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	})
}

function errorMessage(body: unknown, fallback: string): string {
	if (typeof body === "string") return body
	if (body && typeof body === "object" && "message" in body) {
		const message = (body as { message?: unknown }).message
		if (typeof message === "string" && message) return message
	}
	return fallback
}

import { EXPECTED_USER_HEADER } from "@clara/shared"
import { Hono } from "hono"
import { authenticatedUserIdFromCookies, USER_COOKIE_NAME } from "$lib/server/core/auth"
import { currentUserId, runWithUserContext } from "$lib/server/core/users"
import { isServiceRequestAuthenticated, resolveRequestUserId } from "$lib/server/core/service-auth"
import { serveReactAppPath, serveRootStaticPath } from "$lib/server/web/react-app"
import { createRequestCookies } from "./cookies"
import { isLocalServiceRequest } from "./local-service-request"
import {
	dispatchRoute,
	responseFromThrown,
	withCookieHeaders,
	type AppBindings,
	type HttpMethod,
	type RouteModule,
} from "./route-adapter"

const routeModules = import.meta.glob("./routes/api/**/route.ts", { eager: true })
const methods: HttpMethod[] = ["GET", "POST", "PUT", "PATCH", "DELETE"]

export const app = createApp()

export function createApp(): Hono<AppBindings> {
	const hono = new Hono<AppBindings>()

	hono.use("*", async (c, next) => {
		const cookies = createRequestCookies(c.req.raw.headers.get("cookie"))
		c.set("cookies", cookies)

		const authenticatedUserId = await authenticatedUserIdFromCookies(cookies)
		const needsApiAuth = c.req.path.startsWith("/api/") && !isPublicApiRoute(c.req.path)
		const serviceAuthenticated =
			needsApiAuth &&
			(isServiceRequestAuthenticated(c.req.raw) ||
				(isLocalInternalApiRoute(c.req.path) && isLocalServiceRequest(c.req.raw)))
		if (needsApiAuth && !authenticatedUserId && !serviceAuthenticated) {
			return responseFromThrown({ status: 401, body: "Login required" }, true)
		}

		const userId = resolveRequestUserId({
			authenticatedUserId,
			fallbackUserId: currentUserId(),
			request: c.req.raw,
			serviceAuthenticated,
		})
		const expectedUserId = c.req.header(EXPECTED_USER_HEADER)
		if (needsApiAuth && expectedUserId && expectedUserId !== userId)
			return responseFromThrown(
				{ status: 409, body: "Profile changed. Refresh this page before continuing." },
				true,
			)
		c.set("userId", userId)

		return runWithUserContext(userId, async () => {
			if (authenticatedUserId) {
				cookies.set(USER_COOKIE_NAME, userId, {
					path: "/",
					sameSite: "lax",
					secure: false,
					httpOnly: true,
					maxAge: 60 * 60 * 24 * 365,
				})
			}
			await next()
			c.res = withCookieHeaders(c.res, cookies)
		})
	})

	hono.get("/", (c) => c.redirect("/app/overview", 307))
	hono.get("/favicon.ico", () => serveRootStaticPath("favicon.ico"))
	hono.get("/favicon.svg", () => serveRootStaticPath("favicon.svg"))
	hono.get("/robots.txt", () => serveRootStaticPath("robots.txt"))
	hono.get("/app", (c) => c.redirect("/app/overview", 307))
	hono.get("/app/", (c) => c.redirect("/app/overview", 307))
	hono.get("/app/*", async (c) => serveReactAppPath(c.req.path.slice("/app/".length)))

	registerApiRoutes(hono)

	hono.onError((err, c) => {
		console.error("Unhandled request error:", err instanceof Error ? err.message : String(err))
		return responseFromThrown({ status: 500, body: "Internal Server Error" }, c.req.path.startsWith("/api/"))
	})
	hono.notFound((c) => {
		if (c.req.path.startsWith("/api/")) return c.json({ message: "Not found" }, 404)
		return c.text("Not found", 404)
	})

	return hono
}

function registerApiRoutes(hono: Hono<AppBindings>): void {
	for (const [modulePath, module] of Object.entries(routeModules)) {
		const route = module as RouteModule
		const path = apiRoutePath(modulePath)
		for (const method of methods) {
			const handler = route[method]
			if (handler) hono.on(method, path, (c) => dispatchRoute(c, handler))
		}
	}
}

function apiRoutePath(modulePath: string): string {
	const relative = modulePath.replace(/^\.\/routes\/api\//, "").replace(/\/route\.ts$/, "")
	const parts = relative
		.split("/")
		.filter(Boolean)
		.map((part) => {
			const rest = /^\[\.\.\.(.+)]$/.exec(part)
			if (rest?.[1]) return `*`
			const dynamic = /^\[(.+)]$/.exec(part)
			return dynamic?.[1] ? `:${dynamic[1]}` : part
		})
	return `/api/${parts.join("/")}`
}

function isPublicApiRoute(pathname: string): boolean {
	return (
		pathname === "/api/auth/status" ||
		pathname === "/api/display/open" ||
		pathname === "/api/display/gallery" ||
		pathname === "/api/mobile/challenge" ||
		pathname === "/api/mobile/authenticate" ||
		pathname === "/api/mobile/session" ||
		pathname === "/api/auth/login" ||
		pathname === "/api/auth/logout" ||
		pathname === "/api/users/active"
	)
}

export function isLocalInternalApiRoute(pathname: string): boolean {
	return pathname === "/api/playbook-queue" || pathname.startsWith("/api/memory/") || pathname === "/api/chat/media"
}

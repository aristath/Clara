import { Hono } from "hono"
import { runWithUserContext } from "$lib/server/core/users"
import { serveReactAppPath, serveRootStaticPath } from "$lib/server/web/react-app"
import { createRequestCookies } from "./cookies"
import { trustedIdentity } from "./local-service-request"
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

		const identity = trustedIdentity(c.req.raw)
		if (!identity) return responseFromThrown({ status: 403, body: "Trusted request context required" }, true)
		const userId = identity.userId
		c.set("userId", userId)
		return runWithUserContext(userId, async () => {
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

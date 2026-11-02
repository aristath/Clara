import { existsSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { extname, resolve, sep } from "node:path"
import { error, isHttpError } from "$lib/server/http-kit"
import { appRoot } from "$lib/server/core/app-root"

const reactDistRelativePath = ["apps", "clara-web", "dist"]
const staticRelativePath = ["static"]
const rootStaticFiles = new Set(["favicon.ico", "favicon.svg", "robots.txt"])

export async function serveReactAppPath(path = ""): Promise<Response> {
	const routePath = normalizeRoutePath(path)
	if (!routePath) return serveIndex()
	if (routePath.startsWith("api/")) error(404, "Not found")
	if (routePath === "clara-web.config.json") return serveRuntimeConfig()
	if (routePath === "firebase-messaging-sw.js") return serveDistFile(routePath, false)
	if (routePath.startsWith("assets/")) {
		return serveDistFile(routePath, routePath.startsWith("assets/"))
	}
	return serveIndex()
}

export async function serveRootStaticPath(path: string): Promise<Response> {
	const routePath = normalizeRoutePath(path)
	if (!rootStaticFiles.has(routePath)) error(404, "Not found")
	return serveFile(staticRoot(), routePath, false)
}

function serveRuntimeConfig(): Response {
	return new Response(JSON.stringify({ apiBaseUrl: "", routerBasePath: "/app" }), {
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
		},
	})
}

async function serveIndex(): Promise<Response> {
	return serveDistFile("index.html", false)
}

async function serveDistFile(path: string, immutable: boolean): Promise<Response> {
	return serveFile(reactDistRoot(), path, immutable, path === "index.html")
}

async function serveFile(root: string, path: string, immutable: boolean, required = false): Promise<Response> {
	const file = safePath(root, path)
	try {
		const info = await stat(file)
		if (!info.isFile()) error(404, "Not found")
		const body = await readFile(file)
		return new Response(body, {
			headers: {
				"Content-Type": contentTypeFor(file),
				"Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-store",
			},
		})
	} catch (err) {
		if (isHttpError(err)) throw err
		error(required ? 503 : 404, required ? "React app is not built" : "Not found")
	}
}

function safePath(root: string, path: string): string {
	const target = resolve(root, normalizeRoutePath(path))
	if (target !== root && !target.startsWith(`${root}${sep}`)) error(400, "Invalid path")
	return target
}

function reactDistRoot(): string {
	const candidates = [
		resolve(appRoot(), ...reactDistRelativePath),
		resolve(process.cwd(), ...reactDistRelativePath),
		resolve(process.cwd(), "build", ...reactDistRelativePath),
	]
	return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
}

function staticRoot(): string {
	const candidates = [
		resolve(appRoot(), ...staticRelativePath),
		resolve(process.cwd(), ...staticRelativePath),
		resolve(process.cwd(), "build", ...staticRelativePath),
	]
	return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
}

function normalizeRoutePath(path: string): string {
	return path.replaceAll("\\", "/").replace(/^\/+/, "")
}

function contentTypeFor(path: string): string {
	switch (extname(path).toLowerCase()) {
		case ".html":
			return "text/html; charset=utf-8"
		case ".js":
		case ".mjs":
			return "text/javascript; charset=utf-8"
		case ".css":
			return "text/css; charset=utf-8"
		case ".json":
			return "application/json; charset=utf-8"
		case ".txt":
			return "text/plain; charset=utf-8"
		case ".svg":
			return "image/svg+xml"
		case ".ico":
			return "image/x-icon"
		case ".png":
			return "image/png"
		case ".jpg":
		case ".jpeg":
			return "image/jpeg"
		case ".webp":
			return "image/webp"
		case ".woff2":
			return "font/woff2"
		default:
			return "application/octet-stream"
	}
}

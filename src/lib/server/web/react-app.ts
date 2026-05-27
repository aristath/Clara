import { existsSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { extname, resolve, sep } from "node:path"
import { error } from "@sveltejs/kit"
import { appRoot } from "$lib/server/core/app-root"

const reactDistRelativePath = ["apps", "clara-web", "dist"]

export async function serveReactAppPath(path = ""): Promise<Response> {
	const routePath = normalizeRoutePath(path)
	if (!routePath) return serveIndex()
	if (routePath.startsWith("api/")) error(404, "Not found")
	if (routePath === "clara-web.config.json") return serveRuntimeConfig()
	if (routePath.startsWith("assets/")) {
		return serveDistFile(routePath, routePath.startsWith("assets/"))
	}
	return serveIndex()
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
	const file = safeDistPath(path)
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
		if (isSvelteKitError(err)) throw err
		error(path === "index.html" ? 503 : 404, path === "index.html" ? "React app is not built" : "Not found")
	}
}

function safeDistPath(path: string): string {
	const root = reactDistRoot()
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

function isSvelteKitError(err: unknown): boolean {
	return Boolean(err && typeof err === "object" && "status" in err && "body" in err)
}

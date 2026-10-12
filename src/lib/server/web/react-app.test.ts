import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mockState = vi.hoisted(() => ({ appRoot: "" }))

vi.mock("$lib/server/core/app-root", () => ({
	appRoot: () => mockState.appRoot,
}))

describe("serveReactAppPath", () => {
	let root = ""

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "clara-react-app-"))
		mockState.appRoot = root
		const dist = join(root, "apps", "clara-web", "dist")
		await mkdir(join(dist, "assets"), { recursive: true })
		await writeFile(join(dist, "index.html"), '<div id="root"></div>', "utf-8")
		await writeFile(join(dist, "comic-player.html"), '<main id="comic-player"></main>', "utf-8")
		await writeFile(join(dist, "assets", "app.js"), "console.log('ok')", "utf-8")
		await mkdir(join(root, "static"), { recursive: true })
		await writeFile(join(root, "static", "robots.txt"), "User-agent: *", "utf-8")
	})

	afterEach(async () => {
		await rm(root, { recursive: true, force: true })
	})

	it("serves the React shell for app routes", async () => {
		const { serveReactAppPath } = await import("./react-app")
		const response = await serveReactAppPath("overview")

		expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
		expect(response.headers.get("Cache-Control")).toBe("no-store")
		await expect(response.text()).resolves.toContain('id="root"')
	})

	it("can serve the React shell from adapter build output", async () => {
		const standalone = join(root, "standalone")
		const cwd = vi.spyOn(process, "cwd").mockReturnValue(standalone)
		mockState.appRoot = join(root, "missing")
		const dist = join(standalone, "build", "apps", "clara-web", "dist")
		await mkdir(dist, { recursive: true })
		await writeFile(join(dist, "index.html"), '<main id="root">adapter</main>', "utf-8")

		try {
			const { serveReactAppPath } = await import("./react-app")
			const response = await serveReactAppPath("overview")

			expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
			await expect(response.text()).resolves.toContain("adapter")
		} finally {
			cwd.mockRestore()
		}
	})

	it("serves built assets with immutable caching", async () => {
		const { serveReactAppPath } = await import("./react-app")
		const response = await serveReactAppPath("assets/app.js")

		expect(response.headers.get("Content-Type")).toBe("text/javascript; charset=utf-8")
		expect(response.headers.get("Cache-Control")).toBe("public, max-age=31536000, immutable")
		await expect(response.text()).resolves.toContain("console.log")
	})
	it("serves the isolated player entry instead of the React shell", async () => {
		const { serveReactAppPath } = await import("./react-app")
		const response = await serveReactAppPath("comic-player.html")
		expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8")
		expect(response.headers.get("Cache-Control")).toBe("no-store")
		await expect(response.text()).resolves.toContain('id="comic-player"')
	})

	it("serves runtime JSON config", async () => {
		const { serveReactAppPath } = await import("./react-app")
		const response = await serveReactAppPath("clara-web.config.json")

		expect(response.headers.get("Content-Type")).toBe("application/json; charset=utf-8")
		expect(response.headers.get("Cache-Control")).toBe("no-store")
		await expect(response.json()).resolves.toMatchObject({ apiBaseUrl: "", routerBasePath: "/app" })
	})

	it("serves root static files", async () => {
		const { serveRootStaticPath } = await import("./react-app")
		const response = await serveRootStaticPath("robots.txt")

		expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8")
		await expect(response.text()).resolves.toContain("User-agent")
	})

	it("does not turn missing assets into the app shell", async () => {
		const { serveReactAppPath } = await import("./react-app")
		await expect(serveReactAppPath("assets/missing.js")).rejects.toMatchObject({ status: 404 })
	})
})

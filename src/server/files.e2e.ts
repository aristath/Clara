import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import type { WorkspaceFileContent, WorkspaceFileList } from "@clara/shared"

let root: string, server: ServerType, browser: Browser, userOne: BrowserContext, userTwo: BrowserContext

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "clara-owned-files-"))
	for (const user of ["user-1", "user-2"]) {
		const directory = join(root, "users", user, "memories", "clara_memories", "records")
		mkdirSync(directory, { recursive: true })
		writeFileSync(join(directory, "one.md"), `# ${user} memory\n`)
	}
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		USERS_DIR: join(root, "users"),
		PLAYBOOKS_DIR: join(root, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	const { createApp } = await import("./app")
	const { serve } = await import("./test-server")
	const app = createApp()
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	const baseURL = `http://127.0.0.1:${port}`
	browser = await chromium.launch({ headless: true })
	userOne = await browser.newContext({ baseURL })
	userTwo = await browser.newContext({ baseURL })
	for (const [context, user] of [
		[userOne, "user-1"],
		[userTwo, "user-2"],
	] as const)
		expect((await context.request.post("/api/auth/login", { data: { userId: user, pin: "0000" } })).ok()).toBe(true)
})

afterAll(async () => {
	await userOne?.close()
	await userTwo?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (root) rmSync(root, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
})

it("uses the authenticated owner for listings, reads and downloads, including spoofed identity headers", async () => {
	for (const [context, user, other] of [
		[userOne, "user-1", "user-2"],
		[userTwo, "user-2", "user-1"],
	] as const) {
		const listing = await context.request.get("/api/files?path=users")
		expect(listing.ok()).toBe(true)
		expect(
			((await listing.json()) as WorkspaceFileList).entries.map((entry: { name: string }) => entry.name),
		).toEqual([user])
		const path = `users/${other}/memories/clara_memories/records/one.md`
		for (const endpoint of ["content", "raw"]) {
			const response = await context.request.get(`/api/files/${endpoint}`, {
				params: { path },
				headers: { "x-clara-service-user": other },
			})
			expect(response.status()).toBe(400)
			expect(await response.text()).not.toContain(`# ${other} memory`)
		}
		const own = await context.request.get("/api/files/content", {
			params: { path: `users/${user}/memories/clara_memories/records/one.md` },
		})
		expect(((await own.json()) as WorkspaceFileContent).readOnly).toBe(false)
	}
})

it("opens and edits a memory in the unified collection through the existing Files UI", async () => {
	const page = await userOne.newPage()
	await page.goto("/app/files")
	for (const directory of ["users", "user-1", "memories", "clara_memories", "records"])
		await page.locator(".files-rail").getByRole("button", { name: directory, exact: true }).click()
	await page.getByRole("row").filter({ hasText: "one.md" }).click()
	const editor = page.getByRole("textbox", { name: "File content for one.md", exact: true })
	await expect.poll(() => editor.textContent()).toContain("# user-1 memory")
	await editor.click()
	await editor.press("ControlOrMeta+A")
	await editor.pressSequentially("Edited User-1 memory.")
	const saved = page.waitForResponse(
		(response) =>
			new URL(response.url()).pathname === "/api/files/content" && response.request().method() === "PUT",
	)
	await page.getByRole("button", { name: "Save", exact: true }).click()
	expect((await saved).status()).toBe(200)
	expect(readFileSync(join(root, "users/user-1/memories/clara_memories/records/one.md"), "utf8")).toBe(
		"Edited User-1 memory.",
	)
	expect(readFileSync(join(root, "users/user-2/memories/clara_memories/records/one.md"), "utf8")).toBe(
		"# user-2 memory\n",
	)
	await page.close()
})

it("rejects cross-profile writes and uploads and keeps identity revisions read-only", async () => {
	const otherPath = "users/user-2/memories/clara_memories/records/one.md"
	expect(
		(await userOne.request.put("/api/files/content", { data: { path: otherPath, content: "overwritten" } })).status(),
	).toBe(400)
	expect(
		(
			await userOne.request.post("/api/files/upload", {
				multipart: {
					path: "users/user-2/memories/clara_memories/records",
					files: { name: "one.md", mimeType: "text/markdown", buffer: Buffer.from("overwritten") },
				},
			})
		).ok(),
	).toBe(false)
	const identity = "users/user-1/identity/soul/000001/SOUL-CORE.md"
	const read = await userOne.request.get("/api/files/content", { params: { path: identity } })
	expect(read.ok()).toBe(true)
	expect(((await read.json()) as WorkspaceFileContent).readOnly).toBe(true)
	expect(
		(await userOne.request.put("/api/files/content", { data: { path: identity, content: "overwritten" } })).status(),
	).toBe(400)
	expect(readFileSync(join(root, otherPath), "utf8")).toBe("# user-2 memory\n")
	const page = await userOne.newPage()
	await page.goto("/app/files")
	for (const directory of ["users", "user-1", "identity", "soul", "000001"])
		await page.locator(".files-rail").getByRole("button", { name: directory, exact: true }).click()
	await page.getByRole("row").filter({ hasText: "SOUL-CORE.md" }).click()
	await expect.poll(() => page.getByRole("button", { name: "Read-only", exact: true }).isDisabled()).toBe(true)
	await expect.poll(() => page.locator(".file-editor-pane .cm-content").getAttribute("contenteditable")).toBe("false")
	await page.close()
})

it("applies the same ownership rules to paired-phone file reads", async () => {
	const { dispatchPipeRpc } = await import("$lib/server/edge/rpc")
	const listing = await dispatchPipeRpc("user-2", "files.list", { path: "users" })
	expect(listing).toMatchObject({ ok: true, result: { entries: [{ name: "user-2" }] } })
	expect(
		await dispatchPipeRpc("user-2", "files.read", { path: "users/user-1/memories/clara_memories/records/one.md" }),
	).toMatchObject({
		ok: false,
	})
})

import { existsSync } from "node:fs"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import { coreSoul, type Identity, type SoulDefinition } from "@clara/shared"

let root: string,
	baseURL: string,
	server: ServerType,
	browser: Browser,
	user1: BrowserContext,
	user2: BrowserContext,
	page: Page
beforeAll(async () => {
	root = join(mkdtempSync(join(tmpdir(), "clara-identity-e2e-")), ".clara")
	mkdirSync(root, { recursive: true })
	mkdirSync(join(root, "shared"), { recursive: true })
	writeFileSync(
		join(root, "shared", "users.json"),
		JSON.stringify({
			users: [
				{ id: "user-1", label: "John" },
				{ id: "user-2", label: "Mary" },
				{ id: "first-login", label: "First Login" },
				{ id: "first-switch", label: "First Switch" },
			],
		}),
	)
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		USERS_DIR: join(root, "users"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
		PLAYBOOKS_DIR: join(root, "playbooks"),
	}))
	vi.doMock("$lib/server/integrations/mcp-pool", async (importOriginal) => ({
		...(await importOriginal<typeof import("$lib/server/integrations/mcp-pool")>()),
		reconcileMcpPool: vi.fn(),
	}))
	const { createApp } = await import("./app"),
		{ serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: createApp().fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
	const { saveIdentity } = await import("$lib/server/core/identity")
	await saveIdentity("soul", "John original soul", 0, "user-1")
	await saveIdentity("soul", "John current soul", 1, "user-1")
	await saveIdentity("user", "John user", 0, "user-1")
	await saveIdentity("soul", "Mary private soul", 0, "user-2")
	await saveIdentity("user", "Mary private user", 0, "user-2")
	const { saveDeviceSettings } = await import("$lib/server/core/settings-test-support")
	await saveDeviceSettings({
		defaultModel: "test",
		llmBaseUrl: "http://127.0.0.1:1/v1",
		llmApiKey: "local",
		mcpServers: [],
	})
	browser = await chromium.launch({ headless: true })
	user1 = await browser.newContext({ baseURL })
	user2 = await browser.newContext({ baseURL })
	for (const [context, userId] of [
		[user1, "user-1"],
		[user2, "user-2"],
	] as const)
		expect((await context.request.post("/api/auth/login", { data: { userId, pin: "0000" } })).ok()).toBe(true)
	page = await user1.newPage()
	page.on("pageerror", (error) => console.error("Identity browser error:", error.message))
	await page.route("**/api/health", (route) => route.fulfill({ json: { llm: { ok: true, models: ["test"] } } }))
	await page.route("**/api/tools", (route) => route.fulfill({ json: { profiles: [], tools: [], mcp: { ok: true } } }))
})
afterAll(async () => {
	await user1?.close()
	await user2?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	const { shutdownPool } = await import("$lib/server/integrations/mcp-pool")
	await shutdownPool()
	if (root) rmSync(join(root, ".."), { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/integrations/mcp-pool")
})

describe("profile identity workflow", () => {
	it("scopes reads and sync, saves only a selected document, rejects stale writes, and restores without SQL identity storage", async () => {
		expect(await (await user1.request.get("/api/identity")).json()).toMatchObject({
			soul: "John current soul",
			user: "John user",
			versions: { soul: 2, user: 1 },
		})
		expect(await (await user2.request.get("/api/identity")).json()).toMatchObject({
			soul: "Mary private soul",
			user: "Mary private user",
		})
		expect(
			(
				await user1.request.put("/api/identity", { data: { user: "Edited John", expectedVersions: { user: 1 } } })
			).ok(),
		).toBe(true)
		expect(
			(
				await user1.request.put("/api/identity", { data: { user: "Stale", expectedVersions: { user: 1 } } })
			).status(),
		).toBe(409)
		expect((await user1.request.put("/api/identity", { data: { soul: "Missing version" } })).status()).toBe(409)
		expect(
			(
				await user1.request.post("/api/identity/restore", {
					data: { target: "soul", version: 1, expectedVersion: 2 },
				})
			).ok(),
		).toBe(true)
		expect(await (await user1.request.get("/api/identity")).json()).toMatchObject({
			soul: "John original soul",
			user: "Edited John",
			versions: { soul: 3, user: 2 },
		})
		const { CLARA_DIR } = await import("$lib/server/core/paths")
		expect(existsSync(join(CLARA_DIR, "app.sqlite"))).toBe(false)
	})
	it("does not save identity for unrelated settings and retains a stale browser draft", async () => {
		const identityWrites: Record<string, unknown>[] = []
		page.on("request", (request) => {
			if (request.method() === "PUT" && new URL(request.url()).pathname === "/api/identity")
				identityWrites.push(request.postDataJSON() as Record<string, unknown>)
		})
		await page.goto(`${baseURL}/app/settings`, { waitUntil: "domcontentloaded" })
		await page.getByRole("tab", { name: "Runtime", exact: true }).click()
		await page.getByLabel("Workspace", { exact: true }).fill("/tmp/identity-editor-workspace")
		const saved = page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === "/api/settings/device" && response.request().method() === "POST",
		)
		await page.getByRole("button", { name: "Save", exact: true }).click()
		expect((await saved).ok()).toBe(true)
		await expect.poll(async () => page.getByRole("button", { name: "Save", exact: true }).isDisabled()).toBe(true)
		expect(identityWrites).toHaveLength(0)
		await page.getByRole("tab", { name: "Identity", exact: true }).click()
		const editor = page.locator('.cm-content[aria-label="SOUL"]')
		await editor.fill("Browser draft")
		expect(
			(
				await user1.request.put("/api/identity", {
					data: { soul: "Newer external edit", expectedVersions: { soul: 3 } },
				})
			).ok(),
		).toBe(true)
		const conflict = page.waitForResponse(
			(response) => new URL(response.url()).pathname === "/api/identity" && response.request().method() === "PUT",
		)
		await page.getByRole("button", { name: "Save", exact: true }).click()
		expect((await conflict).status()).toBe(409)
		expect(identityWrites).toEqual([
			{
				soul: {
					modules: { "SOUL-CORE.md": "Browser draft", "SOUL-CORE-SUBCONSCIOUS.md": "John original soul" },
					compositions: {
						chat: ["SOUL-CORE.md"],
						subconscious: ["SOUL-CORE-SUBCONSCIOUS.md"],
						autonomy: ["SOUL-CORE-SUBCONSCIOUS.md"],
					},
				},
				expectedVersions: { soul: 3, user: 2 },
			},
		])
		expect(await editor.textContent()).toContain("Browser draft")
		expect(await (await user1.request.get("/api/identity")).json()).toMatchObject({
			soul: "Newer external edit",
			user: "Edited John",
		})
	})
	it("advertises the real next revision and accepts consecutive edits after falling back from damaged history", async () => {
		const { identityDirectory } = await import("$lib/server/core/identity-test-support")
		const path = join(identityDirectory("user", "user-1"), "000002.md")
		const bytes = readFileSync(path)
		try {
			writeFileSync(path, "damaged")
			const recovered: unknown = await (await user1.request.get("/api/identity")).json()
			expect(recovered).toMatchObject({ user: "John user", versions: { user: 1 }, nextVersions: { user: 3 } })
			expect(await (await user1.request.get("/api/identity/versions?target=user")).json()).toMatchObject({
				nextVersion: 3,
			})
			for (const [user, expectedVersion, publishedVersion] of [
				["Recovery edit", 1, 3],
				["Following edit", 3, 4],
			] as const) {
				expect(
					(
						await user1.request.put("/api/identity", {
							data: { user, expectedVersions: { user: expectedVersion } },
						})
					).ok(),
				).toBe(true)
				expect(await (await user1.request.get("/api/identity")).json()).toMatchObject({
					user,
					versions: { user: publishedVersion },
					nextVersions: { user: publishedVersion + 1 },
				})
			}
		} finally {
			writeFileSync(path, bytes)
		}
	})
	it("preserves edits typed during a save and uses the acknowledged version for the following save", async () => {
		await page.close()
		page = await user1.newPage()
		await page.route("**/api/health", (route) => route.fulfill({ json: { llm: { ok: true, models: ["test"] } } }))
		await page.route("**/api/tools", (route) =>
			route.fulfill({ json: { profiles: [], tools: [], mcp: { ok: true } } }),
		)
		let release!: () => void, began!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const started = new Promise<void>((resolve) => {
			began = resolve
		})
		const writes: { soul?: string; expectedVersions?: { soul?: number } }[] = []
		await page.route("**/api/identity", async (route) => {
			if (route.request().method() === "PUT") {
				writes.push(route.request().postDataJSON() as { soul?: string; expectedVersions?: { soul?: number } })
				began()
				await gate
			}
			await route.continue()
		})
		try {
			await page.goto(`${baseURL}/app/settings`, { waitUntil: "domcontentloaded" })
			await page.getByRole("tab", { name: "Identity", exact: true }).click()
			const editor = page.locator('.cm-content[aria-label="SOUL"]')
			await editor.fill("First save while editing")
			await page.getByRole("button", { name: "Save", exact: true }).click()
			await started
			await editor.fill("Newer unsaved text")
			const acknowledged = page.waitForResponse(
				(response) =>
					new URL(response.url()).pathname === "/api/identity" && response.request().method() === "PUT",
			)
			const refreshed = page.waitForResponse(
				(response) =>
					new URL(response.url()).pathname === "/api/identity" && response.request().method() === "GET",
			)
			release()
			const response = await acknowledged
			expect(response.ok()).toBe(true)
			const saved = (await response.json()) as { versions: { soul: number } }
			await refreshed
			await expect
				.poll(() => page.getByRole("button", { name: "Save", exact: true }).getAttribute("data-loading"))
				.toBe(null)
			expect(await editor.textContent()).toContain("Newer unsaved text")
			expect(((await (await user1.request.get("/api/identity")).json()) as { soul: string }).soul).toBe(
				"First save while editing",
			)
			const second = page.waitForResponse(
				(reply) => new URL(reply.url()).pathname === "/api/identity" && reply.request().method() === "PUT",
			)
			await page.getByRole("button", { name: "Save", exact: true }).click()
			expect((await second).ok()).toBe(true)
			expect(writes[1]).toMatchObject({
				soul: { modules: { "SOUL-CORE.md": "Newer unsaved text" } },
				expectedVersions: { soul: saved.versions.soul },
			})
			expect(((await (await user1.request.get("/api/identity")).json()) as { soul: string }).soul).toBe(
				"Newer unsaved text",
			)
		} finally {
			release()
		}
	})
	it("seeds new profiles and keeps generic autonomy on the main user's editable SOUL", async () => {
		const seed = readFileSync(join(process.cwd(), "data", "soul-seed.md"), "utf8")
		expect(
			(await user1.request.post("/api/users", { data: { id: "seeded-person", label: "Seeded Person" } })).status(),
		).toBe(201)
		const { getIdentity, identitySnapshot } = await import("$lib/server/core/identity-test-support")
		expect(getIdentity("soul", "seeded-person")).toBe(seed)
		expect(getIdentity("user", "seeded-person")).toBe("")
		const before = identitySnapshot("user-1")
		expect(
			(
				await user1.request.put("/api/identity", {
					data: { soul: "Main user's current soul", expectedVersions: { soul: before.versions.soul } },
				})
			).ok(),
		).toBe(true)
		expect(getIdentity("soul", "clara")).toBe("Main user's current soul")
		expect(getIdentity("user", "clara")).toBe("")
		expect(getIdentity("soul", "seeded-person")).toBe(seed)
	})
	it("edits and reorders modules in the browser, protects them from flat writes and restores complete compositions", async () => {
		const initial = (await (await user1.request.get("/api/identity")).json()) as Identity
		const read = async () => (await (await user1.request.get("/api/identity")).json()) as Identity
		const save = () =>
			page.waitForResponse(
				(response) =>
					new URL(response.url()).pathname === "/api/identity" && response.request().method() === "PUT",
			)
		try {
			await page.goto(`${baseURL}/app/settings`, { waitUntil: "domcontentloaded" })
			await page.getByRole("tab", { name: "Identity", exact: true }).click()
			await page.getByLabel("New module filename", { exact: true }).fill("SOUL-TEST.md")
			await page.getByRole("button", { name: "Add module", exact: true }).click()
			await page.locator('.cm-content[aria-label="SOUL"]').fill("A distinct private perspective.")
			await page.getByRole("combobox", { name: "Add module to Normal chats", exact: true }).click()
			await page.getByRole("option", { name: "SOUL-TEST.md", exact: true }).click()
			await page.getByRole("combobox", { name: "Add module to Private thoughts", exact: true }).click()
			expect(await page.getByRole("option", { name: "SOUL-TEST.md", exact: true }).count()).toBe(0)
			await page.keyboard.press("Escape")
			await page.getByRole("button", { name: "Move SOUL-TEST.md up in Normal chats", exact: true }).click()
			const firstSave = save()
			await page.getByRole("button", { name: "Save", exact: true }).click()
			expect((await firstSave).ok()).toBe(true)
			const published = await read()
			expect(published.soulDefinition).toEqual({
				modules: { ...initial.soulDefinition!.modules, "SOUL-TEST.md": "A distinct private perspective." },
				compositions: {
					chat: ["SOUL-TEST.md", "SOUL-CORE.md"],
					subconscious: initial.soulDefinition!.compositions.subconscious,
					autonomy: initial.soulDefinition!.compositions.autonomy,
				},
			})
			expect(published.soul).toBe(`A distinct private perspective.\n\n${initial.soul}`)
			await page.screenshot({ path: "/tmp/clara-soul-modules-editor.png", fullPage: true })
			const rejected = await user1.request.put("/api/identity", {
				data: { soul: "Flattened", user: "Must not change", expectedVersions: published.versions },
			})
			expect(rejected.status()).toBe(400)
			expect((await read()).user).toBe(initial.user)
			const invalid: SoulDefinition = structuredClone(published.soulDefinition!)
			invalid.compositions.subconscious.push("SOUL-MISSING.md")
			expect(
				(
					await user1.request.put("/api/identity", {
						data: { soul: invalid, expectedVersions: published.versions },
					})
				).status(),
			).toBe(400)
			expect(
				(
					await user1.request.put("/api/identity", {
						data: { soul: coreSoul("Stale"), expectedVersions: initial.versions },
					})
				).status(),
			).toBe(409)
			expect((await read()).versions).toEqual(published.versions)
			await page.reload({ waitUntil: "domcontentloaded" })
			await page.getByRole("tab", { name: "Identity", exact: true }).click()
			await page.getByRole("combobox", { name: "SOUL module", exact: true }).click()
			await page.getByRole("option", { name: "SOUL-TEST.md", exact: true }).click()
			expect(await page.locator('.cm-content[aria-label="SOUL"]').textContent()).toContain(
				"A distinct private perspective.",
			)
			await page.getByRole("button", { name: "Remove selected module", exact: true }).click()
			const removal = save()
			await page.getByRole("button", { name: "Save", exact: true }).click()
			expect((await removal).ok()).toBe(true)
			const removed = await read()
			expect(removed.soulDefinition).toEqual(initial.soulDefinition)
			expect(
				(
					await user1.request.post("/api/identity/restore", {
						data: {
							target: "soul",
							version: published.versions!.soul,
							expectedVersion: removed.versions!.soul,
						},
					})
				).ok(),
			).toBe(true)
			expect((await read()).soulDefinition).toEqual(published.soulDefinition)
			expect(((await (await user2.request.get("/api/identity")).json()) as Identity).soul).toBe(
				"Mary private soul",
			)
		} finally {
			const latest = await read()
			await user1.request.put("/api/identity", {
				data: { soul: initial.soulDefinition, expectedVersions: latest.versions },
			})
		}
	})
	it.each(["/api/auth/login", "/api/users/active"])(
		"initializes a missing SOUL through %s without replacing later edits",
		async (path) => {
			const userId = path.endsWith("active") ? "first-switch" : "first-login"
			const context = await browser.newContext({ baseURL })
			try {
				expect((await context.request.post(path, { data: { userId, pin: "0000" } })).ok()).toBe(true)
				const seeded = (await (await context.request.get("/api/identity")).json()) as {
					soul: string
					user: string
					versions: { soul: number }
				}
				expect(seeded.soul).toBe(readFileSync(join(process.cwd(), "data", "soul-seed.md"), "utf8"))
				expect(seeded.user).toBe("")
				expect(
					(
						await context.request.put("/api/identity", {
							data: { soul: "", expectedVersions: { soul: seeded.versions.soul } },
						})
					).ok(),
				).toBe(true)
				await context.request.post(path, { data: { userId, pin: "0000" } })
				expect(await (await context.request.get("/api/identity")).json()).toMatchObject({
					soul: "",
					versions: { soul: 2 },
				})
			} finally {
				await context.close()
			}
		},
	)
})

it("retains an unwriteable module draft, shows its repair message, and saves after correction", async () => {
	const read = async () => (await (await user1.request.get("/api/identity")).json()) as Identity
	const initial = await read()
	const editorPage = await user1.newPage()
	await editorPage.route("**/api/health", (route) => route.fulfill({ json: { llm: { ok: true, models: ["test"] } } }))
	await editorPage.route("**/api/tools", (route) =>
		route.fulfill({ json: { profiles: [], tools: [], mcp: { ok: true } } }),
	)
	const savedResponse = () =>
		editorPage.waitForResponse(
			(response) => new URL(response.url()).pathname === "/api/identity" && response.request().method() === "PUT",
		)
	try {
		await editorPage.goto(`${baseURL}/app/settings`, { waitUntil: "domcontentloaded" })
		await editorPage.getByRole("tab", { name: "Identity", exact: true }).click()
		await editorPage.getByLabel("New module filename", { exact: true }).fill(`SOUL-${"A".repeat(300)}.md`)
		await editorPage.getByRole("button", { name: "Add module", exact: true }).click()
		const draft = "Keep this module draft while I correct its filename."
		const editor = editorPage.locator('.cm-content[aria-label="SOUL"]')
		await editor.fill(draft)
		const failed = savedResponse()
		await editorPage.getByRole("button", { name: "Save", exact: true }).click()
		expect((await failed).status()).toBe(400)
		await editorPage.getByText(/Correct the filename or path/).waitFor()
		expect(await editor.textContent()).toContain(draft)
		expect((await read()).versions).toEqual(initial.versions)
		await editorPage.getByRole("button", { name: "Remove selected module", exact: true }).click()
		await editorPage.getByLabel("New module filename", { exact: true }).fill("SOUL-CORRECTED-NAME.md")
		await editorPage.getByRole("button", { name: "Add module", exact: true }).click()
		await editor.fill(draft)
		const corrected = savedResponse()
		await editorPage.getByRole("button", { name: "Save", exact: true }).click()
		expect((await corrected).ok()).toBe(true)
		expect((await read()).soulDefinition!.modules["SOUL-CORRECTED-NAME.md"]).toBe(draft)
	} finally {
		const latest = await read()
		await user1.request.put("/api/identity", {
			data: { soul: initial.soulDefinition, expectedVersions: latest.versions },
		})
		await editorPage.close()
	}
})

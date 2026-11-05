import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import type { SkillRecord } from "@clara/shared"

let root: string, server: ServerType, browser: Browser, context: BrowserContext, page: Page
beforeAll(async () => {
	root = join(mkdtempSync(join(tmpdir(), "clara-skills-e2e-")), ".clara")
	mkdirSync(root, { recursive: true })
	const fixture = join(root, "app")
	mkdirSync(join(fixture, "data/skills/create-skill"), { recursive: true })
	mkdirSync(join(fixture, "data/agents"), { recursive: true })
	for (const name of [".bin", "scripts"]) symlinkSync(join(process.cwd(), name), join(fixture, name), "dir")
	for (const name of ["runtime.json", "soul-seed.md", "llm-strings.json"])
		copyFileSync(join(process.cwd(), "data", name), join(fixture, "data", name))
	copyFileSync(
		join(process.cwd(), "data/skills/create-skill/SKILL.md"),
		join(fixture, "data/skills/create-skill/SKILL.md"),
	)
	copyFileSync(join(process.cwd(), "data/agents/magi.md"), join(fixture, "data/agents/magi.md"))
	vi.resetModules()
	vi.doMock("$lib/server/core/app-root", () => ({ appRoot: () => fixture }))
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		USERS_DIR: join(root, "users"),
		PLAYBOOKS_DIR: join(root, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	vi.doMock("$lib/server/core/overlay", async (original) => ({
		...(await original<typeof import("$lib/server/core/overlay")>()),
		OVERLAY_DIR: root,
	}))
	const { createApp } = await import("./app")
	const { serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: createApp().fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL: `http://127.0.0.1:${port}` })
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
	page = await context.newPage()
	page.on("dialog", (dialog) => dialog.accept())
	await page.route("**/api/health", (route) => route.fulfill({ json: { llm: { ok: true, models: ["test"] } } }))
})
afterAll(async () => {
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	vi.doUnmock("$lib/server/core/app-root")
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/core/overlay")
	if (root) rmSync(join(root, ".."), { recursive: true, force: true })
})
const reply = (method: string, path: string) =>
	page.waitForResponse(
		(response) => new URL(response.url()).pathname === path && response.request().method() === method,
	)
const record = async (id: string) => (await (await context.request.get(`/api/skills/${id}`)).json()) as SkillRecord

it("creates, edits, reloads and deletes an overlay-only skill through the browser and real Go owner", async () => {
	await page.goto("/app/skills")
	const created = reply("POST", "/api/skills")
	await page.getByRole("button", { name: "New", exact: true }).click()
	expect((await created).status()).toBe(201)
	await page.getByRole("heading", { name: "new-skill", exact: true }).waitFor()
	await expect.poll(() => page.getByLabel("Name", { exact: true }).inputValue()).toBe("new-skill")
	await page.getByLabel("Name", { exact: true }).fill("42")
	await page.getByLabel("Description", { exact: true }).fill("")
	await page.locator('.cm-content[aria-label="Skill instructions"]').fill("# Retained browser instructions")
	const saved = reply("PUT", "/api/skills/new-skill")
	await page.getByRole("button", { name: "Save", exact: true }).click()
	expect((await saved).ok()).toBe(true)
	expect(await record("new-skill")).toMatchObject({
		name: "42",
		description: "",
		content: "\n# Retained browser instructions\n",
		hasOverlay: true,
		hasCore: false,
	})
	await page.reload()
	await page.locator(".skills-list-panel button").filter({ hasText: "42" }).click()
	expect(await page.getByLabel("Name", { exact: true }).inputValue()).toBe("42")
	expect(await page.locator('.cm-content[aria-label="Skill instructions"]').textContent()).toContain(
		"# Retained browser instructions",
	)
	const deleted = reply("DELETE", "/api/skills/new-skill")
	await page.getByRole("button", { name: "Delete", exact: true }).click()
	expect((await deleted).ok()).toBe(true)
	expect(existsSync(join(root, "skills/new-skill"))).toBe(false)
	expect((await context.request.get("/api/skills/new-skill")).status()).toBe(404)
})
it("disables and resets a bundled skill without changing its file or the agent API", async () => {
	const originalPath = join(root, "app/data/skills/create-skill/SKILL.md")
	const original = readFileSync(originalPath, "utf8")
	await page.reload()
	await page.getByRole("heading", { name: "create-skill", exact: true }).waitFor()
	const disabled = reply("DELETE", "/api/skills/create-skill")
	await page.getByRole("button", { name: "Disable", exact: true }).click()
	expect((await disabled).ok()).toBe(true)
	await page.getByRole("button", { name: "Reset Overlay", exact: true }).waitFor()
	expect(await record("create-skill")).toMatchObject({
		disabled: true,
		hasCore: true,
		hasOverlay: true,
		coreSnapshot: { disabled: false },
	})
	const reset = reply("DELETE", "/api/skills/create-skill")
	await page.getByRole("button", { name: "Reset Overlay", exact: true }).click()
	expect((await reset).ok()).toBe(true)
	await expect.poll(async () => (await record("create-skill")).hasOverlay).toBe(false)
	expect(readFileSync(originalPath, "utf8")).toBe(original)
	const agents = await context.request.get("/api/agents")
	expect(agents.ok()).toBe(true)
	expect(await agents.json()).toMatchObject([{ id: "magi" }])
	const { resolveAgent } = await import("$lib/server/instructions/agents")
	expect((await resolveAgent("magi", { skills: false }))?.systemPrompt).toContain("MAGI")
})

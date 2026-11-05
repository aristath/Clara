import { createHash } from "node:crypto"
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
	copyFileSync,
	symlinkSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"

/**
 * Real end-to-end test: boots the actual Clara Hono app (with an isolated data
 * dir) on an ephemeral port, drives a real Chromium
 * browser through the Playbooks editing UI, and asserts that folder-playbook edits land
 * on disk via copy-on-write while the read-only core playbook is left untouched.
 */

const CORE_PLAYBOOK_ID = "soul-update"

let claraDir: string
let server: ServerType
let baseURL: string
let browser: Browser
let context: BrowserContext
let page: Page
let corePlaybookDir: string
let coreHashBefore: string

function userPlaybookFile(...parts: string[]): string {
	return join(claraDir, "playbooks", CORE_PLAYBOOK_ID, ...parts)
}

function coreSnapshot(): Record<string, string> {
	const snap: Record<string, string> = {}
	for (const name of readdirSync(corePlaybookDir)) snap[name] = readFileSync(join(corePlaybookDir, name), "utf8")
	return snap
}

function coreHash(): string {
	const h = createHash("sha256")
	for (const name of readdirSync(corePlaybookDir).sort())
		h.update(name)
			.update("\0")
			.update(readFileSync(join(corePlaybookDir, name)))
	return h.digest("hex")
}

async function waitForFile(path: string, predicate: (content: string) => boolean = () => true, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (existsSync(path)) {
			try {
				if (predicate(readFileSync(path, "utf8"))) return
			} catch {
				// keep polling
			}
		}
		await new Promise((r) => setTimeout(r, 100))
	}
	throw new Error(`Timed out waiting for file ${path}`)
}

async function waitForGone(path: string, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (!existsSync(path)) return
		await new Promise((r) => setTimeout(r, 100))
	}
	throw new Error(`Timed out waiting for ${path} to be deleted`)
}

beforeAll(async () => {
	claraDir = join(mkdtempSync(join(tmpdir(), "clara-e2e-")), ".clara")
	mkdirSync(claraDir, { recursive: true })
	mkdirSync(join(claraDir, "playbooks"), { recursive: true })

	// The soul playbook now has its own Core service; keep the original editor test on an isolated fixture.
	const fixtureAppRoot = join(claraDir, "app")
	mkdirSync(fixtureAppRoot, { recursive: true })
	symlinkSync(join(process.cwd(), ".bin"), join(fixtureAppRoot, ".bin"), "dir")
	symlinkSync(join(process.cwd(), "scripts"), join(fixtureAppRoot, "scripts"), "dir")
	corePlaybookDir = join(fixtureAppRoot, "data", "playbooks", CORE_PLAYBOOK_ID)
	mkdirSync(corePlaybookDir, { recursive: true })
	writeFileSync(
		join(corePlaybookDir, "playbook.json"),
		JSON.stringify({ name: "Soul Update", enabled: false, schedule: null }),
	)
	writeFileSync(join(corePlaybookDir, "playbook.js"), 'await prompt("summarize.md");\n')
	writeFileSync(join(corePlaybookDir, "summarize.md"), "Summarize the supplied context.\n")
	copyFileSync(join(process.cwd(), "data", "llm-strings.json"), join(fixtureAppRoot, "data", "llm-strings.json"))

	copyFileSync(join(process.cwd(), "data/runtime.json"), join(fixtureAppRoot, "data/runtime.json"))

	// Isolate ALL data under a temp dir.
	vi.resetModules()
	vi.doMock("$lib/server/core/app-root", () => ({ appRoot: () => fixtureAppRoot }))
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: claraDir,
		SHARED_DIR: join(claraDir, "shared"),
		USERS_DIR: join(claraDir, "users"),
		PLAYBOOKS_DIR: join(claraDir, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))

	const { createApp } = await import("./app")
	const { appRoot } = await import("$lib/server/core/app-root")
	corePlaybookDir = join(appRoot(), "data", "playbooks", CORE_PLAYBOOK_ID)
	expect(existsSync(corePlaybookDir)).toBe(true)
	coreHashBefore = coreHash()

	const app = createApp()
	const { serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`

	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL })

	// Authenticate via the real login endpoint (default user "user-1", default PIN "0000").
	const login = await context.request.post(`${baseURL}/api/auth/login`, { data: { userId: "user-1", pin: "0000" } })
	expect(login.ok()).toBe(true)

	page = await context.newPage()
	await page.goto(`${baseURL}/app/playbooks`, { waitUntil: "domcontentloaded" })
}, 120_000)

afterAll(async () => {
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (claraDir) rmSync(join(claraDir, ".."), { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/app-root")
	vi.doUnmock("$lib/server/core/paths")
})

describe("folder-playbook editing (browser e2e)", () => {
	it("opens a folder playbook showing the file browser and metadata form", async () => {
		await page.locator(".list-row", { hasText: "Soul Update" }).first().click()
		// Files sidebar renders with the orchestrator + step files.
		await page.locator(".folder-file-list").waitFor({ state: "visible" })
		await page
			.locator(".folder-file-list")
			.getByRole("button", { name: "playbook.js", exact: true })
			.waitFor({ state: "visible" })
		await page.locator(".folder-file-name", { hasText: "summarize.md" }).waitFor({ state: "visible" })
		// Metadata form renders (the old frontmatter Schedule crash is gone).
		expect(await page.locator(".playbook-metadata-panel").getByLabel("Name").inputValue()).toBe("Soul Update")
		expect(await page.getByText("Schedule", { exact: true }).count()).toBe(0)
		expect(await page.getByLabel("Enabled", { exact: true }).count()).toBe(0)
	})

	it("saves metadata changes to playbook.json via copy-on-write, leaving core untouched", async () => {
		const before = coreSnapshot()
		const meta = page.locator(".playbook-metadata-panel")
		await meta.getByLabel("Name").fill("Soul Update (e2e)")
		await meta.getByRole("button", { name: "Save" }).click()

		await waitForFile(
			userPlaybookFile("playbook.json"),
			(c) => (JSON.parse(c) as { name?: string }).name === "Soul Update (e2e)",
		)

		// Copy-on-write brought ALL step files into the override (so it still runs).
		expect(existsSync(userPlaybookFile("playbook.js"))).toBe(true)
		expect(existsSync(userPlaybookFile("summarize.md"))).toBe(true)
		// The read-only core playbook is byte-for-byte unchanged.
		expect(coreSnapshot()).toEqual(before)
	})

	it("creates and deletes a step file from the UI", async () => {
		page.once("dialog", (d) => d.accept("e2e-step.sh"))
		await page.locator('button[aria-label="New file"]').click()
		await waitForFile(userPlaybookFile("e2e-step.sh"))
		await page.locator(".folder-file-name", { hasText: "e2e-step.sh" }).waitFor({ state: "visible" })

		page.once("dialog", (d) => d.accept())
		await page.locator('button[aria-label="Delete e2e-step.sh"]').click()
		await waitForGone(userPlaybookFile("e2e-step.sh"))
	})

	it("edits a step file in the code editor and saves it to disk", async () => {
		await page.locator(".folder-file-name", { hasText: "summarize.md" }).click()
		const editor = page.locator(".folder-file-editor .cm-content")
		await expect.poll(() => editor.textContent()).toContain("Summarize the supplied context.")
		await editor.locator(".cm-line").first().click()
		await editor.press("ControlOrMeta+A")
		await editor.pressSequentially("E2E edited summary prompt.")
		await expect.poll(() => editor.textContent()).toContain("E2E edited summary prompt.")
		await page.locator(".folder-file-editor").getByRole("button", { name: "Save" }).click()

		await waitForFile(userPlaybookFile("summarize.md"), (c) => c.includes("E2E edited summary prompt."))
	})

	it("rejects traversal and protected-file deletes over the real authenticated API", async () => {
		const base = `${baseURL}/api/playbooks/${CORE_PLAYBOOK_ID}`
		// A traversal filename must be refused, and must not write outside the playbook dir.
		const create = await context.request.post(`${base}/files`, { data: { name: "../../escaped.sh", content: "x" } })
		expect(create.status()).toBe(400)
		expect(existsSync(join(claraDir, "playbooks", "escaped.sh"))).toBe(false)
		expect(existsSync(join(claraDir, "escaped.sh"))).toBe(false)

		// The orchestrator file cannot be deleted, in any case.
		expect((await context.request.delete(`${base}/files/playbook.js`)).status()).toBe(409)
		expect((await context.request.delete(`${base}/files/playbook.JS`)).status()).toBe(409)
	})

	it("leaves the read-only core playbook byte-identical after every edit", () => {
		// Despite all the edits above, the override lives under the temp data dir and
		// the shipped core playbook is never mutated.
		expect(coreHash()).toBe(coreHashBefore)
	})
	it("creates and deletes a new folder playbook through the UI", async () => {
		await page.getByRole("button", { name: "New", exact: true }).click()
		const folder = join(claraDir, "playbooks", "new-playbook")
		await waitForFile(join(folder, "playbook.js"))
		await waitForFile(join(folder, "playbook.json"))
		await expect
			.poll(() => page.locator(".playbook-metadata-panel").getByLabel("Name").inputValue())
			.toBe("New Playbook")
		await page
			.locator(".folder-file-list")
			.getByRole("button", { name: "playbook.js", exact: true })
			.waitFor({ state: "visible" })
		expect(await page.getByText("Playbook Markdown", { exact: true }).count()).toBe(0)
		page.once("dialog", (dialog) => dialog.accept())
		await page.getByRole("button", { name: "Delete", exact: true }).click()
		await waitForGone(folder)
	})
})

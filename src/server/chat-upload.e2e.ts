import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import type { Asset, ExternalContextPart } from "@clara/shared"

/**
 * Guards the composer attachment flow end-to-end: choosing a file must upload it
 * (POST /api/chat/attachments) and render it ready to send. Reproduces the bug
 * where the picked file went nowhere — the input's live FileList was cleared
 * (`value = ""`) before the async upload read it, so zero files were uploaded.
 */

function gate() {
	let resolve!: () => void
	const promise = new Promise<void>((done) => {
		resolve = done
	})
	return { promise, resolve }
}

let claraDir: string
let server: ServerType
let baseURL: string
let browser: Browser
let context: BrowserContext
let page: Page

beforeAll(async () => {
	claraDir = join(mkdtempSync(join(tmpdir(), "clara-upload-")), ".clara")
	mkdirSync(claraDir, { recursive: true })
	mkdirSync(join(claraDir, "tasks"), { recursive: true })
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: claraDir,
		SHARED_DIR: join(claraDir, "shared"),
		USERS_DIR: join(claraDir, "users"),
		PLAYBOOKS_DIR: join(claraDir, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	vi.doMock("$lib/server/playbooks/queue-worker", () => ({
		ensurePlaybookQueueStarted: vi.fn(() => Promise.resolve()),
	}))
	const { createApp } = await import("./app")
	const app = createApp()
	const { serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } })
	const login = await context.request.post(`${baseURL}/api/auth/login`, { data: { userId: "user-1", pin: "0000" } })
	expect(login.ok()).toBe(true)
	page = await context.newPage()
}, 120_000)

afterAll(async () => {
	const { stopChatMessageQueue } = await import("$lib/server/chat/message-queue")
	stopChatMessageQueue()
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (claraDir) rmSync(join(claraDir, ".."), { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/playbooks/queue-worker")
})

const PNG_1x1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
)

describe("composer attachment upload (browser e2e)", () => {
	it("uploads a chosen photo and shows it as a pending attachment", async () => {
		const uploads: number[] = []
		page.on("response", (r) => {
			if (r.url().includes("/api/chat/attachments") && r.request().method() === "POST") uploads.push(r.status())
		})

		await page.goto(`${baseURL}/app/chat`, { waitUntil: "domcontentloaded" })
		await page.getByLabel("Message").waitFor({ state: "visible" })

		const inputs = page.locator('input[type="file"]')
		const meta = await inputs.evaluateAll((els) =>
			els.map((e) => ({ accept: e.getAttribute("accept"), capture: e.getAttribute("capture") })),
		)
		const photos = inputs.nth(meta.findIndex((m) => m.accept === "image/*" && !m.capture))
		await photos.setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: PNG_1x1 })

		// The pending thumbnail only appears if the file was uploaded and accepted.
		await page.locator(".pending-attachment-image img").first().waitFor({ state: "visible", timeout: 15_000 })
		expect(uploads).toEqual([201])
		expect(await page.locator(".pending-attachment-image img").count()).toBe(1)
	})

	it("uploads a chosen MP4 and shows it as a pending file attachment", async () => {
		const uploads: number[] = []
		page.on("response", (r) => {
			if (r.url().includes("/api/chat/attachments") && r.request().method() === "POST") uploads.push(r.status())
		})

		await page.goto(`${baseURL}/app/chat`, { waitUntil: "domcontentloaded" })
		await page.getByLabel("Message").waitFor({ state: "visible" })

		const inputs = page.locator('input[type="file"]')
		const meta = await inputs.evaluateAll((els) => els.map((e) => e.getAttribute("accept")))
		const files = inputs.nth(meta.findIndex((accept) => accept === null))
		const completed = page.waitForResponse(
			(response) => response.url().endsWith("/api/chat/attachments") && response.request().method() === "POST",
		)
		await files.setInputFiles({
			name: "clip.mp4",
			mimeType: "video/mp4",
			buffer: Buffer.from("small-test-video"),
		})

		const pending = page.locator(".pending-attachment-file", { hasText: "clip.mp4" })
		await pending.waitFor({ state: "visible", timeout: 15_000 })
		expect(uploads).toEqual([201])
		await expect(pending.textContent()).resolves.toContain("video/mp4")
		const part = (await (await completed).json()) as ExternalContextPart & { uri: string }
		expect(part.uri).toMatch(/^@\/users\/user-1\/assets\/[^/]+\.mp4$/)
		expect(readFileSync(join(claraDir, part.uri.slice(2)), "utf8")).toBe("small-test-video")
		const assets = (await (await context.request.get(`${baseURL}/api/assets`)).json()) as Asset[]
		const asset = assets.find((entry) => entry.filename === "clip.mp4")!
		expect(asset).toMatchObject({ mimeType: "video/mp4", source: "upload" })
		expect((await context.request.get(`${baseURL}/api/assets/${asset.id}`)).ok()).toBe(true)
		expect(existsSync(join(claraDir, "Incoming"))).toBe(false)
	})

	it("stores a PDF upload in the same asset library and serves its original bytes", async () => {
		const bytes = Buffer.from("%PDF-1.7\noriginal document\n%%EOF")
		const upload = await context.request.post(`${baseURL}/api/chat/attachments`, {
			headers: { "content-type": "application/pdf", "x-clara-filename": "document.pdf" },
			data: bytes,
		})
		expect(upload.status()).toBe(201)
		const part = (await upload.json()) as ExternalContextPart & { uri: string }
		expect(part.uri).toMatch(/^@\/users\/user-1\/assets\/[^/]+\.pdf$/)
		expect(readFileSync(join(claraDir, part.uri.slice(2)))).toEqual(bytes)
		const assets = (await (await context.request.get(`${baseURL}/api/assets`)).json()) as Asset[]
		const asset = assets.find((entry) => entry.filename === "document.pdf")!
		const download = await context.request.get(`${baseURL}/api/assets/${asset.id}`)
		expect(download.ok()).toBe(true)
		expect(await download.body()).toEqual(bytes)
		expect(existsSync(join(claraDir, "Incoming"))).toBe(false)
	})
})

it("accepts sends during upload and keeps the file attached to its original queued message", async () => {
	const uploadGate = gate()
	const sent: { parts: { type: string; text?: string }[] }[] = []
	await page.route("**/api/chat/attachments", async (route) => {
		await uploadGate.promise
		await route.continue()
	})
	await page.route("**/api/chat/queue", async (route) => {
		if (route.request().method() !== "POST") {
			await route.continue()
			return
		}
		const payload = route.request().postDataJSON() as { content: (typeof sent)[number] }
		sent.push(payload.content)
		await route.continue()
	})
	try {
		await page.goto(`${baseURL}/app/chat`)
		const composer = page.getByLabel("Message")
		const photos = page.locator('input[type="file"][accept="image/*"]:not([capture])')
		await photos.setInputFiles({ name: "queued-photo.png", mimeType: "image/png", buffer: PNG_1x1 })
		await composer.fill("with the photo")
		expect(await composer.isEnabled()).toBe(true)
		await page.getByRole("button", { name: "Send", exact: true }).click()
		await composer.fill("text after the photo")
		await page.getByRole("button", { name: "Send", exact: true }).click()
		await composer.fill("new draft while uploading")
		expect(sent).toEqual([])
		uploadGate.resolve()
		await expect.poll(() => sent.length).toBe(2)
		expect(sent[0].parts.some((part) => part.type === "image")).toBe(true)
		expect(JSON.stringify(sent[0])).toContain("with the photo")
		expect(sent[1].parts.map((part) => part.type)).toEqual(["text"])
		expect(JSON.stringify(sent[1])).toContain("text after the photo")
		expect(await composer.inputValue()).toBe("new draft while uploading")
		expect(await page.locator(".pending-attachment-image img").count()).toBe(0)
	} finally {
		uploadGate.resolve()
		await page.unroute("**/api/chat/attachments")
		await page.unroute("**/api/chat/queue")
	}
})

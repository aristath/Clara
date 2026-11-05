import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"

/**
 * Real-browser guard: a wide message must NOT make the chat (or the page) scroll
 * horizontally. Seeds a session with an assistant reply full of classic overflow sources
 * — a long unbroken URL token, a fenced code line, and a 5-column markdown table — then
 * asserts at 390 and 360px that nothing spills past the right edge, no element other than
 * a <pre> is a horizontal scroller, and the document itself cannot scroll sideways.
 */

let claraDir: string
let server: ServerType
let baseURL: string
let browser: Browser
let context: BrowserContext
let page: Page

interface Offender {
	tag: string
	cls: string
	right: number
	width: number
	text: string
}

beforeAll(async () => {
	claraDir = join(mkdtempSync(join(tmpdir(), "clara-e2e-overflow-")), ".clara")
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
	await page.addInitScript(() => {
		try {
			Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true })
		} catch {
			/* non-secure-context reproduction; the guard must not rely on it */
		}
	})
}, 120_000)

afterAll(async () => {
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (claraDir) rmSync(join(claraDir, ".."), { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/playbooks/queue-worker")
})

async function offenders(): Promise<Offender[]> {
	return page.evaluate(() => {
		const vw = window.innerWidth
		const isScrollableX = (el: Element) => {
			const s = getComputedStyle(el)
			return (s.overflowX === "auto" || s.overflowX === "scroll") && el.scrollWidth > el.clientWidth + 1
		}
		const out: Offender[] = []
		for (const el of Array.from(document.body.querySelectorAll("*"))) {
			const r = el.getBoundingClientRect()
			if (r.width === 0 || r.height === 0) continue
			if (r.right <= vw + 1) continue
			let cur: Element | null = el
			let excused = false
			while (cur && cur !== document.body) {
				if (isScrollableX(cur)) {
					excused = true
					break
				}
				cur = cur.parentElement
			}
			if (excused) continue
			out.push({
				tag: el.tagName.toLowerCase(),
				cls: typeof el.className === "string" ? el.className : "",
				right: Math.round(r.right),
				width: Math.round(r.width),
				text: (el.textContent || "").trim().slice(0, 40),
			})
		}
		return out.sort((a, b) => b.right - a.right).slice(0, 8)
	})
}

describe("chat does not overflow with a wide reply (browser e2e)", () => {
	it("keeps the viewport at 100vw when a message has wide content", async () => {
		// Seed a session with an assistant reply full of classic overflow sources: a long
		// unbroken token, a fenced code line, and a 5-column markdown table. Seeding (rather
		// than sending) makes the message persist so it isn't wiped by the post-run refetch.
		const reply = [
			`See https://example.com/api/v1/${"x".repeat(140)}/resource for details.`,
			"",
			"```bash",
			`curl -s https://example.com/api/v1/${"y".repeat(140)}/resource | jq '.data'`,
			"```",
			"",
			"| Column One | Column Two | Column Three | Column Four | Column Five |",
			"| --- | --- | --- | --- | --- |",
			"| alpha-value | beta-value | gamma-value | delta-value | epsilon-value |",
		].join("\n")

		const created = await context.request.post(`${baseURL}/api/sessions`, { data: { name: "Overflow probe" } })
		expect(created.ok()).toBe(true)
		const session = (await created.json()) as { id: string }
		const appended = await context.request.post(`${baseURL}/api/sessions/${session.id}/messages`, {
			data: { role: "assistant", content: reply },
		})
		expect(appended.ok()).toBe(true)

		await page.goto(`${baseURL}/app/chat`, { waitUntil: "domcontentloaded" })
		// The seeded session is the only one, so it loads by default; wait for the table to render.
		await page.getByText("epsilon-value", { exact: false }).first().waitFor({ state: "visible", timeout: 15_000 })

		const rogue = await page.evaluate(() => {
			const out = []
			for (const el of Array.from(document.querySelectorAll("*"))) {
				const s = getComputedStyle(el)
				const scrollsX =
					(s.overflowX === "auto" || s.overflowX === "scroll") && el.scrollWidth > el.clientWidth + 1
				if (!scrollsX) continue
				if (el.tagName.toLowerCase() === "pre") continue // code blocks may scroll
				// Hosts with more GPUs scroll their meters inside the viewport-bounded bottom bar.
				if (el.classList.contains("systembar-meters") && el.getBoundingClientRect().right <= innerWidth)
					continue
				out.push({
					tag: el.tagName.toLowerCase(),
					cls: typeof el.className === "string" ? el.className : "",
					sw: el.scrollWidth,
					cw: el.clientWidth,
				})
			}
			return out
		})
		expect(rogue, `rogue horizontal scrollers: ${JSON.stringify(rogue, null, 2)}`).toEqual([])

		for (const width of [390, 360]) {
			await page.setViewportSize({ width, height: 844 })
			await page.waitForTimeout(300)
			const found = await offenders()
			if (found.length > 0) console.log(`[overflow @${width}px]`, JSON.stringify(found, null, 2))
			expect(found, `overflow @${width}px: ${JSON.stringify(found, null, 2)}`).toEqual([])
			// The page itself must not be horizontally scrollable at all.
			const docScroll = await page.evaluate(
				() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
			)
			expect(docScroll, `document scrolls ${docScroll}px horizontally @${width}px`).toBeLessThanOrEqual(1)
		}
	})
})

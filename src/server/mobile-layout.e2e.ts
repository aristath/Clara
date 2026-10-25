import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"

/**
 * Real-browser mobile-layout regression guard. At a phone viewport (iPhone 12: 390×844)
 * every main route must fit horizontally — no page-level horizontal scroll, no element
 * spilling past the viewport's right edge. This reproduces the exact complaint that the
 * app didn't fit on mobile and had to be zoomed out before use.
 *
 * `overflow-x: hidden` on html/body merely HIDES the page scrollbar; it doesn't fix
 * layout, so this measures element geometry (getBoundingClientRect, unaffected by clip)
 * rather than documentElement.scrollWidth. The few intentionally-wide things (tables,
 * code blocks) must carry their OWN scroller, so they're excluded by walking up the DOM:
 * an offender only counts if no ancestor is itself horizontally scrollable.
 */

let claraDir: string
let server: ServerType
let baseURL: string
let browser: Browser
let context: BrowserContext
let page: Page

const ROUTES = [
	"/chat",
	"/overview",
	"/playbooks",
	"/runs",
	"/files",
	"/artifacts",
	"/profile",
	"/settings",
	"/memory",
	"/calendar",
	"/todos",
	"/skills",
	"/diagnostics",
]

interface Offender {
	tag: string
	cls: string
	id: string
	right: number
	width: number
	text: string
}

beforeAll(async () => {
	claraDir = mkdtempSync(join(tmpdir(), "clara-e2e-mobile-"))
	mkdirSync(join(claraDir, "playbooks"), { recursive: true })

	// Seed a playbook whose strings are pathologically long and UNBROKEN — file paths, URLs, model
	// ids — the exact content that, in a flex/grid cell lacking min-width:0/overflow-wrap, refuses
	// to shrink and shoves the whole row past a phone's right edge. This makes the data-driven
	// overflow reproducible without touching production data.
	const longId = "a".repeat(90)
	const playbookDir = join(claraDir, "playbooks", "overflow-probe")
	mkdirSync(playbookDir, { recursive: true })
	writeFileSync(
		join(playbookDir, "playbook.json"),
		JSON.stringify(
			{
				name: `Reproduce-mobile-overflow-with-a-very-long-unbroken-playbook-name-${longId}`,
				enabled: true,
				schedule: "0 3 * * *",
				description: `See https://example.com/very/long/unbroken/path/${longId}/that/never/wraps and model qwen3-235b-a22b-instruct-2507-${longId}`,
				tags: [`extremely-long-single-tag-token-${longId}`, "CORE"],
				cwd: `/var/home/aristath/.clara/playbooks/artifacts/${longId}`,
				timeout: 3600,
			},
			null,
			2,
		),
	)
	writeFileSync(join(playbookDir, "playbook.js"), "export default async function () {}\n")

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
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (claraDir) rmSync(claraDir, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/playbooks/queue-worker")
})

async function offendersFor(path: string, width: number): Promise<Offender[]> {
	await page.setViewportSize({ width, height: 844 })
	await page.goto(`${baseURL}/app${path}`, { waitUntil: "domcontentloaded" })
	// Let the route settle (data fetches, layout) before measuring.
	await page.waitForTimeout(600)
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
			// Excused if it or any ancestor provides its own horizontal scroller.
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
				id: el.id || "",
				right: Math.round(r.right),
				width: Math.round(r.width),
				text: (el.textContent || "").trim().slice(0, 40),
			})
		}
		// Narrow to the WIDEST few; descendants of a wide box are noise.
		return out.sort((a, b) => b.right - a.right).slice(0, 8)
	})
}

// 390 = iPhone 12/13/14; 360 = the most common Android logical width. The app must fit both.
const WIDTHS = [390, 360]

describe("mobile layout fits the viewport (browser e2e)", () => {
	for (const width of WIDTHS) {
		for (const route of ROUTES) {
			it(`has no horizontal overflow on ${route} at ${width}px`, async () => {
				const offenders = await offendersFor(route, width)
				if (offenders.length > 0) {
					console.log(`\n[overflow] ${route} @${width}px`)
					for (const o of offenders) {
						console.log(`  ${o.tag}#${o.id}.${o.cls} right=${o.right} w=${o.width} "${o.text}"`)
					}
				}
				expect(offenders, `overflow on ${route} @${width}px: ${JSON.stringify(offenders, null, 2)}`).toEqual([])
			})
		}
	}
})

it("shows persisted and live Clara status in the topbar across reloads", async () => {
	const text = "📖 " + "Reading a long document ".repeat(15)
	const saved = await context.request.post(`${baseURL}/api/status`, { data: { text } })
	expect(saved.ok()).toBe(true)
	await page.setViewportSize({ width: 360, height: 844 })
	await page.goto(`${baseURL}/app/chat`, { waitUntil: "domcontentloaded" })
	const status = page.locator(".app-topbar").getByRole("status", { name: "Clara status" })
	await status.waitFor()
	await expect.poll(() => status.textContent()).toBe(text.trim())
	const bounds = await status.boundingBox()
	expect(bounds).not.toBeNull()
	expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(361)
	const updated = await context.request.post(`${baseURL}/api/status`, { data: { text: "Thinking now" } })
	expect(updated.ok()).toBe(true)
	await expect.poll(() => status.textContent()).toBe("Thinking now")
	await page.reload({ waitUntil: "domcontentloaded" })
	await expect.poll(() => status.textContent()).toBe("Thinking now")
})

it("keeps long chat titles inside the active and archived sidebar lists", async () => {
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { createChatSession, updateChatSession, appendChatMessage } = await import("$lib/server/chat/sessions")
	const titles = [
		"A long conversation title with several words and memories ".repeat(4).trim(),
		`https://example.com/${"a".repeat(180)}`,
		"Αναμνήσεις💜".repeat(18),
	]
	runWithUserContext("user-1", () => {
		for (const archived of [false, true])
			for (const title of titles) {
				const chat = createChatSession(title)
				appendChatMessage(chat.id, "assistant", "Unread layout fixture")
				if (archived) updateChatSession(chat.id, { archived: true })
			}
	})
	for (const width of [360, 390, 1280]) {
		await page.setViewportSize({ width, height: 844 })
		await page.goto(`${baseURL}/app/overview`)
		await page.getByRole("button", { name: "Open navigation", exact: true }).click()
		const drawer = page.locator(".nav-drawer-body")
		for (const scope of ["Active", "Archived"]) {
			await drawer.getByRole("button", { name: scope, exact: true }).click()
			await expect.poll(() => drawer.locator(".session-row").count()).toBe(titles.length)
			const layout = await drawer.evaluate((element) => {
				const list = element.querySelector<HTMLElement>(".recents-list")!
				const listBounds = list.getBoundingClientRect()
				return {
					drawerFits: element.scrollWidth <= element.clientWidth + 1,
					listFits: list.scrollWidth <= list.clientWidth + 1,
					rows: [...list.querySelectorAll<HTMLElement>(".session-row")].map((row) => {
						const main = row.querySelector<HTMLElement>(".session-row-main")!
						const title = main.querySelector<HTMLElement>(".session-row-title")!
						const actions = row.querySelector<HTMLElement>('button[aria-label="Session actions"]')!
						const actionBounds = actions.getBoundingClientRect()
						return {
							clipped: title.scrollWidth > title.clientWidth,
							singleLine:
								title.getBoundingClientRect().height <=
								parseFloat(getComputedStyle(title).lineHeight) + 1,
							actionsFit:
								actionBounds.width > 15 &&
								actionBounds.left >= listBounds.left &&
								actionBounds.right <= listBounds.right + 1,
						}
					}),
				}
			})
			expect(layout, `${scope} chats at ${width}px`).toEqual({
				drawerFits: true,
				listFits: true,
				rows: titles.map(() => ({ clipped: true, singleLine: true, actionsFit: true })),
			})
		}
		await page.screenshot({ path: `/tmp/clara-sidebar-titles-${width}.png` })
	}
})

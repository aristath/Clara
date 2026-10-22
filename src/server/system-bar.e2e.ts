import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import type { SystemMetrics } from "@clara/shared"

let directory: string
let server: ServerType
let browser: Browser
let context: BrowserContext
let baseURL: string
let offline = false
const snapshot: SystemMetrics = {
	sampledAt: Date.now(),
	subconsciousActive: false,
	cpuLoadPercent: 25,
	cpuTemperatureCelsius: 97,
	ramTemperatureCelsius: 55,
	ram: { usedBytes: 8 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, loadPercent: 25 },
	gpus: [false, false, true].map((integrated, index) => ({
		id: `0000:0${index + 1}:00.0`,
		name: ["RTX 3090", "Intel Arc Pro B60", "AMD iGPU"][index],
		integrated,
		memoryKind: integrated ? "shared" : "vram",
		memory: { usedBytes: 12 * 1024 ** 3, totalBytes: 24 * 1024 ** 3, loadPercent: 50 },
		temperatureCelsius: [55, 70, 80][index],
		loadPercent: 80,
		loadSource: "device",
	})),
}

beforeAll(async () => {
	directory = mkdtempSync(join(tmpdir(), "clara-systembar-e2e-"))
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: directory,
		SHARED_DIR: join(directory, "shared"),
		USERS_DIR: join(directory, "users"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
		PLAYBOOKS_DIR: directory + "/playbooks",
	}))
	vi.doMock("$lib/server/observability/system-metrics", () => ({
		readSystemMetrics: () => {
			if (offline) throw new Error("offline")
			return Promise.resolve(snapshot)
		},
	}))
	const { createApp } = await import("./app")
	const { serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: createApp().fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL })
})

afterAll(async () => {
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (directory) rmSync(directory, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/observability/system-metrics")
})

it("authenticates telemetry and keeps coloured text readings clear of the composer on desktop/mobile", async () => {
	expect((await fetch(`${baseURL}/api/system/metrics`)).status).toBe(401)
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
	const response = await context.request.get("/api/system/metrics")
	expect(response.headers()["cache-control"]).toBe("no-store")
	expect(await response.json()).toEqual(snapshot)
	const page = await context.newPage()
	await page.goto("/app/chat")
	await page.waitForFunction(
		() => document.querySelector('[aria-label="CPU load"]')?.getAttribute("aria-valuenow") === "25",
	)
	await page.locator(".composer-row").waitFor()
	await page.getByRole("status", { name: "Subconscious idle", exact: true }).waitFor()
	snapshot.subconsciousActive = true
	await page.getByRole("status", { name: "Subconscious working", exact: true }).waitFor()
	for (const width of [1280, 760, 360, 320]) {
		await page.setViewportSize({ width, height: 800 })
		const layout = await page.evaluate(() => {
			const bar = document.querySelector(".app-systembar")!.getBoundingClientRect()
			const composer = document.querySelector(".composer-row")!.getBoundingClientRect()
			const meters = [...document.querySelectorAll(".resource-reading")]
			const brain = document.querySelector(".subconscious-indicator")!.getBoundingClientRect()
			return {
				count: meters.length,
				valuesVisible: meters.every(
					(meter) => getComputedStyle(meter.querySelector(".resource-value")!).display !== "none",
				),
				noPageOverflow: document.documentElement.scrollWidth === innerWidth,
				composerVisible: composer.bottom <= bar.top,
				pinned: bar.bottom === innerHeight,
				inside: meters.every((meter) => {
					const rect = meter.getBoundingClientRect()
					return (
						rect.left >= 0 && rect.right <= innerWidth && rect.top >= bar.top && rect.bottom <= bar.bottom
					)
				}),
				textOnly: !document.querySelector(".resource-meter-leds"),
				brainVisible:
					brain.left >= 0 && brain.right <= innerWidth && brain.top >= bar.top && brain.bottom <= bar.bottom,
			}
		})
		expect(layout).toEqual({
			count: 13,
			valuesVisible: true,
			noPageOverflow: true,
			composerVisible: true,
			pinned: true,
			inside: true,
			textOnly: true,
			brainVisible: true,
		})
		if (width === 1280 || width === 360)
			await page.screenshot({ path: `/tmp/clara-systembar-${width}.png`, fullPage: true })
	}
	await page.emulateMedia({ reducedMotion: "reduce" })
	expect(
		await page.locator(".subconscious-indicator").evaluate((element) => getComputedStyle(element).animationName),
	).toBe("none")
	// Real styles must distinguish all four bands in both themes.
	for (const theme of ["light", "dark"]) {
		await page.evaluate(
			(scheme) => document.documentElement.setAttribute("data-mantine-color-scheme", scheme),
			theme,
		)
		const colours = await page.evaluate(() =>
			["low", "mid", "high", "critical"].map((level) => {
				const value = document.querySelector(`.resource-reading[data-level="${level}"] .resource-value`)!
				return getComputedStyle(value).color
			}),
		)
		expect(new Set(colours).size).toBe(4)
	}
	offline = true
	await page.waitForFunction(() => document.querySelectorAll('.resource-reading[data-status="stale"]').length === 13)
	expect(await page.getByRole("meter", { name: "CPU temperature", exact: true }).textContent()).toContain("~97°C")
	expect(await page.getByRole("meter", { name: "GPU1 load", exact: true }).getAttribute("aria-valuenow")).toBe("80")
	offline = false
	await page.waitForFunction(() => document.querySelectorAll('.resource-reading[data-status="live"]').length === 13)
	await page.getByLabel("Open terminal").click()
	await page.locator(".terminal-pane").waitFor()
	expect(
		await page
			.locator(".app-workspace")
			.evaluate(
				(element) =>
					element.getBoundingClientRect().bottom <=
					document.querySelector(".app-systembar")!.getBoundingClientRect().top,
			),
	).toBe(true)
	await page.close()
})

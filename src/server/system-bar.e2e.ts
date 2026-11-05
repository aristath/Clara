import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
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
	gpuPower: {
		gpuId: "0000:01:00.0",
		powerLimitWatts: 275,
		normalPowerLimitWatts: 275,
		turboPowerLimitWatts: 350,
	},
}

beforeAll(async () => {
	directory = join(mkdtempSync(join(tmpdir(), "clara-systembar-e2e-")), ".clara")
	mkdirSync(directory, { recursive: true })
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
	vi.doMock("$lib/server/observability/gpu-power", () => ({
		readGpuPower: () => snapshot.gpuPower,
		setGpuTurbo: (turbo: boolean) => {
			snapshot.gpuPower = { ...snapshot.gpuPower!, powerLimitWatts: turbo ? 350 : 275 }
			return snapshot.gpuPower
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
	if (directory) rmSync(join(directory, ".."), { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/observability/system-metrics")
	vi.doUnmock("$lib/server/observability/gpu-power")
})

it("authenticates telemetry and keeps coloured text readings clear of the composer on desktop/mobile", async () => {
	expect((await fetch(`${baseURL}/api/system/metrics`)).status).toBe(401)
	expect((await fetch(`${baseURL}/api/system/gpu-power`, { method: "POST", body: '{"turbo":true}' })).status).toBe(
		401,
	)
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
	const turbo = page.getByRole("button", { name: "GPU1 Turbo", exact: true })
	await expect.poll(() => turbo.getAttribute("title")).toContain("275 W")
	expect(await turbo.textContent()).toBe("")
	const icon = turbo.locator("svg")
	expect(await icon.evaluate((el) => getComputedStyle(el).animationName)).toBe("none")
	expect((await context.request.post("/api/system/gpu-power", { data: { turbo: "yes" } })).status()).toBe(400)
	await turbo.click()
	await expect.poll(() => turbo.getAttribute("aria-pressed")).toBe("true")
	expect(await turbo.getAttribute("title")).toContain("350 W")
	expect(await icon.evaluate((el) => getComputedStyle(el).animationName)).toBe("gpu-turbo-pulse")
	const activeColour = await turbo.evaluate((el) => getComputedStyle(el).color)
	const [red, green, blue] = activeColour.match(/\d+/g)!.map(Number)
	expect(red).toBeGreaterThan(green + 40)
	expect(red).toBeGreaterThan(blue + 40)
	await page.emulateMedia({ reducedMotion: "reduce" })
	expect(await icon.evaluate((el) => getComputedStyle(el).animationName)).toBe("none")
	expect(await turbo.evaluate((el) => getComputedStyle(el).color)).toBe(activeColour)
	await page.emulateMedia({ reducedMotion: "no-preference" })
	await turbo.click()
	await expect.poll(() => turbo.getAttribute("aria-pressed")).toBe("false")
	expect(await turbo.getAttribute("title")).toContain("275 W")
	expect(await icon.evaluate((el) => getComputedStyle(el).animationName)).toBe("none")
	const inactiveColour = await turbo.evaluate((el) => getComputedStyle(el).color)
	const channels = inactiveColour.match(/\d+/g)!.map(Number)
	expect(channels[0]).toBe(channels[1])
	expect(channels[1]).toBe(channels[2])
	await page.getByRole("status", { name: "Subconscious idle", exact: true }).waitFor()
	snapshot.subconsciousActive = true
	await page.getByRole("status", { name: "Subconscious working", exact: true }).waitFor()
	for (const width of [1280, 760, 360, 320]) {
		await page.setViewportSize({ width, height: 800 })
		if (width > 760) {
			const centerSpread = await page.evaluate(() => {
				const elements = [
					...document.querySelectorAll(".resource-reading, .gpu-turbo-icon svg, .subconscious-indicator"),
				]
				const centers = elements.map((element) => {
					const rect = element.getBoundingClientRect()
					return rect.top + rect.height / 2
				})
				return Math.max(...centers) - Math.min(...centers)
			})
			expect(centerSpread).toBeLessThanOrEqual(1)
		}
		const layout = await page.evaluate(() => {
			const bar = document.querySelector(".app-systembar")!.getBoundingClientRect()
			const composer = document.querySelector(".composer-row")!.getBoundingClientRect()
			const meters = [...document.querySelectorAll(".resource-reading")]
			const brain = document.querySelector(".subconscious-indicator")!.getBoundingClientRect()
			const turbo = document.querySelector(".gpu-turbo-icon")!.getBoundingClientRect()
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
				turboVisible:
					turbo.left >= 0 && turbo.right <= innerWidth && turbo.top >= bar.top && turbo.bottom <= bar.bottom,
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
			turboVisible: true,
		})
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

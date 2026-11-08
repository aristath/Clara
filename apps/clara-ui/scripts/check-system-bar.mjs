/* global document, window */
import { nativeFixture } from "./native-fixture.mjs"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
const fixture = await nativeFixture(),
	listen = "127.0.0.1:" + fixture.port
const memory = (load) => ({ usedBytes: (load / 100) * 32 * 1024 ** 3, totalBytes: 32 * 1024 ** 3, loadPercent: load })
const gpu = (id, integrated = false) => ({
	id,
	name: "Device " + id,
	integrated,
	memoryKind: integrated ? "shared" : "vram",
	memory: memory(70),
	loadPercent: 42,
	temperatureCelsius: 52,
	loadSource: "device",
})
let metrics = {
	sampledAt: Date.now(),
	subconsciousActive: true,
	cpuLoadPercent: 20,
	cpuTemperatureCelsius: 55,
	ramTemperatureCelsius: 40,
	ram: memory(64),
	gpus: [gpu("gpu-a"), gpu("gpu-b"), gpu("gpu-i", true)],
	gpuPower: { gpuId: "gpu-a", powerLimitWatts: 275, normalPowerLimitWatts: 275, turboPowerLimitWatts: 350 },
}
let failMetrics = false,
	failPower = false,
	failControl = false,
	failList = false,
	failDetail = false,
	denyDetail = false,
	enabled = true,
	canInspect = true,
	holdMetrics = false,
	releaseMetrics,
	holdResult = false,
	releaseResult
const mutations = [],
	privateReads = [],
	errors = []
const text = (value) => ({ version: 1, parts: [{ type: "text", text: value }] })
const session = {
	id: "private-fixture",
	name: "Private fixture 19",
	kind: "thought",
	createdAt: 1000,
	updatedAt: 2000,
	archivedAt: null,
	status: "idle",
	pauseReason: null,
	source: { status: "available", id: "source-fixture", name: "Source chat" },
}
const contextSnapshot = {
	capturedAt: 2000,
	runId: "private-run",
	requestIndex: 2,
	template: { kind: "override", path: "context.md", sha256: "abc" },
	request: {
		model: "fixture-model",
		messages: [{ role: "system", content: "Private saved request sentinel" }],
		tools: [],
	},
}
const browser = fixture.browser
try {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
	page.on("pageerror", (error) => errors.push(error.message))
	await page.routeWebSocket("**/api/live/ws", (socket) =>
		socket.send(JSON.stringify({ type: "hello", instance: "system-fixture" })),
	)
	await page.route("**/api/**", async (route) => {
		const request = route.request(),
			url = new URL(request.url()),
			path = url.pathname,
			method = request.method(),
			json = (body, status = 200) => route.fulfill({ json: body, status })
		if (path === "/api/auth/status")
			return json({
				authenticated: true,
				activeUserId: canInspect ? "fixture" : "other",
				canInspectSubconscious: canInspect,
				users: [],
			})
		if (path === "/api/settings") return json({ defaultModel: "fixture-model", mcpServers: [] })
		if (path === "/api/health") return json({ llm: { models: ["fixture-model"] } })
		if (path === "/api/sessions" || path === "/api/skills") return json([])
		if (path === "/api/system/metrics") {
			const snapshot = structuredClone(metrics)
			if (holdMetrics) {
				holdMetrics = false
				await new Promise((resolve) => (releaseMetrics = resolve))
			}
			return failMetrics ? json({ message: "Probe unavailable" }, 503) : json(snapshot)
		}
		if (path === "/api/system/gpu-power") {
			const body = request.postDataJSON()
			mutations.push({ path, ...body })
			if (failPower) return json({ message: "Power change interrupted" }, 503)
			metrics.gpuPower.powerLimitWatts = body.turbo ? 350 : 275
			return json(metrics.gpuPower)
		}
		if (path.startsWith("/api/subconscious/")) privateReads.push(path)
		if (path === "/api/subconscious/control") {
			if (method === "POST") {
				const body = request.postDataJSON()
				mutations.push({ path, ...body })
				if (failControl) return json({ message: "Control write interrupted" }, 503)
				enabled = body.enabled
			}
			return json({ enabled })
		}
		if (path === "/api/subconscious/sessions")
			return failList
				? json({ message: "Session list interrupted" }, 503)
				: json({
						sessions: [
							session,
							{
								...session,
								id: "worker-fixture",
								kind: "worker",
								name: "Delegated fixture",
								archivedAt: 1000,
							},
						],
						warnings: [],
					})
		if (path.endsWith("/context")) return json({ snapshot: contextSnapshot })
		if (path.includes("/jobs/"))
			return json({
				record: { id: "job-19" },
				arguments: { query: "Saved job arguments sentinel" },
				result: { output: "Saved job result sentinel" },
				resultAvailable: true,
			})
		if (path.includes("/results/")) {
			if (holdResult) {
				holdResult = false
				await new Promise((resolve) => (releaseResult = resolve))
			}
			return json({ content: "Private extra result sentinel" })
		}
		if (path.startsWith("/api/subconscious/sessions/")) {
			if (denyDetail) return json({ message: "Private session is locked" }, 423)
			if (failDetail) return json({ message: "Detail interrupted" }, 503)
			const s = path.endsWith("worker-fixture")
				? { ...session, id: "worker-fixture", kind: "worker", name: "Delegated fixture" }
				: session
			return json({
				session: s,
				messages: [
					{
						id: 99,
						role: "assistant",
						created_at: 1000,
						state: "final",
						content: text("Private thinking sentinel"),
					},
				],
				runs: [
					{
						id: "private-run",
						status: "complete",
						events: [{ eventType: "llm.token", payload: "Saved event sentinel" }],
					},
				],
				queue: [],
				schedule: { nextWakeAt: 3000, completedAt: 1000, lastRestMinutes: 5 },
				jobs: [
					{
						id: "job-19",
						name: "Example job",
						status: "complete",
						createdAt: 1000,
						updatedAt: 2000,
						deliveredAt: 2000,
						eventStatus: "delivered",
						outcome: "Finished",
					},
				],
				children: [{ ...session, id: "worker-fixture", kind: "worker", name: "Delegated fixture" }],
				results: [{ id: "result-19", sizeBytes: 42 }],
				contribution: { text: "Returned contribution sentinel", createdAt: 2000 },
				warnings: [],
			})
		}
		return json({ message: "Unhandled fixture " + path }, 404)
	})
	await page.goto("http://" + listen + "/chat")
	const bar = page.locator(".clara-systembar"),
		summary = bar.locator(".system-summary"),
		sheet = bar.locator(".system-sheet")
	await summary.getByText("52°C", { exact: true }).waitFor()
	assert.equal((await bar.boundingBox()).height, 44)
	const composer = await page.locator(".chat-composer").boundingBox(),
		barBounds = await bar.boundingBox()
	assert.ok(composer.y + composer.height <= barBounds.y)
	assert.equal(privateReads.length, 0)
	await page.screenshot({ path: "/tmp/clara-systembar-mobile.png" })
	await summary.click()
	await sheet.getByRole("meter", { name: "GPU1 VRAM", exact: true }).waitFor()
	assert.equal(await sheet.getByRole("meter").count(), 13)
	assert.ok((await sheet.innerText()).includes("22.4 / 32.0 GiB"))
	const refresh = async () => {
		metrics.sampledAt++
		await sheet.getByRole("button", { name: "Refresh readings", exact: true }).click()
	}
	metrics.gpus[0].temperatureCelsius = 90
	metrics.gpus[0].memory = memory(98)
	metrics.ramTemperatureCelsius = 85
	await refresh()
	await sheet
		.getByRole("meter", { name: "GPU1 temperature", exact: true })
		.getByText("90°C", { exact: true })
		.waitFor()
	assert.ok((await summary.innerText()).includes("98%"))
	assert.ok((await summary.innerText()).includes("85°C"))
	await page.setViewportSize({ width: 320, height: 640 })
	await summary.locator(".summary-critical").waitFor({ state: "visible" })
	assert.equal(await summary.locator(".summary-critical").isVisible(), true)
	assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
	assert.ok(await summary.evaluate((button) => button.scrollWidth <= button.clientWidth))
	metrics.gpus[0].temperatureCelsius = null
	metrics.gpus[0].memory = memory(0)
	await refresh()
	await sheet
		.getByRole("meter", { name: "GPU1 temperature", exact: true })
		.getByText("~90°C", { exact: true })
		.waitFor()
	assert.equal(await sheet.getByRole("meter", { name: "GPU1 VRAM", exact: true }).getAttribute("aria-valuenow"), "0")
	metrics.gpus = metrics.gpus.filter((g) => g.id !== "gpu-a")
	await refresh()
	await page.waitForTimeout(100)
	assert.equal(
		await sheet.getByRole("meter", { name: "GPU1 load", exact: true }).getAttribute("data-status"),
		"stale",
	)
	assert.equal(await sheet.getByRole("meter", { name: "GPU2 load", exact: true }).count(), 1)
	failMetrics = true
	await refresh()
	await sheet.getByText("Live readings unavailable.", { exact: false }).waitFor()
	assert.ok((await summary.innerText()).includes("~"))
	assert.equal(await sheet.getByRole("button", { name: "GPU Turbo", exact: true }).isDisabled(), true)
	failMetrics = false
	metrics.gpus = [gpu("gpu-a"), gpu("gpu-b"), gpu("gpu-i", true)]
	metrics.ramTemperatureCelsius = 40
	await refresh()
	await sheet
		.getByRole("meter", { name: "GPU1 temperature", exact: true })
		.getByText("52°C", { exact: true })
		.waitFor()
	holdMetrics = true
	await refresh()
	while (!releaseMetrics) await page.waitForTimeout(10)
	await sheet.getByRole("button", { name: "GPU Turbo", exact: true }).click()
	await sheet
		.getByRole("button", { name: "GPU Turbo", exact: true })
		.getByText("Turn Turbo off", { exact: true })
		.waitFor()
	releaseMetrics()
	await page.waitForTimeout(100)
	assert.equal(
		await sheet.getByRole("button", { name: "GPU Turbo", exact: true }).getAttribute("aria-pressed"),
		"true",
	)
	failPower = true
	await sheet.getByRole("button", { name: "GPU Turbo", exact: true }).click()
	await sheet.getByText("Power change interrupted", { exact: true }).waitFor()
	assert.equal(
		await sheet.getByRole("button", { name: "GPU Turbo", exact: true }).getAttribute("aria-pressed"),
		"true",
	)
	failPower = false
	await sheet.getByRole("button", { name: "GPU Turbo", exact: true }).click()
	await sheet
		.getByRole("button", { name: "GPU Turbo", exact: true })
		.getByText("Turn Turbo on", { exact: true })
		.waitFor()
	await page.setViewportSize({ width: 390, height: 844 })
	await page.screenshot({ path: "/tmp/clara-system-details-mobile.png" })
	await sheet.getByRole("button", { name: "Inspect subconscious", exact: true }).click()
	const inspector = page.getByRole("dialog", { name: "Subconscious inspector", exact: true })
	await inspector.getByText("Private thinking sentinel", { exact: true }).waitFor()
	assert.equal(await sheet.isVisible(), false)
	assert.ok((await inspector.innerText()).includes("Returned contribution sentinel"))
	assert.equal(
		await inspector.getByRole("link", { name: "Open source: Source chat", exact: true }).getAttribute("href"),
		"/chat?session=source-fixture",
	)
	failList = true
	await inspector.getByRole("button", { name: "Refresh sessions", exact: true }).click()
	await inspector.getByText("Session list interrupted", { exact: true }).waitFor()
	assert.ok((await inspector.innerText()).includes("Private thinking sentinel"))
	assert.equal(await inspector.locator(".private-session").count(), 2)
	failList = false
	failDetail = true
	await inspector.getByRole("button", { name: "Refresh sessions", exact: true }).click()
	await inspector.getByText("Detail interrupted", { exact: true }).waitFor()
	assert.ok((await inspector.innerText()).includes("Private thinking sentinel"))
	failDetail = false
	await inspector.getByRole("button", { name: "Retry private session", exact: true }).click()
	await inspector.getByText("Detail interrupted", { exact: true }).waitFor({ state: "hidden" })
	await inspector.getByRole("button", { name: "Execution", exact: true }).click()
	await inspector.getByText("Saved arguments and result", { exact: true }).click()
	await inspector.getByText("Saved job arguments sentinel", { exact: false }).waitFor()
	await inspector.getByRole("button", { name: "Saved request", exact: true }).click()
	await inspector.getByText("Private saved request sentinel", { exact: true }).waitFor()
	const [download] = await Promise.all([
		page.waitForEvent("download"),
		inspector.getByRole("button", { name: "Download JSON", exact: true }).click(),
	])
	assert.deepEqual(JSON.parse(await readFile(await download.path(), "utf8")), contextSnapshot.request)
	await inspector.getByRole("combobox", { name: "Session filter", exact: true }).selectOption("worker")
	await inspector.getByRole("heading", { name: "Delegated fixture", exact: true }).waitFor()
	await inspector.getByRole("combobox", { name: "Session filter", exact: true }).selectOption("all")
	await inspector.getByRole("heading", { name: "Private fixture 19", exact: true }).waitFor()
	failControl = true
	await inspector.getByRole("button", { name: "Disable subconscious & autonomy", exact: true }).click()
	await inspector.getByText("Control write interrupted", { exact: true }).waitFor()
	assert.equal(enabled, true)
	failControl = false
	await inspector.getByRole("button", { name: "Disable subconscious & autonomy", exact: true }).click()
	await inspector.getByRole("button", { name: "Enable subconscious & autonomy", exact: true }).waitFor()
	assert.equal(enabled, false)
	await inspector.getByRole("button", { name: "Enable subconscious & autonomy", exact: true }).click()
	await inspector.getByRole("button", { name: "Disable subconscious & autonomy", exact: true }).waitFor()
	assert.equal(enabled, true)
	await inspector.getByRole("button", { name: "Execution", exact: true }).click()
	holdResult = true
	await inspector.getByText("Result result-19", { exact: true }).click()
	while (!releaseResult) await page.waitForTimeout(10)
	await inspector.getByRole("button", { name: "Close subconscious inspector", exact: true }).click()
	releaseResult()
	await page.waitForTimeout(50)
	assert.equal(await page.getByText("Private thinking sentinel", { exact: true }).count(), 0)
	assert.equal(await page.getByText("Private extra result sentinel", { exact: true }).count(), 0)
	await summary.click()
	await sheet.getByRole("button", { name: "Inspect subconscious", exact: true }).click()
	await inspector.getByText("Private thinking sentinel", { exact: true }).waitFor()
	denyDetail = true
	await inspector.getByRole("button", { name: "Refresh sessions", exact: true }).click()
	await inspector.waitFor({ state: "hidden" })
	assert.equal(await page.getByText("Private thinking sentinel", { exact: true }).count(), 0)
	denyDetail = false
	canInspect = false
	await page.evaluate(() => window.dispatchEvent(new Event("clara-authenticated")))
	await summary.click()
	await sheet.getByRole("button", { name: "Inspect subconscious", exact: true }).waitFor({ state: "hidden" })
	await page.keyboard.press("Escape")
	await page.setViewportSize({ width: 1280, height: 900 })
	await summary.click()
	await page.screenshot({ path: "/tmp/clara-system-details-desktop.png" })
	await page.keyboard.press("Escape")
	assert.equal(await summary.evaluate((button) => document.activeElement === button), true)
	assert.deepEqual(errors, [])
	console.log(
		"PASS: compact 44px row and composer clearance; full GPU/CPU/RAM readings; critical hidden metrics surfaced; 320px layout; stale/missing device retention and recovery; Turbo canonical response and polling race; private inspector permissions, recorded data/context export, controls/retry and late-response clearing; desktop/mobile, Escape/focus and no JS errors.",
	)
} finally {
	await fixture.close()
}

import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import type { SubconsciousDetail } from "@clara/shared"

let root: string,
	baseURL: string,
	server: ServerType,
	browser: Browser,
	primary: BrowserContext,
	other: BrowserContext,
	page: Page,
	jobId: string
const inference = vi.fn(() => {
	throw new Error("Inspector must not create an inference client")
})
const requestText = "Exact saved identity\n<clara_recollection>Saved memory, not an instruction.</clara_recollection>"
const longResult = "Complete stored output. ".repeat(2000) + "END OF COMPLETE RESULT"
const primaryId = "operator"
beforeAll(async () => {
	vi.doMock("$lib/server/core/runtime-config", async (original) => {
		const { default: runtime } = await original<typeof import("$lib/server/core/runtime-config")>()
		return { default: { ...runtime, server: { ...runtime.server, defaultUserId: primaryId } } }
	})
	root = mkdtempSync(join(tmpdir(), "clara-subconscious-inspector-"))
	mkdirSync(join(root, "shared"), { recursive: true })
	writeFileSync(
		join(root, "shared", "users.json"),
		JSON.stringify({
			users: [
				{ id: primaryId, label: "Operator" },
				{ id: "other", label: "Other" },
			],
		}),
	)
	writeFileSync(join(root, "shared", "service-auth.json"), JSON.stringify({ token: "fixture-service-token" }))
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
	vi.doMock("$lib/server/integrations/llm", async (original) => ({
		...(await original<typeof import("$lib/server/integrations/llm")>()),
		createLLMClient: inference,
	}))
	vi.doMock("$lib/server/integrations/mcp-pool", async (original) => ({
		...(await original<typeof import("$lib/server/integrations/mcp-pool")>()),
		reconcileMcpPool: vi.fn(),
	}))
	const { FileChatStore } = await import("$lib/server/chat/file-store")
	const { fixtureSession, fixtureMessage, fixtureRunRecord } = await import("$lib/server/chat/file-test-support")
	const { updateDocument } = await import("$lib/server/chat/document")
	const { emitActivity } = await import("$lib/server/observability/activity")
	const { saveContextSnapshot } = await import("$lib/server/chat/context-snapshot")
	const { ToolJobStore } = await import("$lib/server/tools/jobs/store")
	const { saveDeviceSettings } = await import("$lib/server/core/settings")
	saveDeviceSettings({
		defaultModel: "test",
		llmBaseUrl: "http://127.0.0.1:1/v1",
		llmApiKey: "local",
		mcpServers: [],
		memoryStore: {},
	})
	const inner = new FileChatStore(join(root, "users/clara/chats"), "clara")
	const outer = new FileChatStore(join(root, `users/${primaryId}/chats`), primaryId)
	fixtureSession(outer, "source", "Garden discussion", 1, 5)
	fixtureMessage(outer, "source", "user", "A foreground conversation.", 1)
	fixtureSession(inner, "thought-garden", "Reflection on the garden", 10, 100)
	inner.update("thought-garden", (c) => {
		c.metadata.meta = {
			system: { kind: "inner_thought", ownerUserId: "clara" },
			innerThought: {
				status: "paused",
				pauseReason: "Repeated identical generations",
				source: { userId: primaryId, sessionId: "source", messageId: 1, callId: "call", promptHash: "fixture" },
			},
		}
	})
	fixtureMessage(inner, "thought-garden", "user", "A thought sent from the foreground.", 11)
	fixtureMessage(
		inner,
		"thought-garden",
		"assistant",
		{
			version: 2,
			parts: [
				{
					type: "text",
					text: "<think>I assumed the old plan was right. Looking again, I changed my mind.</think>\nA different approach makes more sense.",
				},
				{
					type: "tool_call",
					id: "call",
					name: "presence_write",
					args: { content: "Exact private presence" },
					shortcode: {
						name: "presence",
						revision: "r1",
						raw: "<presence>Exact private presence</presence>",
						notes: [],
					},
				},
				{
					type: "tool_result",
					id: "call",
					name: "presence_write",
					result: "<presence> failed: fixture error",
					isError: true,
				},
			],
		},
		12,
	)
	outer.update("source", (c) => {
		c.metadata.meta.innerContributions = [
			{ id: "thought-garden", text: "The contribution returned to the garden discussion.", createdAt: 50 },
		]
	})
	fixtureRunRecord(inner, "run-earlier", "Earlier generation", "thought-garden", "error", 12, 20)
	fixtureRunRecord(inner, "run-latest", "Latest generation", "thought-garden", "done", 30, 40)
	emitActivity({
		type: "error",
		userId: "clara",
		sessionId: "thought-garden",
		runId: "run-earlier",
		error: "Recorded provider failure",
	})
	saveContextSnapshot(inner.directory, "thought-garden", {
		source: "sent",
		capturedAt: 35,
		runId: "run-latest",
		requestIndex: 2,
		request: {
			model: "fixture-subconscious",
			temperature: 0.85,
			max_tokens: 2048,
			messages: [
				{ role: "system", content: requestText },
				{ role: "system", name: "clara_runtime", content: "Runtime continuation observation" },
				{ role: "assistant", reasoning: "Native saved reasoning", content: "Previous reflection" },
			],
			tools: [{ type: "function", function: { name: "memory_query", parameters: { type: "object" } } }],
		},
	})
	fixtureSession(inner, "own-time", "My own time", 2, 3)
	inner.update("own-time", (c) => {
		c.metadata.meta = { system: { kind: "autonomy", autonomyKind: "generic", ownerUserId: "clara" } }
	})
	fixtureSession(inner, "old-time", "Earlier self-directed reflection", 1, 2)
	inner.update("old-time", (c) => {
		c.metadata.archived_at = 50
		c.metadata.meta = { system: { kind: "autonomy", autonomyKind: "generic", ownerUserId: "clara" } }
	})
	fixtureSession(inner, "unrelated", "Do not expose this")
	fixtureSession(inner, "worker", "Private research worker", 13, 25)
	inner.update("worker", (c) => {
		c.metadata.meta = {
			system: {
				kind: "worker",
				ownerUserId: "clara",
				jobId: "job",
				parentSessionId: "thought-garden",
				profile: "inner_thought",
			},
		}
	})
	fixtureMessage(inner, "worker", "assistant", "Delegated research evidence.", 14)
	const store = new ToolJobStore(join(root, "users/clara/actions"))
	const job = store.create({
		name: "memory_query",
		args: { query: "garden associations" },
		callId: "query",
		owner: { userId: "clara", sessionId: "thought-garden", runId: "run-latest", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	jobId = job.id
	store.claim(job.id)
	store.finish(job.id, "succeeded", { ok: true, text: longResult })
	updateDocument(inner.directory, "thought-garden", (chat) => {
		;((chat.state ??= {}).results ??= {}).full = {
			id: "full",
			sessionId: "thought-garden",
			content: "A separately saved tool result.",
			sizeBytes: 32,
			expiresAt: Date.now() + 100000,
		}
	})
	updateDocument(inner.directory, "own-time", (chat) => {
		;((chat.state ??= {}).results ??= {}).alien = {
			id: "alien",
			sessionId: "own-time",
			content: "Not this session's result.",
		}
	})
	const { createApp } = await import("./app"),
		{ serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: createApp().fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
	browser = await chromium.launch({ headless: true })
	primary = await browser.newContext({ baseURL, viewport: { width: 1440, height: 1000 } })
	other = await browser.newContext({ baseURL })
	for (const [context, userId] of [
		[primary, primaryId],
		[other, "other"],
	] as const)
		expect((await context.request.post("/api/auth/login", { data: { userId, pin: "0000" } })).ok()).toBe(true)
	page = await primary.newPage()
	await page.route("**/api/system/metrics", (route) =>
		route.fulfill({
			json: {
				sampledAt: Date.now(),
				subconsciousActive: false,
				cpuLoadPercent: 15,
				cpuTemperatureCelsius: 50,
				ramTemperatureCelsius: null,
				ram: { usedBytes: 100, totalBytes: 1000, loadPercent: 10 },
				gpus: [],
			},
		}),
	)
	await page.route("**/api/health", (route) => route.fulfill({ json: { llm: { ok: false, models: [] } } }))
})
afterAll(async () => {
	await primary?.close()
	await other?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	await (await import("$lib/server/integrations/mcp-pool")).__resetPoolForTests()
	;(await import("$lib/server/tools/jobs/files")).closeJobFiles()
	if (root) rmSync(root, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/runtime-config")
	for (const name of ["$lib/server/core/paths", "$lib/server/integrations/llm", "$lib/server/integrations/mcp-pool"])
		vi.doUnmock(name)
})
function fingerprint(path: string): Record<string, string> {
	const rows: Record<string, string> = {}
	for (const f of readdirSync(path, { withFileTypes: true })) {
		const file = join(path, f.name)
		if (f.isDirectory()) Object.assign(rows, fingerprint(file))
		else rows[file] = createHash("sha256").update(readFileSync(file)).digest("hex")
	}
	return rows
}
it("enforces real primary-account authorization on every read, including service and profile spoofing", async () => {
	const anonymous = await browser.newContext({ baseURL })
	const paths = [
		"/api/subconscious/sessions",
		"/api/subconscious/sessions/thought-garden",
		"/api/subconscious/sessions/thought-garden/context",
		`/api/subconscious/sessions/thought-garden/jobs/${jobId}`,
		"/api/subconscious/sessions/thought-garden/results/full",
	]
	for (const path of paths) {
		expect((await anonymous.request.get(path)).status()).toBe(401)
		expect(
			(
				await anonymous.request.get(path, {
					headers: { "x-clara-service-token": "fixture-service-token", "x-clara-service-user": primaryId },
				})
			).status(),
		).toBe(401)
		expect(
			(
				await other.request.get(path, {
					headers: { "x-clara-service-user": primaryId, "x-clara-user": primaryId },
				})
			).status(),
		).toBe(403)
		const response = await primary.request.get(path)
		expect(response.status()).toBe(200)
		expect(response.headers()["cache-control"]).toBe("no-store")
		for (const method of ["POST", "PUT", "DELETE"])
			expect([404, 405]).toContain((await primary.request.fetch(path, { method, data: {} })).status())
	}
	expect((await primary.request.get("/api/subconscious/sessions/unrelated")).status()).toBe(404)
	expect((await primary.request.get("/api/subconscious/sessions/own-time/jobs/" + jobId)).status()).toBe(404)
	expect((await primary.request.get("/api/subconscious/sessions/thought-garden/results/alien")).status()).toBe(404)
	expect(
		(await primary.request.get("/api/subconscious/sessions/thought-garden/context?source=preview")).status(),
	).toBe(400)
	await anonymous.close()
})
it("inspects thinking, execution, results, archives and exact context in a keyboard-accessible read-only interface", async () => {
	const before = fingerprint(join(root, "users/clara"))
	const writes: string[] = []
	page.on("request", (r) => {
		if (r.url().includes("/api/subconscious/") && r.method() !== "GET") writes.push(r.method() + " " + r.url())
	})
	await page.goto("/app/overview", { waitUntil: "domcontentloaded" })
	const button = page.getByRole("button", { name: "Inspect subconscious", exact: true })
	await button.focus()
	await page.keyboard.press("Enter")
	const inspector = page.getByRole("dialog", { name: "Subconscious inspector", exact: true })
	await inspector.waitFor()
	await inspector.getByRole("button", { name: /Reflection on the garden/ }).click()
	await inspector.locator(".markdown-content").filter({ hasText: "A different approach makes more sense." }).waitFor()
	await inspector.getByText("Thinking", { exact: true }).last().click()
	await inspector
		.getByText("I assumed the old plan was right. Looking again, I changed my mind.", { exact: true })
		.waitFor()
	expect(await inspector.getByText("Inline element: <presence>", { exact: true }).count()).toBe(1)
	expect(await inspector.getByText("Returned to source conversation", { exact: true }).count()).toBe(1)
	expect(
		await inspector
			.getByRole("button", { name: /Edit|Regenerate|Retry generation|Delete|Continue|Resend/ })
			.count(),
	).toBe(0)
	await inspector.getByRole("tab", { name: "Execution", exact: true }).click()
	await inspector.getByText("Run run-earlier", { exact: true }).waitFor()
	await inspector.getByText("Run run-latest", { exact: true }).waitFor()
	await inspector.getByText("Saved arguments and result", { exact: true }).click()
	await inspector.getByText(/END OF COMPLETE RESULT/).waitFor()
	await inspector.getByText("Result full", { exact: true }).click()
	await inspector.getByText("A separately saved tool result.", { exact: true }).waitFor()
	await inspector.getByRole("tab", { name: "Saved request", exact: true }).click()
	await inspector.getByText("Runtime continuation observation", { exact: true }).waitFor()
	expect(await inspector.locator(".context-inspector-text").first().textContent()).toBe(requestText)
	expect(await inspector.textContent()).toContain("Run run-latest")
	expect(await inspector.textContent()).toContain("request 2")
	expect(await inspector.textContent()).toContain("Earlier requests are unavailable")
	expect(await inspector.locator("clara_recollection").count()).toBe(0)
	await page.screenshot({ path: "/tmp/clara-subconscious-inspector-desktop.png", fullPage: true })
	await page.setViewportSize({ width: 390, height: 844 })
	await page.screenshot({ path: "/tmp/clara-subconscious-inspector-mobile.png", fullPage: true })
	expect(await inspector.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBe(true)
	await inspector.getByText("Archived", { exact: true }).click()
	await inspector.getByRole("button", { name: /Earlier self-directed reflection/ }).click()
	await inspector.getByRole("tab", { name: "Saved request", exact: true }).click()
	await inspector
		.getByText("No saved request is available for this session. Inspection does not create one.", { exact: true })
		.waitFor()
	await inspector.getByText("All", { exact: true }).click()
	await inspector.getByRole("button", { name: /Reflection on the garden/ }).click()
	await inspector.getByRole("tab", { name: "Execution", exact: true }).click()
	await inspector.getByRole("button", { name: /Private research worker/ }).click()
	await inspector.getByText("Delegated research evidence.", { exact: true }).waitFor()
	await inspector.getByRole("button", { name: "Close subconscious inspector", exact: true }).click()
	expect(fingerprint(join(root, "users/clara"))).toEqual(before)
	expect(writes).toEqual([])
	expect(inference).not.toHaveBeenCalled()
})
it("keeps private sessions absent from ordinary listings, search, sync, context and message APIs", async () => {
	for (const path of [
		"/api/sessions",
		"/api/sessions?archived=1",
		"/api/sessions/thought-garden",
		"/api/sessions/thought-garden/messages",
		"/api/sessions/thought-garden/context",
	]) {
		const response = await primary.request.get(path)
		if (path.includes("thought-garden")) expect(response.status()).toBe(404)
		else expect(await response.text()).not.toContain("Reflection on the garden")
	}
	const { searchPreviousChats } = await import("$lib/server/chat/search")
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { loadSettings } = await import("$lib/server/core/settings")
	const matches = await runWithUserContext(primaryId, async () =>
		searchPreviousChats(await loadSettings(), "different approach"),
	)
	expect(matches.some((m) => m.sessionId === "thought-garden")).toBe(false)

	const child = await primary.request.get("/api/subconscious/sessions/worker")
	expect(((await child.json()) as SubconsciousDetail).session.kind).toBe("worker")
	const otherPage = await other.newPage()
	await otherPage.goto("/app/overview")
	expect(await otherPage.getByRole("button", { name: "Inspect subconscious", exact: true }).count()).toBe(0)
	await otherPage.close()
})

it("shows empty and failed inspection states without inference and preserves navigation back to the source", async () => {
	await page.setViewportSize({ width: 1200, height: 900 })
	await page.goto("/app/overview")
	await page.getByRole("button", { name: "Inspect subconscious", exact: true }).click()
	let inspector = page.getByRole("dialog", { name: "Subconscious inspector", exact: true })
	await inspector.getByRole("button", { name: /Reflection on the garden/ }).click()
	await inspector.getByRole("button", { name: "Open source: Garden discussion", exact: true }).click()
	await page.getByText("A foreground conversation.", { exact: true }).waitFor()
	let fail = false
	await page.route("**/api/subconscious/sessions", (r) =>
		r.fulfill(
			fail
				? { status: 503, json: { message: "Fixture inspector unavailable" } }
				: { json: { sessions: [], warnings: [] } },
		),
	)
	await page.getByRole("button", { name: "Inspect subconscious", exact: true }).click()
	inspector = page.getByRole("dialog", { name: "Subconscious inspector", exact: true })
	await inspector.getByText("No private sessions match this view.", { exact: true }).waitFor()
	fail = true
	await inspector.getByRole("button", { name: "Refresh sessions", exact: true }).click()
	await inspector.getByText("Fixture inspector unavailable", { exact: true }).waitFor()
	await inspector.getByRole("button", { name: "Close subconscious inspector", exact: true }).click()
	await page.unroute("**/api/subconscious/sessions")
	expect(inference).not.toHaveBeenCalled()
})

it("lets only the primary browser account control new runs and persists the toggle without editing private history", async () => {
	const anonymous = await browser.newContext({ baseURL })
	for (const context of [anonymous, other]) {
		const expected = context === other ? 403 : 401
		expect((await context.request.get("/api/subconscious/control")).status()).toBe(expected)
		expect(
			(
				await context.request.post("/api/subconscious/control", {
					data: { enabled: false },
					headers: {
						Origin: baseURL,
						"x-clara-service-token": "fixture-service-token",
						"x-clara-service-user": primaryId,
					},
				})
			).status(),
		).toBe(expected)
	}
	await anonymous.close()
	const before = fingerprint(join(root, "users/clara"))
	const settingsPath = join(root, "shared/settings.json")
	const readSettings = () => JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>
	const settings = { ...readSettings(), futureSetting: { keep: "unchanged" } }
	writeFileSync(settingsPath, JSON.stringify(settings))
	await page.goto("/app/overview")
	await page.getByRole("button", { name: "Inspect subconscious", exact: true }).click()
	let inspector = page.getByRole("dialog", { name: "Subconscious inspector", exact: true })
	await page.route("**/api/subconscious/control", (route) =>
		route.request().method() === "POST"
			? route.fulfill({ status: 503, json: { message: "Fixture save unavailable" } })
			: route.continue(),
	)
	await inspector.getByRole("button", { name: "Disable subconscious & autonomy", exact: true }).click()
	await inspector.getByText("Fixture save unavailable", { exact: true }).waitFor()
	expect(readSettings().subconsciousEnabled ?? true).toBe(true)
	await page.unroute("**/api/subconscious/control")
	await inspector.getByRole("button", { name: "Disable subconscious & autonomy", exact: true }).click()
	await inspector.getByRole("button", { name: "Enable subconscious & autonomy", exact: true }).waitFor()
	expect(readSettings().subconsciousEnabled).toBe(false)
	expect(await (await primary.request.get("/api/subconscious/control")).json()).toEqual({ enabled: false })
	await page.reload()
	await page.getByRole("button", { name: "Inspect subconscious", exact: true }).click()
	inspector = page.getByRole("dialog", { name: "Subconscious inspector", exact: true })
	await inspector.getByRole("button", { name: "Enable subconscious & autonomy", exact: true }).click()
	await inspector.getByRole("button", { name: "Disable subconscious & autonomy", exact: true }).waitFor()
	const after = readSettings()
	expect(after).toEqual({ ...settings, subconsciousEnabled: true })
	expect(fingerprint(join(root, "users/clara"))).toEqual(before)
	expect(inference).not.toHaveBeenCalled()
	await inspector.getByRole("button", { name: "Close subconscious inspector", exact: true }).click()
})

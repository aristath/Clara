import { modelTestClient } from "$lib/server/llm/http-test-support"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Response } from "playwright-core"
import type OpenAI from "openai"
import { startTestGoHost } from "./test-go-host"

let directory: string, front: Awaited<ReturnType<typeof startTestGoHost>>
let browser: Browser, context: BrowserContext
const requests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []

beforeAll(async () => {
	directory = join(mkdtempSync(join(tmpdir(), "clara-go-browser-")), ".clara")
	mkdirSync(join(directory, "shared"), { recursive: true })
	writeFileSync(join(directory, "shared/service-auth.json"), JSON.stringify({ token: "frontdoor-fixture" }))
	writeFileSync(join(directory, "note.txt"), "Go front-door fixture note")
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: directory,
		SHARED_DIR: join(directory, "shared"),
		USERS_DIR: join(directory, "users"),
		PLAYBOOKS_DIR: join(directory, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	const nativeFixture = await modelTestClient(
		(request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
			requests.push(request)
			const afterReconnect = request.messages.some((message) =>
				JSON.stringify(message.content).includes("After reconnect"),
			)
			return Promise.resolve({
				*[Symbol.asyncIterator]() {
					if (afterReconnect) yield { choices: [{ delta: { content: "Reply after reconnect" } }] }
					else if (
						request.messages.some((message) =>
							JSON.stringify(message.content).includes("Go front-door fixture note"),
						)
					)
						yield { choices: [{ delta: { content: "Read successfully: Go front-door fixture note" } }] }
					else
						yield {
							choices: [
								{
									delta: {
										tool_calls: [
											{
												index: 0,
												id: "fixture-read",
												type: "function",
												function: {
													name: "read_file",
													arguments: JSON.stringify({ path: join(directory, "note.txt") }),
												},
											},
										],
									},
									finish_reason: "tool_calls",
								},
							],
						}
				},
			})
		},
		"file",
		[{ id: "e2e-model", context: 262144 }],
	)
	front = await startTestGoHost(directory)
	const { saveDeviceSettings, loadDeviceSettings, saveUserPreferences, loadUserPreferences } =
		await import("$lib/server/core/settings-test-support")
	await saveDeviceSettings({
		...loadDeviceSettings(),
		llmBaseUrl: nativeFixture.baseURL,
		llmApiKey: "fixture",
		defaultModel: "e2e-model",
		contextSize: 262144,
		memoryContext: { enabled: false },
		mcpServers: [],
	})
	await saveUserPreferences({ ...(await loadUserPreferences()), workspace: directory })
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL: front.url, viewport: { width: 390, height: 844 } })
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
}, 30000)

afterAll(async () => {
	await context?.close()
	await browser?.close()
	await (await import("$lib/server/chat/message-queue")).stopChatMessageQueue()
	await (await import("$lib/server/integrations/mcp-pool")).shutdownPool()
	await front?.close()
	vi.doUnmock("$lib/server/core/paths")
	if (directory) rmSync(join(directory, ".."), { recursive: true, force: true })
})

it("serves the shipped browser, completes a real chat/tool loop, and reconnects without repeating it", async () => {
	const saved = await context.request.post("/api/sessions", { data: { name: "Go host conversation" } })
	expect(saved.status()).toBe(201)
	const session = (await saved.json()) as { id: string }
	const page = await context.newPage()
	let sockets = 0
	page.on("websocket", (socket) => {
		if (socket.url().includes("/api/live/ws")) sockets++
	})
	await page.goto(`/app/chat?session=${session.id}`)
	const composer = page.getByLabel("Message", { exact: true })
	await composer.fill("Read the fixture note", { timeout: 10000 })
	await page.getByRole("button", { name: "Send", exact: true }).click()
	await expect
		.poll(() => page.locator("body").innerText(), { timeout: 15000 })
		.toContain("Read successfully: Go front-door fixture note")
	expect(requests).toHaveLength(2)
	expect(JSON.stringify(requests[1].messages)).toContain("Go front-door fixture note")
	const before = sockets
	await front.restart()
	await expect.poll(() => sockets, { timeout: 10000 }).toBeGreaterThan(before)
	expect(requests).toHaveLength(2)
	await composer.fill("After reconnect")
	await page.getByRole("button", { name: "Send", exact: true }).click()
	await expect.poll(() => page.locator("body").innerText(), { timeout: 15000 }).toContain("Reply after reconnect")
	expect(requests).toHaveLength(3)
	await page.close()
}, 40000)

it("preserves multipart workspace upload bytes through the public listener", async () => {
	const response = await context.request.post("/api/files/upload", {
		multipart: {
			path: "",
			files: { name: "go-upload.txt", mimeType: "text/plain", buffer: Buffer.from("exact uploaded bytes") },
		},
	})
	expect(response.status()).toBe(201)
	const read = await context.request.get("/api/files/content?path=go-upload.txt")
	expect(read.status()).toBe(200)
	expect(JSON.stringify(await read.json())).toContain("exact uploaded bytes")
})

it("recovers a public combined identity save after killing Go before publication", async () => {
	const initial = (await (await context.request.get("/api/identity")).json()) as {
		soul: string
		user: string
		versions: { soul: number; user: number }
	}
	const native = await import("./native-observation-test-support")
	const { domainObservations } = await import("$lib/server/core/domain-client")
	const original = native.nativeObservation
	let restarting: Promise<void> | undefined
	const checkpoint = vi.spyOn(native, "nativeObservation").mockImplementation(async (args) => {
		const state = await original(args)
		const pending = (args as { pending?: { domain?: string } } | undefined)?.pending
		if (pending?.domain === "identity" && !restarting) restarting = front.restart("SIGKILL")
		return state
	})
	try {
		const save = context.request
			.put("/api/identity", {
				data: {
					soul: initial.soul + "\nRecovered editor SOUL.",
					user: "Recovered editor USER.",
					expectedVersions: initial.versions,
				},
			})
			.catch(() => null)
		await vi.waitFor(() => expect(restarting).toBeDefined())
		await restarting
		await save
		await expect
			.poll(async () => {
				const response = await context.request.get("/api/identity")
				return (await response.json()) as unknown
			})
			.toMatchObject({
				soul: initial.soul + "\nRecovered editor SOUL.",
				user: "Recovered editor USER.",
				versions: { soul: initial.versions.soul + 1, user: initial.versions.user + 1 },
			})
		await vi.waitFor(() => {
			const active = domainObservations().active
			const supervisors = active.filter((call) => call.domain === "playbook-queue")
			expect(supervisors).toHaveLength(1)
			expect(supervisors[0]).toMatchObject({ phase: "claim", user: "user-1" })
			expect(supervisors[0]).not.toHaveProperty("record")
			expect(supervisors[0]).not.toHaveProperty("item")
			expect(
				active.filter(
					(call) =>
						call !== supervisors[0] && (call.domain !== "execution-host" || call.command !== "supervise"),
				),
			).toEqual([])
		})
	} finally {
		checkpoint.mockRestore()
	}
})

it("connects every native destination and settings section to the real Go APIs through one tab socket", async () => {
	const page = await context.newPage(),
		errors: string[] = [],
		reads = new Map<string, Response>()
	let sockets = 0
	page.on("pageerror", (error) => errors.push(error.message))
	page.on("response", (reply) => {
		if (reply.request().method() === "GET") reads.set(new URL(reply.url()).pathname, reply)
	})
	page.on("websocket", (socket) => {
		if (socket.url().includes("/api/live/ws")) sockets++
	})
	await page.addInitScript(() => {
		Object.assign(window, { nativeDocument: crypto.randomUUID() })
	})
	try {
		await page.goto("/overview")
		await page.locator(".overview-page .metric-value").filter({ hasText: "user-1" }).waitFor()
		const documentId = await page.evaluate(() => Reflect.get(window, "nativeDocument") as string)
		const destinations = [
			["/profile", "/api/auth/status"],
			["/calendar", "/api/calendar"],
			["/todos", "/api/todos"],
			["/playbooks", "/api/playbooks"],
			["/runs", "/api/runs"],
			["/files", "/api/files"],
			["/media", "/api/media"],
			["/skills", "/api/skills"],
			["/settings/runtime", "/api/settings"],
			["/settings/sound-library", "/api/audio/sounds"],
			["/settings/model-templates", "/api/settings/model-templates"],
			["/settings/identity", "/api/identity"],
			["/settings/automation", "/api/automations"],
			["/settings/memory", null],
			["/settings/compaction", "/api/settings/compaction/models"],
			["/settings/tools", "/api/tools"],
			["/settings/raw", null],
			["/connect", "/api/mobile/status"],
			["/diagnostics", "/api/diagnostics"],
			["/desktop", null],
			["/memory", null],
			["/more", null],
			["/chat", "/api/sessions"],
		] as const
		for (const [path, api] of destinations) {
			const response = api
				? reads.has(api)
					? Promise.resolve(reads.get(api)!)
					: page.waitForResponse((reply) => new URL(reply.url()).pathname === api)
				: null
			await page.evaluate(
				(url) => window.dispatchEvent(new CustomEvent("clara-navigate", { detail: { url } })),
				path,
			)
			await page.waitForURL((url) => url.pathname === path)
			if (path === "/chat") await page.getByLabel("Message", { exact: true }).waitFor()
			else await page.locator("#clara-page main").first().waitFor()
			if (response) {
				const reply = await response
				expect(reply.ok(), path + " → " + api + ": " + (await reply.text())).toBe(true)
			}
			expect(await page.evaluate(() => Reflect.get(window, "nativeDocument") as string)).toBe(documentId)
		}
		expect(sockets).toBe(1)
		expect(errors).toEqual([])
	} finally {
		await page.close()
	}
}, 60000)

it("saves native editor and Settings changes, reconciling an accepted file write after its reply is lost", async () => {
	const page = await context.newPage()
	let writes = 0
	await page.route("**/api/files/content*", async (route) => {
		if (route.request().method() !== "PUT") return route.continue()
		writes++
		const accepted = await route.fetch()
		expect(accepted.ok()).toBe(true)
		await route.abort("failed")
	})
	try {
		await page.goto("/files")
		await page
			.getByRole("table", { name: "Workspace files", exact: true })
			.getByRole("row")
			.filter({ hasText: "note.txt" })
			.click()
		const editor = page.getByRole("textbox", { name: "File content for note.txt", exact: true })
		await editor.fill("Saved through the native editor")
		const preview = page.getByRole("region", { name: "File preview", exact: true })
		await preview.getByRole("button", { name: "Save", exact: true }).click()
		await preview.getByRole("button", { name: "Saved", exact: true }).waitFor()
		expect(writes).toBe(1)
		const canonical = await context.request.get("/api/files/content?path=note.txt")
		expect(await canonical.json()).toMatchObject({ content: "Saved through the native editor" })
		await page.goto("/settings/runtime")
		await page.getByLabel("Trusted context limit override (tokens)", { exact: true }).fill("4096")
		await page.locator(".settings-actions").getByRole("button", { name: "Save", exact: true }).click()
		await expect
			.poll(async () => {
				const reply = await context.request.get("/api/settings")
				return ((await reply.json()) as { contextSize: number }).contextSize
			})
			.toBe(4096)
	} finally {
		await page.close()
	}
})

import { modelTestClient } from "$lib/server/llm/http-test-support"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext } from "playwright-core"
import type OpenAI from "openai"
import type { ClaraServerHandle } from "./runtime"
import { startTestGoHost } from "./test-go-host"
import { startTestModelServer } from "./test-model-server"

let directory: string, core: ClaraServerHandle, front: Awaited<ReturnType<typeof startTestGoHost>>
let browser: Browser, context: BrowserContext
let metadata: Awaited<ReturnType<typeof startTestModelServer>>
const requests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []

beforeAll(async () => {
	directory = mkdtempSync(join(tmpdir(), "clara-go-browser-"))
	mkdirSync(join(directory, "shared"))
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
	metadata = await startTestModelServer()
	const nativeFixture = await modelTestClient((request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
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
	}, "file")
	vi.doMock("$lib/server/integrations/llm", async () => ({
		...(await vi.importActual<typeof import("$lib/server/integrations/llm")>("$lib/server/integrations/llm")),
		createLLMClient: () => nativeFixture,
	}))
	const { saveDeviceSettings, loadDeviceSettings, saveUserPreferences, loadUserPreferences } =
		await import("$lib/server/core/settings")
	saveDeviceSettings({
		...loadDeviceSettings(),
		llmBaseUrl: metadata.baseUrl,
		llmApiKey: "fixture",
		defaultModel: "e2e-model",
		contextSize: 262144,
		memoryContext: { enabled: false },
		mcpServers: [],
	})
	await saveUserPreferences({ ...(await loadUserPreferences()), workspace: directory })
	const { startClaraServer } = await import("./runtime")
	core = startClaraServer({ legacyProxyMode: true, backgroundServices: false, port: 0, log: false })
	await new Promise<void>((resolve) => core.server.once("listening", resolve))
	front = await startTestGoHost((core.server.address() as { port: number }).port, directory)
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL: front.url, viewport: { width: 390, height: 844 } })
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
}, 30000)

afterAll(async () => {
	await context?.close()
	await browser?.close()
	await front?.close()
	await core?.close()
	;(await import("$lib/server/chat/message-queue")).stopChatMessageQueue()
	await (await import("$lib/server/integrations/mcp-pool")).shutdownPool()
	await metadata?.close()
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/integrations/llm")
	if (directory) rmSync(directory, { recursive: true, force: true })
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

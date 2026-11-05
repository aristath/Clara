import { startTestModelServer } from "./test-model-server"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import { parseChatStreamLine, type ImagePart, type MessageContent } from "@clara/shared"

// Real tools, asset storage, persistence, streaming, authenticated delivery and browser UI.
// Only image inference and the chat model are stubbed; the model never echoes an image URL.
const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
	"base64",
)
let modelServer: Awaited<ReturnType<typeof startTestModelServer>>
let claraDir: string
let server: ServerType
let browser: Browser
let context: BrowserContext
let baseURL: string
let cookie = ""
let turn = 0
let multiple = false
let holdGeneration = false
let releaseGeneration: (() => void) | undefined
let releaseFinal: (() => void) | undefined

function finishModelTurn() {
	releaseFinal?.()
}
function finishGeneration() {
	releaseGeneration?.()
}

async function api(path: string, init?: RequestInit) {
	return fetch(`${baseURL}${path}`, {
		...init,
		headers: { cookie, "content-type": "application/json", ...init?.headers },
	})
}
async function waitFor(predicate: () => boolean | Promise<boolean>) {
	const deadline = Date.now() + 15_000
	while (Date.now() < deadline) {
		if (await predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 20))
	}
	throw new Error("Timed out waiting for image attachment")
}
interface Row {
	id: number
	role: string
	content: MessageContent
}
async function rows(sessionId: string): Promise<Row[]> {
	return (await (await api(`/api/sessions/${sessionId}/messages`)).json()) as Row[]
}
function images(row: Row): ImagePart[] {
	return row.content.parts.filter((part): part is ImagePart => part.type === "image")
}
async function start() {
	turn = 0
	releaseFinal = undefined
	multiple = false
	const session = await api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "image-e2e" }) })
	const { id: sessionId } = (await session.json()) as { id: string }
	const response = await api("/api/chat", {
		method: "POST",
		body: JSON.stringify({
			sessionId,
			messages: [{ role: "user", content: { version: 1, parts: [{ type: "text", text: "Make an image." }] } }],
		}),
	})
	expect(response.ok).toBe(true)
	await waitFor(() => Boolean(releaseFinal))
	const assistantId = (await rows(sessionId)).find((row) => images(row).length > 0)!.id
	return { response, sessionId, assistantId }
}

beforeAll(async () => {
	modelServer = await startTestModelServer()
	claraDir = join(mkdtempSync(join(tmpdir(), "clara-image-e2e-")), ".clara")
	mkdirSync(claraDir, { recursive: true })
	mkdirSync(join(claraDir, "tasks"))
	writeFileSync(join(claraDir, "reference.png"), png)
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: claraDir,
		SHARED_DIR: join(claraDir, "shared"),
		USERS_DIR: join(claraDir, "users"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
		PLAYBOOKS_DIR: claraDir + "/playbooks",
	}))
	vi.doMock("$lib/server/integrations/imagegen", async (load) => {
		const original = await load<typeof import("$lib/server/integrations/imagegen")>()
		return {
			...original,
			generateImage: async (
				_input: Parameters<typeof original.generateImage>[0],
				options: Parameters<typeof original.generateImage>[1],
			) => {
				if (holdGeneration)
					await new Promise<void>((resolve) => {
						releaseGeneration = resolve
					})
				const path = join(options.directory, "fixture.png")
				writeFileSync(path, png)
				return { path, mimeType: "image/png", job_id: "image-job" }
			},
		}
	})
	vi.doMock("$lib/server/llm/loop-protected-chat", () => ({
		createLoopProtectedChatCompletion: () => ({}),
		streamLoopProtectedChatCompletion: (_client: unknown, _request: unknown, options: { signal: AbortSignal }) => {
			const current = ++turn
			const finalTurn = multiple ? 5 : 3
			return {
				async *[Symbol.asyncIterator]() {
					if (current < finalTurn) {
						const calls =
							current === 1
								? [{ name: "tools_list", args: { group: "images" } }]
								: [
										{
											name: "generate_image",
											args: {
												prompt: "a square",
												filename: "generated.png",
												alt: "Generated square",
											},
										},
										...(multiple
											? [
													{
														name: "edit_image",
														args: {
															input_path: join(claraDir, "reference.png"),
															instruction: "make it blue",
															filename: "edited.png",
															alt: "Edited square",
														},
													},
													{
														name: "attach_image",
														args: {
															path: join(claraDir, "reference.png"),
															filename: "existing.png",
															alt: "Existing square",
														},
													},
												]
											: []),
									].slice(current - 2, current - 1)
						if (holdGeneration && current === 2)
							yield { choices: [{ index: 0, delta: { content: "Generating the image." } }] }
						yield {
							choices: [
								{
									index: 0,
									delta: {
										tool_calls: calls.map((call, index) => ({
											index,
											id: `call-${current}-${index}`,
											type: "function",
											function: { name: call.name, arguments: JSON.stringify(call.args) },
										})),
									},
								},
							],
						}
					} else {
						if (current === finalTurn) {
							await new Promise<void>((resolve, reject) => {
								releaseFinal = resolve
								if (options.signal.aborted) reject(new DOMException("Cancelled", "AbortError"))
								else
									options.signal.addEventListener(
										"abort",
										() => reject(new DOMException("Cancelled", "AbortError")),
										{
											once: true,
										},
									)
							})
						}
						yield { choices: [{ index: 0, delta: { content: "Done." } }] }
					}
				},
			}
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
	const login = await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })
	expect(login.ok()).toBe(true)
	cookie = (await context.cookies()).map((item) => `${item.name}=${item.value}`).join("; ")
	expect(
		(
			await api("/api/settings/device", {
				method: "POST",
				body: JSON.stringify({
					contextSize: 262144,
					defaultModel: "e2e-model",
					llmBaseUrl: modelServer.baseUrl,
					memoryContext: { enabled: false },
					llmApiKey: "e2e-key",
					mcpServers: [],
				}),
			})
		).ok,
	).toBe(true)
	expect(
		(
			await api("/api/settings/user-preferences", {
				method: "POST",
				body: JSON.stringify({ workspace: claraDir }),
			})
		).ok,
	).toBe(true)
})

afterAll(async () => {
	const { stopChatMessageQueue } = await import("$lib/server/chat/message-queue")
	stopChatMessageQueue()
	finishModelTurn()
	finishGeneration()
	await (await import("$lib/server/tools/jobs/service")).stopToolJobs()
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	await modelServer?.close()
	if (claraDir) rmSync(join(claraDir, ".."), { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/integrations/imagegen")
	vi.doUnmock("$lib/server/llm/loop-protected-chat")
})

describe("automatic image attachments", () => {
	it("waits for image completion before the model continues and preserves the attachment after reload", async () => {
		turn = 0
		multiple = false
		holdGeneration = true
		releaseGeneration = undefined
		releaseFinal = undefined
		const page = await context.newPage()
		try {
			await page.goto("/app/chat")
			await page.getByRole("button", { name: "New chat", exact: true }).click()
			await page.getByLabel("Message").fill("Make an image.")
			const [response] = await Promise.all([
				page.waitForResponse(
					(response) => response.request().method() === "POST" && response.url().endsWith("/api/chat/queue"),
				),
				page.getByRole("button", { name: "Send", exact: true }).click(),
			])
			const {
				message: { sessionId },
			} = (await response.json()) as { message: { sessionId: string } }
			await waitFor(() => Boolean(releaseGeneration))
			expect(turn).toBe(2)
			expect(releaseFinal).toBeUndefined()
			expect(JSON.stringify(await rows(sessionId))).not.toContain("Tool job accepted.")
			expect((await rows(sessionId)).flatMap(images)).toHaveLength(0)
			finishGeneration()
			await waitFor(() => Boolean(releaseFinal))
			await page.getByAltText("Generated square", { exact: true }).waitFor({ state: "visible" })
			expect(turn).toBe(3)
			finishModelTurn()
			await waitFor(async () => JSON.stringify(await rows(sessionId)).includes("Done."))
			await page.reload()
			await page.getByAltText("Generated square", { exact: true }).waitFor({ state: "visible" })
		} finally {
			finishModelTurn()
			finishGeneration()
			holdGeneration = false
			await page.close()
		}
	})

	it("shows generated, edited and existing images before final prose and after reload", async () => {
		turn = 0
		multiple = true
		releaseFinal = undefined
		const page = await context.newPage()
		await page.goto("/app/chat")
		await page.getByRole("button", { name: "New chat", exact: true }).click()
		await page.getByLabel("Message").fill("Make images.")
		const [response] = await Promise.all([
			page.waitForResponse(
				(response) => response.request().method() === "POST" && response.url().endsWith("/api/chat/queue"),
			),
			page.getByRole("button", { name: "Send", exact: true }).click(),
		])
		expect(response.ok()).toBe(true)
		await waitFor(() => Boolean(releaseFinal))
		const {
			message: { sessionId },
		} = (await response.json()) as { message: { sessionId: string } }
		const storedImages = (await rows(sessionId)).flatMap(images)
		expect(storedImages).toHaveLength(3)
		await expect
			.poll(() =>
				page
					.locator(".message-images img")
					.evaluateAll((elements) => elements.map((element) => element.getAttribute("src")).sort()),
			)
			.toEqual(storedImages.map((image) => `/api/assets/${image.assetId}`).sort())
		await page.getByAltText("Generated square", { exact: true }).waitFor({ state: "visible" })
		await page.getByAltText("Edited square", { exact: true }).waitFor({ state: "visible" })
		await page.getByAltText("Existing square", { exact: true }).waitFor({ state: "visible" })
		expect(await page.locator(".message-images img").count()).toBe(3)
		for (const image of storedImages) {
			const asset = await api(`/api/assets/${image.assetId}`)
			expect(asset.headers.get("content-type")).toBe("image/png")
			expect(Buffer.from(await asset.arrayBuffer())).toEqual(png)
			expect((await fetch(`${baseURL}/api/assets/${image.assetId}`)).status).toBe(401)
		}
		const tabs = context.pages().length
		await page.getByRole("button", { name: "Preview generated.png", exact: true }).click()
		await page.getByRole("dialog").getByRole("img", { name: "generated.png", exact: true }).waitFor()
		expect(context.pages()).toHaveLength(tabs)
		expect(
			await page.getByRole("dialog").getByRole("link", { name: "Download", exact: true }).getAttribute("href"),
		).toContain("download=1")
		await page.getByRole("button", { name: "Close preview" }).click()
		finishModelTurn()
		await waitFor(async () => JSON.stringify(await rows(sessionId)).includes("Done."))
		await page.reload()
		await page.getByAltText("Generated square", { exact: true }).waitFor({ state: "visible" })
		expect(await page.locator(".message-images img").count()).toBe(3)
		expect(
			await page
				.locator(".message-images img")
				.evaluateAll((elements) => elements.every((element) => (element as HTMLImageElement).naturalWidth > 0)),
		).toBe(true)
		await page.close()
	})

	it("retains a completed image when the later model turn is cancelled and replayed", async () => {
		const { response, sessionId, assistantId } = await start()
		const before = (await rows(sessionId)).find((row) => row.id === assistantId)!
		expect(images(before)).toHaveLength(1)
		expect((await api(`/api/chat?sessionId=${sessionId}`, { method: "DELETE" })).status).toBe(204)
		const body = await response.text()
		const imageEvent = body
			.split("\n")
			.filter(Boolean)
			.map(parseChatStreamLine)
			.find((event) => event?.type === "image")
		if (imageEvent?.type !== "image") throw new Error("Image missing from stream")
		expect(imageEvent.assetId).toBe(images(before)[0].assetId)
		const replay = await api(`/api/chat?sessionId=${sessionId}&runId=${response.headers.get("X-Chat-Run-Id")}`, {})
		expect(await replay.text()).toContain(imageEvent.assetId)
		expect(images((await rows(sessionId)).find((row) => row.id === assistantId)!)).toEqual(images(before))
	})

	it("keeps image ownership on the original row when steering splits the reply", async () => {
		const { response, sessionId, assistantId } = await start()
		expect(
			(
				await api("/api/chat/steer", {
					method: "POST",
					body: JSON.stringify({
						sessionId,
						content: { version: 1, parts: [{ type: "text", text: "Continue differently." }] },
					}),
				})
			).status,
		).toBe(202)
		finishModelTurn()
		const events = (await response.text()).split("\n").filter(Boolean).map(parseChatStreamLine)
		const steer = events.find((event) => event?.type === "steer" && event.deliveredIds.length > 0)
		if (steer?.type !== "steer") throw new Error("Steer missing from stream")
		const messages = await rows(sessionId)
		expect(images(messages.find((row) => row.id === assistantId)!)).toHaveLength(1)
		expect(images(messages.find((row) => row.id === steer.assistantMessageId)!)).toHaveLength(0)
	})
})

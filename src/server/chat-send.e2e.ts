import type { ServerResponse } from "node:http"
import { startTestModelServer, type TestModelInput } from "./test-model-server"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import {
	displayText,
	normalizeContent,
	textContent,
	type QueuedChatMessage,
	type ChatHistoryReplacement,
	type Message,
} from "@clara/shared"
import type { ChatRun } from "$lib/server/chat/run-state"

let claraDir: string, server: ServerType, baseURL: string, browser: Browser, context: BrowserContext, page: Page
const runs: { text: string; sessionId: string; run: ChatRun; finish: (status?: "done" | "error") => Promise<void> }[] =
	[]
let modelServer: Awaited<ReturnType<typeof startTestModelServer>>
let stopping = false
const steerableSessions = new Set<string>()
async function holdNativeModel(input: TestModelInput, response: ServerResponse) {
	const state = await import("$lib/server/chat/run-state")
	const { currentUserId, runWithUserContext } = await import("$lib/server/core/users")
	const { domainObservations } = await import("$lib/server/core/domain-client")
	const wire = input.messages
		.map((message) => (typeof message.content === "string" ? message.content : ""))
		.join("\n")
	const sessionId = /"session_id":"([^"]+)"/.exec(wire)?.[1]
	const native = domainObservations().liveRuns?.find((run) => run.sessionId === sessionId && run.status === "running")
	if (!sessionId || !native) throw new Error("Native fixture model has no registered conversation")
	const userId = String(native.userId ?? currentUserId())
	const run = runWithUserContext(userId, () => state.getChatRun(String(native.id), null))!
	// Keep queued-send coverage distinct from the separate steering fixtures.
	if (!steerableSessions.has(sessionId)) await state.stopRunSteering(run)
	const { chatStore } = await import("$lib/server/chat/file-store")
	const text = runWithUserContext(userId, () =>
		displayText(
			normalizeContent(
				chatStore()
					.read(sessionId)
					?.messages.findLast((message) => message.role === "user")?.content,
			),
		),
	)
	let finished = false
	runs.push({
		text,
		sessionId,
		run,
		finish: async (status = "done") => {
			if (finished) return
			finished = true
			const currentState = await import("$lib/server/chat/run-state")
			const { domainQueryAsync } = await import("$lib/server/core/domain-client")
			if (stopping) await currentState.abortChatRun(run)
			else
				response.end(
					status === "error"
						? 'data: {"error":{"message":"Temporary failure"}}\n\n'
						: `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `Reply to ${text}` } }] })}\n\ndata: [DONE]\n\n`,
				)
			const reply = await domainQueryAsync({
				domain: "chat-execution",
				command: "wait",
				user: userId,
				id: run.id,
			})
			if (reply.error) throw new Error(reply.error)
		},
	})
}
beforeAll(async () => {
	modelServer = await startTestModelServer(holdNativeModel)
	claraDir = join(mkdtempSync(join(tmpdir(), "clara-durable-chat-")), ".clara")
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
	vi.doMock("$lib/server/chat/search", async () => ({
		...(await vi.importActual<typeof import("$lib/server/chat/search")>("$lib/server/chat/search")),
		queueChatEmbeddingIndex: () => {
			/* Queue tests use controlled local inference. */
		},
	}))
	const { createApp } = await import("./app"),
		{ serve } = await import("./test-server")
	const app = createApp()
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL })
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
	const configured = await context.request.post("/api/settings/device", {
		data: {
			defaultModel: "e2e-model",
			llmApiKey: "fixture",
			contextSize: 262144,
			llmBaseUrl: modelServer.baseUrl,
			memoryContext: { enabled: false },
			mcpServers: [],
		},
	})
	expect(configured.ok(), await configured.text()).toBe(true)
	page = await context.newPage()
	page.on("pageerror", (error) => console.error("Chat browser:", error.message))
	await page.addInitScript(() => {
		Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true })
	})
}, 120_000)
afterAll(async () => {
	stopping = true
	await (await import("$lib/server/chat/message-queue")).stopChatMessageQueue()
	for (const run of runs) await run.finish()
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	await modelServer?.close()
	if (claraDir) rmSync(join(claraDir, ".."), { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/chat/search")
})
async function freshSession() {
	const loaded = page.waitForResponse(
		(response) => new URL(response.url()).pathname === "/api/sessions" && response.request().method() === "GET",
	)
	await page.goto("/app/chat")
	await loaded
	const created = page.waitForResponse(
		(response) => new URL(response.url()).pathname === "/api/sessions" && response.request().method() === "POST",
	)
	await page.getByRole("button", { name: "Chat options", exact: true }).click()
	await page
		.getByRole("dialog", { name: "Chat options", exact: true })
		.getByRole("button", { name: "New chat", exact: true })
		.click()
	const session = (await (await created).json()) as { id: string }
	await expect.poll(() => page.evaluate(() => localStorage.getItem("clara.activeSessionId"))).toBe(session.id)
	return session.id
}
async function send(text: string) {
	await page.getByLabel("Message", { exact: true }).fill(text)
	const response = page.waitForResponse(
		(response) => response.url().endsWith("/api/chat/queue") && response.request().method() === "POST",
	)
	await page.getByRole("button", { name: "Send", exact: true }).click()
	expect((await response).status()).toBe(202)
}
async function queued(sessionId: string) {
	return (await (await context.request.get(`/api/chat/queue?sessionId=${sessionId}`)).json()) as {
		messages: QueuedChatMessage[]
	}
}

it("completes emoji names at the caret without sending, on desktop and mobile", async () => {
	await freshSession()
	const before = runs.length
	const input = page.getByLabel("Message", { exact: true })
	await input.fill("That was :facep")
	await page.getByRole("option", { name: /:facepalm:$/ }).waitFor()
	await input.press("ArrowDown")
	await input.press("ArrowUp")
	await input.press("Enter")
	expect(await input.inputValue()).toBe("That was 🤦")
	expect(runs).toHaveLength(before)
	await input.type(" indeed")
	expect(await input.inputValue()).toBe("That was 🤦 indeed")
	await page.setViewportSize({ width: 390, height: 844 })
	try {
		await input.fill("Before :facepalm: after")
		await input.evaluate((element: HTMLTextAreaElement) => {
			element.setSelectionRange("Before :facep".length, "Before :facep".length)
			document.dispatchEvent(new Event("selectionchange"))
		})
		await page.getByRole("option", { name: /:facepalm:$/ }).click()
		expect(await input.inputValue()).toBe("Before 🤦 after")
		await input.fill(":smile")
		await page.getByRole("listbox", { name: "Emoji suggestions" }).waitFor()
		expect(
			await page
				.getByRole("option")
				.first()
				.evaluate(
					(element) =>
						element.getBoundingClientRect().width / element.parentElement!.getBoundingClientRect().width,
				),
		).toBeGreaterThan(0.8)
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
		await page.screenshot({ path: "/tmp/clara-emoji-mobile.png", fullPage: true })
		await input.press("Escape")
		await page.getByRole("listbox", { name: "Emoji suggestions" }).waitFor({ state: "hidden" })
		expect(await input.inputValue()).toBe(":smile")
		expect(runs).toHaveLength(before)
	} finally {
		await input.fill("")
		await page.setViewportSize({ width: 1280, height: 720 })
	}
})

it("keeps reactions available without hover and restores the selected reaction after reload", async () => {
	const before = runs.length
	await freshSession()
	await send("Remember my reaction")
	await expect.poll(() => runs.length).toBe(before + 1)
	await runs[before].finish()
	const message = page.locator(".chat-message.assistant").filter({ hasText: "Reply to Remember my reaction" })
	const row = message.locator(".reaction-row")
	await row.waitFor({ state: "attached" })
	const leaveMessage = async () => {
		await page.getByLabel("Message", { exact: true }).focus()
		await page.mouse.move(0, 0)
	}
	for (const scheme of ["dark", "light"]) {
		await page.evaluate((value) => localStorage.setItem("mantine-color-scheme-value", value), scheme)
		await page.reload()
		for (const label of ["heart", "thumbs up", "thumbs down"]) {
			const button = row.getByRole("button", { name: label, exact: true })
			await leaveMessage()
			await expect.poll(() => row.evaluate((element) => getComputedStyle(element).opacity)).toBe("1")
			const saved = page.waitForResponse(
				(response) => response.url().endsWith("/reaction") && response.request().method() === "PUT",
			)
			await button.click()
			expect((await saved).ok()).toBe(true)
			await leaveMessage()
			await expect.poll(() => button.getAttribute("aria-pressed")).toBe("true")
			expect(await row.locator('[aria-pressed="true"]').count()).toBe(1)
			await expect.poll(() => row.evaluate((element) => getComputedStyle(element).opacity)).toBe("1")
			expect(await button.isVisible()).toBe(true)
			expect(await button.evaluate((element) => getComputedStyle(element).backgroundColor)).not.toBe(
				"rgba(0, 0, 0, 0)",
			)
			await page.reload()
			await expect.poll(() => button.getAttribute("aria-pressed")).toBe("true")
			await expect.poll(() => row.evaluate((element) => getComputedStyle(element).opacity)).toBe("1")
		}
		const cleared = page.waitForResponse(
			(response) => response.url().endsWith("/reaction") && response.request().method() === "DELETE",
		)
		await row.getByRole("button", { name: "thumbs down", exact: true }).click()
		expect((await cleared).ok()).toBe(true)
		await leaveMessage()
		await expect.poll(() => row.locator('[aria-pressed="true"]').count()).toBe(0)
		await expect.poll(() => row.evaluate((element) => getComputedStyle(element).opacity)).toBe("1")
	}
	await page.evaluate(() => localStorage.removeItem("mantine-color-scheme-value"))
	await page.reload()
})

it("recovers a blackholed response stream without a refresh, a new generation, or duplicated text", async () => {
	const previousPage = page
	page = await context.newPage()
	try {
		await page.clock.install()
		const before = runs.length
		await page.addInitScript(() => {
			const originalFetch = window.fetch.bind(window)
			Reflect.set(window, "droppedLiveFrames", 0)
			let owner = false
			window.fetch = async (input, init) => {
				const response = await originalFetch(input, init)
				const url = new URL(input instanceof Request ? input.url : String(input), location.href)
				if (owner || url.pathname !== "/api/chat" || !response.body || !response.ok) return response
				const reader = response.body.getReader(),
					decoder = new TextDecoder()
				let blocked = false
				const body = new ReadableStream({
					async start(controller) {
						try {
							for (;;) {
								const { done, value } = await reader.read()
								if (done) {
									controller.close()
									return
								}
								if (blocked) {
									Reflect.set(
										window,
										"droppedLiveFrames",
										Reflect.get(window, "droppedLiveFrames") + 1,
									)
									continue
								}
								controller.enqueue(value)
								if (decoder.decode(value, { stream: true }).includes("Partial ")) {
									blocked = true
									owner = true
								}
							}
						} catch (error) {
							controller.error(error)
						}
					},
					cancel: () => reader.cancel(),
				})
				return new Response(body, { status: response.status, headers: response.headers })
			}
		})
		const sessionId = await freshSession()
		await send("stalled transport")
		await expect.poll(() => runs.length).toBe(before + 1)
		const entry = runs[before]
		const { emitRunText, emitRunParts } = await import("$lib/server/chat/run-state")
		const { runWithUserContext } = await import("$lib/server/core/users")
		await runWithUserContext("user-1", async () => {
			await emitRunText(entry.run, "Partial ")
			await emitRunParts(entry.run, [])
		})
		await page.locator(".chat-message.assistant").filter({ hasText: "Partial" }).waitFor()
		await runWithUserContext("user-1", async () => {
			await emitRunText(entry.run, "hidden ")
			await emitRunParts(entry.run, [])
		})
		await expect
			.poll(() => page.evaluate(() => (window as unknown as { droppedLiveFrames: number }).droppedLiveFrames))
			.toBeGreaterThan(0)
		const resumed = page.waitForRequest(
			(request) =>
				new URL(request.url()).pathname === "/api/chat" && new URL(request.url()).searchParams.has("runId"),
		)
		await page.clock.fastForward(35_001)
		await page.clock.runFor(400)
		await resumed
		expect(entry.run.abort.signal.aborted).toBe(false)
		expect(entry.run.status).toBe("running")
		await entry.finish()
		await page
			.locator(".chat-message.assistant")
			.filter({ hasText: "Partial hidden Reply to stalled transport" })
			.waitFor()
		expect(await page.locator(".chat-message.assistant").filter({ hasText: "Partial" }).count()).toBe(1)
		expect(await page.locator(".chat-message.assistant").filter({ hasText: "Partial" }).innerText()).not.toContain(
			"Partial Partial",
		)
		expect(runs.length).toBe(before + 1)
		await expect.poll(() => page.getByRole("button", { name: "Stop", exact: true }).count()).toBe(0)
		await send("after recovery")
		await expect.poll(() => runs.length).toBe(before + 2)
		await runs[before + 1].finish()
		await expect.poll(async () => (await queued(sessionId)).messages.length).toBe(0)
	} finally {
		await page.close()
		page = previousPage
	}
})

it("stores rapid sends while busy and restores the server queue on refresh", async () => {
	const sessionId = await freshSession(),
		before = runs.length
	await send("queue first")
	await expect.poll(() => runs.length).toBe(before + 1)
	await send("queue second")
	await send("queue third")
	await page.getByLabel("Message", { exact: true }).fill("unfinished new draft")
	expect(await page.getByLabel("Message", { exact: true }).isEnabled()).toBe(true)
	expect(await page.getByRole("button", { name: "Send", exact: true }).isEnabled()).toBe(true)
	expect((await queued(sessionId)).messages.map((item) => displayText(normalizeContent(item.content)))).toEqual([
		"queue first",
		"queue second",
		"queue third",
	])
	// Queue acceptance precedes the worker's one-second processing tick.
	await expect.poll(() => runs.length).toBe(before + 1)
	await page.reload()
	await page
		.locator(".chat-message.user")
		.filter({ hasText: "queue second" })
		.locator(".chat-send-status .chat-status")
		.getByText("Queued", { exact: true })
		.waitFor()
	await page
		.locator(".chat-message.user")
		.filter({ hasText: "queue third" })
		.locator(".chat-send-status .chat-status")
		.getByText("Queued", { exact: true })
		.waitFor()
	expect((await queued(sessionId)).messages).toHaveLength(3)
})

it("shows preparation through queue state while live transport is unavailable", async () => {
	const previous = page
	// The unrelated live page keeps refreshing its selected conversation. Give
	// this transport scenario its own storage so those refreshes cannot select it.
	const preparationContext = await browser.newContext({ baseURL, storageState: await context.storageState() })
	page = await preparationContext.newPage()
	await page.routeWebSocket("**/api/live/ws", (route) => route.close())
	try {
		const sessionId = await freshSession(),
			before = runs.length
		await send("prepare without transport")
		await expect.poll(() => runs.length).toBe(before + 1)
		const { setRunPhase } = await import("$lib/server/chat/run-state")
		await setRunPhase(runs[before].run, "preparing")
		await page.getByText("Preparing response…", { exact: true }).waitFor()
		await page.reload()
		await page.getByText("Preparing response…", { exact: true }).waitFor()
		await setRunPhase(runs[before].run, "responding")
		await page.getByText("Processing…", { exact: true }).first().waitFor()
		expect((await queued(sessionId)).messages.length).toBe(1)
		await runs[before].finish()
	} finally {
		await preparationContext.close()
		page = previous
	}
})

it("continues FIFO processing with the browser closed and retains each message exactly once", async () => {
	const sessionId = await freshSession(),
		before = runs.length
	await send("offline first")
	await expect.poll(() => runs.length).toBe(before + 1)
	await send("offline second")
	await send("offline third")
	await page.close()
	for (let index = 0; index < 3; index++) {
		await expect.poll(() => runs.length).toBe(before + index + 1)
		expect(runs[before + index].text).toBe(["offline first", "offline second", "offline third"][index])
		await runs[before + index].finish()
	}
	await expect.poll(async () => (await queued(sessionId)).messages.length).toBe(0)
	const transcript = (await (
		await context.request.get(`/api/sessions/${sessionId}/messages`)
	).json()) as Message[] as {
		role: string
		content: unknown
	}[]
	expect(
		transcript.filter((item) => item.role === "user").map((item) => displayText(normalizeContent(item.content))),
	).toEqual(["offline first", "offline second", "offline third"])
	page = await context.newPage()
	await page.goto("/app/chat")
	await page.getByText("Reply to offline third", { exact: true }).waitFor()
})

it("deduplicates retries after the server saved a request but its acknowledgement was lost", async () => {
	const sessionId = await freshSession()
	const payload = { requestId: "lost-ack", sessionId, content: textContent("accepted once") }
	const first = await context.request.post("/api/chat/queue", { data: payload }),
		second = await context.request.post("/api/chat/queue", { data: payload })
	expect(first.status()).toBe(202)
	expect(second.status()).toBe(202)
	const firstBody = (await first.json()) as { message: QueuedChatMessage },
		secondBody = (await second.json()) as { message: QueuedChatMessage }
	expect(firstBody.message.id).toBe(secondBody.message.id)
	expect((await queued(sessionId)).messages).toHaveLength(1)
	const conflict = await context.request.post("/api/chat/queue", {
		data: { ...payload, content: textContent("different message") },
	})
	expect(conflict.status()).toBe(409)
})

it("keeps a failed server-owned head retryable and never overwrites newer composer text", async () => {
	const sessionId = await freshSession()
	await send("retryable")
	await expect.poll(() => runs.some((run) => run.sessionId === sessionId && run.text === "retryable")).toBe(true)
	const latest = runs.find((run) => run.sessionId === sessionId && run.text === "retryable")!
	await latest.finish("error")
	await expect.poll(async () => (await queued(sessionId)).messages[0]?.status).toBe("failed")
	await page.reload()
	await page.getByLabel("Queued sends").getByRole("button", { name: "Retry", exact: true }).waitFor()
	await page.getByLabel("Message", { exact: true }).fill("newer typing")
	const response = page.waitForResponse(
		(response) => response.url().endsWith("/api/chat/queue") && response.request().method() === "POST",
	)
	await page.getByLabel("Queued sends").getByRole("button", { name: "Retry", exact: true }).click()
	expect((await response).status()).toBe(202)
	expect(await page.getByLabel("Message", { exact: true }).inputValue()).toBe("newer typing")
})

it("atomically saves the first message with its new conversation and deduplicates creation", async () => {
	const data = { requestId: "atomic-new", content: textContent("First message, no separate session request") }
	const first = await context.request.post("/api/chat/queue", { data }),
		repeated = await context.request.post("/api/chat/queue", { data })
	expect(first.status()).toBe(202)
	expect(repeated.status()).toBe(202)
	const a = (await first.json()) as { message: QueuedChatMessage },
		b = (await repeated.json()) as { message: QueuedChatMessage }
	expect(a.message.id).toBe(b.message.id)
	expect(a.message.sessionId).toBe(b.message.sessionId)
	expect((await queued(a.message.sessionId)).messages).toHaveLength(1)
	const response = await fetch(`${baseURL}/api/chat/queue?sessionId=${a.message.sessionId}`)
	expect(response.status).toBe(401)
})

it("waits for the first retained run observation without losing retries or steering", async () => {
	const created = await context.request.post("/api/sessions", { data: {} })
	expect(created.status()).toBe(201)
	const { id: sessionId } = (await created.json()) as { id: string }
	steerableSessions.add(sessionId)
	const other = await browser.newContext({ baseURL })
	expect(
		(await context.request.post("/api/users", { data: { id: "retained-observer", label: "Observer" } })).status(),
	).toBe(201)
	expect(
		(await other.request.post("/api/auth/login", { data: { userId: "retained-observer", pin: "0000" } })).ok(),
	).toBe(true)
	const native = await import("./native-observation-test-support")
	const original = native.nativeObservation
	let released = false,
		attempts = 0
	const retention = vi.spyOn(native, "nativeObservation").mockImplementation((args) => {
		const run = (args as { liveRun?: { sessionId: string; status: string } } | undefined)?.liveRun
		if (!released && run?.sessionId === sessionId && run.status === "running") {
			attempts++
			throw new Error("First live observation is temporarily unavailable")
		}
		return original(args)
	})
	const pending: Promise<import("playwright-core").APIResponse>[] = []
	try {
		const data = { sessionId, requestId: "held-observation", content: textContent("Accepted before observation") }
		const accepted = await context.request.post("/api/chat/queue", { data })
		expect(accepted.status()).toBe(202)
		const receipt = ((await accepted.json()) as { message: QueuedChatMessage }).message
		await vi.waitFor(() => expect(attempts).toBeGreaterThan(0))
		const busy = await context.request.post("/api/chat", { data: { sessionId, messages: [] } })
		expect(busy.status()).toBe(409)
		expect((await other.request.get("/api/sessions")).status()).toBe(200)
		const settled: number[] = []
		pending.push(
			context.request.post("/api/chat/queue", { data }),
			context.request.get(`/api/chat/queue?sessionId=${sessionId}`),
			context.request.get(`/api/sessions/${sessionId}`),
			context.request.post("/api/chat/steer", {
				data: { sessionId, requestId: "held-steer", content: textContent("Steer once") },
			}),
			context.request.post("/api/chat/steer", {
				data: { sessionId, content: textContent("Steer without receipt") },
			}),
		)
		for (const [index, request] of pending.entries()) void request.then(() => settled.push(index))
		await vi.waitFor(() => expect(attempts).toBeGreaterThan(1))
		expect([...settled]).toEqual([])
		expect(runs.some((run) => run.sessionId === sessionId)).toBe(false)
		released = true
		const [repeated, queue, session, steer, plainSteer] = await Promise.all(pending)
		expect([repeated.status(), queue.status(), session.status(), steer.status(), plainSteer.status()]).toEqual([
			202, 200, 200, 202, 202,
		])
		expect(((await repeated.json()) as { message: QueuedChatMessage }).message).toMatchObject({
			id: receipt.id,
			sessionId,
			status: "running",
			phase: expect.any(String) as unknown,
		})
		const steering = (await steer.json()) as { messageId: number }
		const replay = await context.request.post("/api/chat/steer", {
			data: { sessionId, requestId: "held-steer", content: textContent("Steer once") },
		})
		expect(replay.status()).toBe(202)
		expect((await replay.json()) as unknown).toMatchObject({ messageId: steering.messageId })
		await vi.waitFor(() => expect(runs.filter((run) => run.sessionId === sessionId)).toHaveLength(1))
		const history = (await (await context.request.get(`/api/sessions/${sessionId}/messages`)).json()) as Message[]
		const userText = history
			.filter((message) => message.role === "user")
			.map((message) => displayText(message.content))
		expect(userText[0]).toBe("Accepted before observation")
		expect(userText.slice(1).sort()).toEqual(["Steer once", "Steer without receipt"])
	} finally {
		released = true
		retention.mockRestore()
		await Promise.allSettled(pending)
		steerableSessions.delete(sessionId)
		await other.close()
		const { runWithUserContext } = await import("$lib/server/core/users")
		await runWithUserContext("user-1", async () => {
			const { abortChatRun, getChatRunAsync } = await import("$lib/server/chat/run-state")
			const run = await getChatRunAsync(null, sessionId)
			if (run) {
				await abortChatRun(run)
				const { domainQueryAsync } = await import("$lib/server/core/domain-client")
				const reply = await domainQueryAsync({ domain: "chat-execution", command: "wait", id: run.id })
				if (reply.error) throw new Error(reply.error)
			}
		})
	}
})

it("shows a sent bubble before the server acknowledges it and keeps it exactly once after completion", async () => {
	const sessionId = await freshSession()
	let release!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	await page.route("**/api/chat/queue", async (route) => {
		if (route.request().method() === "POST") await gate
		await route.continue()
	})
	try {
		await page.getByLabel("Message", { exact: true }).fill("visible before acknowledgement")
		await page.getByRole("button", { name: "Send", exact: true }).click()
		const bubble = page.locator(".chat-message.user").filter({ hasText: "visible before acknowledgement" })
		await bubble.waitFor()
		expect(await bubble.locator(".chat-send-status .chat-status").textContent()).toBe("Sending…")
		const receipt = page.waitForResponse(
			(response) => response.url().endsWith("/api/chat/queue") && response.request().method() === "POST",
		)
		release()
		expect((await receipt).status()).toBe(202)
		await expect.poll(() => runs.some((item) => item.sessionId === sessionId)).toBe(true)
		await expect.poll(() => bubble.count()).toBe(1)
		await runs.find((item) => item.sessionId === sessionId)!.finish()
		await page.getByText("Reply to visible before acknowledgement", { exact: true }).waitFor()
		expect(await bubble.count()).toBe(1)
		expect(await bubble.locator(".chat-send-status .chat-status").count()).toBe(0)
	} finally {
		release()
		await page.unroute("**/api/chat/queue")
	}
})

it("loads original history without depending on the retired context-summary endpoint", async () => {
	const sessionId = await freshSession()
	const text = "Saved history remains available without context summaries"
	const saved = await context.request.post(`/api/sessions/${sessionId}/messages`, {
		data: { role: "user", content: textContent(text) },
	})
	expect(saved.ok()).toBe(true)
	let summaryRequests = 0
	await page.route("**/context-summaries", async (route) => {
		summaryRequests++
		await route.abort("failed")
	})
	try {
		await page.reload()
		await page.getByText(text, { exact: true }).waitFor()
		expect(summaryRequests).toBe(0)
	} finally {
		await page.unroute("**/context-summaries")
	}
})

async function editableHistory() {
	const sessionId = await freshSession()
	for (const [role, text] of [
		["user", "Previous question"],
		["assistant", "Previous answer"],
		["user", "Selected revert point"],
		["assistant", "Later answer"],
	]) {
		expect(
			(
				await context.request.post(`/api/sessions/${sessionId}/messages`, {
					data: { role, content: textContent(text) },
				})
			).ok(),
		).toBe(true)
	}
	await page.reload()
	await page
		.locator(".chat-message.user")
		.filter({ hasText: "Selected revert point" })
		.locator(".chat-message-content")
		.click()
	await page
		.locator(".chat-message.user")
		.filter({ hasText: "Selected revert point" })
		.getByRole("button", { name: "Edit" })
		.click()
	await expect.poll(() => page.getByLabel("Edit message", { exact: true }).inputValue()).toBe("Selected revert point")
	return sessionId
}

it("deletes the selected message and everything after it, and completes locally even when subsequent history reads fail", async () => {
	const sessionId = await editableHistory(),
		before = runs.length
	await page.evaluate((sessionId) => {
		const native = window.fetch.bind(window)
		let saved = false
		window.fetch = async (input, init) => {
			const url = new URL(
				typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
				location.href,
			)
			const method = init?.method ?? "GET"
			if (
				saved &&
				method === "GET" &&
				[`/api/sessions/${sessionId}/messages`, `/api/sessions/${sessionId}/reactions`].includes(url.pathname)
			)
				throw new TypeError("Follow-up read unavailable")
			const response = await native(input, init)
			if (method === "PUT" && url.pathname === `/api/sessions/${sessionId}/messages` && response.ok) saved = true
			return response
		}
	}, sessionId)
	const saved = page.waitForResponse(
		(r) => r.request().method() === "PUT" && r.url().endsWith(`/sessions/${sessionId}/messages`),
	)
	await page.getByRole("button", { name: "Revert", exact: true }).click()
	const response = await saved
	expect(response.status()).toBe(200)
	expect(((await response.json()) as ChatHistoryReplacement).messages.length).toBe(2)
	await expect.poll(() => page.getByLabel("Edit message", { exact: true }).count()).toBe(0)
	await page.getByText("Previous answer", { exact: true }).waitFor()
	expect(await page.getByText("Selected revert point", { exact: true }).count()).toBe(0)
	expect(await page.getByText("Later answer", { exact: true }).count()).toBe(0)
	expect(await page.getByText("History edit failed", { exact: true }).count()).toBe(0)
	expect(runs.length).toBe(before)
	expect(
		((await (await context.request.get(`/api/sessions/${sessionId}/messages`)).json()) as Message[]).map(
			(r: { content: unknown }) => displayText(normalizeContent(r.content)),
		),
	).toEqual(["Previous question", "Previous answer"])
	await page.reload()
	await page.getByText("Previous answer", { exact: true }).waitFor()
	expect(await page.getByText("Selected revert point", { exact: true }).count()).toBe(0)
	expect(await page.getByText("Later answer", { exact: true }).count()).toBe(0)
})

it("blocks repeated history actions while a save is pending", async () => {
	const sessionId = await editableHistory()
	let release!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	let puts = 0
	await page.route(`**/api/sessions/${sessionId}/messages`, async (route) => {
		if (route.request().method() !== "PUT") return route.continue()
		puts++
		const response = await route.fetch()
		await gate
		await route.fulfill({ response })
	})
	try {
		await page.getByRole("button", { name: "Revert", exact: true }).click()
		await expect.poll(() => puts).toBe(1)
		expect(await page.getByRole("button", { name: "Revert", exact: true }).isDisabled()).toBe(true)
		expect(await page.getByRole("button", { name: "Resend", exact: true }).isDisabled()).toBe(true)
		expect(await page.getByLabel("Edit message", { exact: true }).isDisabled()).toBe(true)
		release()
		await expect.poll(() => page.getByLabel("Edit message", { exact: true }).count()).toBe(0)
		await page.getByText("Previous answer", { exact: true }).waitFor()
		expect(await page.getByText("Selected revert point", { exact: true }).count()).toBe(0)
		expect(puts).toBe(1)
	} finally {
		release()
		await page.unrouteAll({ behavior: "wait" })
	}
})

it("edit and resend replaces the selected message and its subsequent history", async () => {
	const sessionId = await editableHistory(),
		before = runs.length
	await page.getByLabel("Edit message", { exact: true }).fill("Revised selected question")
	const accepted = page.waitForResponse(
		(response) =>
			response.url().endsWith("/api/chat/queue") &&
			response.request().method() === "POST" &&
			(response.request().postDataJSON() as { sessionId?: string } | null)?.sessionId === sessionId,
	)
	await page.getByRole("button", { name: "Resend", exact: true }).click()
	expect((await accepted).status()).toBe(202)
	await expect.poll(() => runs.length).toBe(before + 1)
	expect(runs[before].text).toBe("Revised selected question")
	await runs[before].finish()
	await page.getByText("Reply to Revised selected question", { exact: true }).waitFor()
	const saved = (await (await context.request.get(`/api/sessions/${sessionId}/messages`)).json()) as Message[]
	expect(saved.map((row: { content: unknown }) => displayText(normalizeContent(row.content)))).toEqual([
		"Previous question",
		"Previous answer",
		"Revised selected question",
		"Reply to Revised selected question",
	])
})

it("keeps sends and incremental replies available with chat, media, settings and additional tabs", async () => {
	const sessionId = await freshSession(),
		before = runs.length,
		extras: Page[] = []
	const sockets = new Map<Page, Set<import("playwright-core").WebSocket>>()
	function observeSockets(target: Page) {
		const active = new Set<import("playwright-core").WebSocket>()
		sockets.set(target, active)
		target.on("websocket", (socket) => {
			if (!socket.url().endsWith("/api/live/ws")) return
			active.add(socket)
			socket.on("close", () => active.delete(socket))
		})
	}
	let legacyStreams = 0
	observeSockets(page)
	await page.reload()
	const observe = (target: Page) =>
		target.on("request", (request) => {
			if (
				["/api/activity/stream", "/api/audio/level", "/api/audio/input-level"].includes(
					new URL(request.url()).pathname,
				) &&
				request.method() === "GET"
			)
				legacyStreams++
		})
	observe(page)
	try {
		for (const route of ["media", "settings", "media", "settings", "media", "settings", "chat", "chat"]) {
			const extra = await context.newPage()
			extras.push(extra)
			observeSockets(extra)
			observe(extra)
			await extra.goto(`/app/${route}`)
			await expect
				.poll(() => extra.getByLabel("Live connection", { exact: true }).locator("visible=true").count())
				.toBe(0)
		}
		const opened = page.waitForEvent("popup")
		await page.evaluate(() => window.open("/app/settings", "clara-test-window", "popup,width=800,height=600"))
		const popup = await opened
		extras.push(popup)
		await popup.waitForLoadState()
		await expect
			.poll(() => popup.getByLabel("Live connection", { exact: true }).locator("visible=true").count())
			.toBe(0)
		await page.bringToFront()
		await send("many tabs work")
		await expect.poll(() => runs.length).toBe(before + 1)
		const { emitRunText, emitRunParts } = await import("$lib/server/chat/run-state")
		const { runWithUserContext } = await import("$lib/server/core/users")
		await runWithUserContext("user-1", async () => {
			await emitRunText(runs[before].run, "Incremental many-tab output ")
			await emitRunParts(runs[before].run, [])
		})
		await page.locator(".chat-message.assistant").filter({ hasText: "Incremental many-tab output" }).waitFor()
		expect((await context.request.get(`/api/chat/queue?sessionId=${sessionId}`)).ok()).toBe(true)
		await runs[before].finish()
		await page
			.locator(".chat-message.assistant")
			.filter({ hasText: "Incremental many-tab output Reply to many tabs work" })
			.waitFor()
		expect(legacyStreams).toBe(0)
		for (const active of sockets.values()) await expect.poll(() => active.size).toBe(1)
	} finally {
		await Promise.all(extras.map((extra) => extra.close()))
	}
})

it("discovers a new reply while an idle history reconciliation is stalled", async () => {
	const sessionId = await freshSession()
	let release!: () => void,
		intercepted = false
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	await page.route(`**/api/sessions/${sessionId}/messages`, async (route) => {
		intercepted = true
		await gate
		await route.continue()
	})
	try {
		// Focus reloads changed history, so advance its canonical revision first.
		expect(
			(
				await context.request.put(`/api/sessions/${sessionId}`, { data: { name: "Stalled reconciliation" } })
			).ok(),
		).toBe(true)
		await page.evaluate(() => window.dispatchEvent(new Event("focus")))
		await expect.poll(() => intercepted).toBe(true)
		const before = runs.length
		await send("history must not block discovery")
		await expect.poll(() => runs.length).toBe(before + 1)
		const { emitRunText, emitRunParts } = await import("$lib/server/chat/run-state")
		const { runWithUserContext } = await import("$lib/server/core/users")
		await runWithUserContext("user-1", async () => {
			await emitRunText(runs[before].run, "Visible despite stalled history")
			await emitRunParts(runs[before].run, [])
		})
		await page.locator(".chat-message.assistant").filter({ hasText: "Visible despite stalled history" }).waitFor()
		release()
		await runs[before].finish()
	} finally {
		release()
		await page.unrouteAll({ behavior: "wait" })
	}
})

it("recovers browser connectivity and replays saved run events without restarting generation", async () => {
	// Keep the simulated clock and offline transport out of subsequent restart tests.
	const previousPage = page
	page = await context.newPage()
	try {
		const sessionId = await freshSession(),
			before = runs.length
		await page.clock.install()
		await send("network interruption")
		await expect.poll(() => runs.length).toBe(before + 1)
		const entry = runs[before],
			{ emitRunText, emitRunParts } = await import("$lib/server/chat/run-state"),
			{ runWithUserContext } = await import("$lib/server/core/users")
		await runWithUserContext("user-1", async () => {
			await emitRunText(entry.run, "Before interruption ")
			await emitRunParts(entry.run, [])
		})
		await page.locator(".chat-message.assistant").filter({ hasText: "Before interruption" }).waitFor()
		await context.setOffline(true)
		await page.clock.fastForward(35_001)
		await runWithUserContext("user-1", async () => {
			await emitRunText(entry.run, "after interruption ")
			await emitRunParts(entry.run, [])
		})
		await context.setOffline(false)
		await page.evaluate(() => window.dispatchEvent(new Event("online")))
		await page.clock.runFor(1000)
		await page
			.locator(".chat-message.assistant")
			.filter({ hasText: "Before interruption after interruption" })
			.waitFor()
		expect(entry.run.abort.signal.aborted).toBe(false)
		expect(runs.length).toBe(before + 1)
		await entry.finish()
		await page.clock.resume()
		expect((await queued(sessionId)).messages.length).toBeLessThanOrEqual(1)
	} finally {
		await context.setOffline(false)
		await page.close()
		page = previousPage
	}
})

it("recovers accepted input and published partial text after a restart, then accepts the next send", async () => {
	const sessionId = await freshSession(),
		before = runs.length
	await send("restart interruption")
	await expect.poll(() => runs.filter((entry) => entry.sessionId === sessionId).length).toBe(1)
	const entry = runs.find((entry) => entry.sessionId === sessionId)!
	const { emitRunText, emitRunParts } = await import("$lib/server/chat/run-state"),
		{ runWithUserContext } = await import("$lib/server/core/users")
	await runWithUserContext("user-1", async () => {
		await emitRunText(entry.run, "Published before restart")
		await emitRunParts(entry.run, [])
	})
	await page.locator(".chat-message.assistant").filter({ hasText: "Published before restart" }).waitFor()
	const originalMessageId = entry.run.assistantMessageId,
		originalRunId = entry.run.id
	await (await import("$lib/server/chat/message-queue")).stopChatMessageQueue()
	const port = Number(new URL(baseURL).port)
	await (await import("./test-server")).closeTestSockets(server)
	if ("closeAllConnections" in server) server.closeAllConnections()
	await new Promise<void>((resolve) => server.close(() => resolve()))
	// This fixture restarts Go as well as Node; the old model connection is gone.
	for (const entry of runs) entry.finish = () => Promise.resolve()
	vi.resetModules()
	const { createApp } = await import("./app"),
		{ serve } = await import("./test-server")
	const app = createApp()
	await new Promise<void>((resolve) => {
		server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => resolve())
	})
	;(await import("$lib/server/chat/message-queue")).startChatMessageQueue()
	await expect
		.poll(() => page.getByLabel("Live connection", { exact: true }).locator("visible=true").count(), {
			timeout: 10_000,
		})
		.toBe(0)
	// Other tests may have their own durable work; assertions follow this conversation.
	await expect.poll(() => runs.filter((entry) => entry.sessionId === sessionId).length).toBe(2)
	await runs
		.filter((entry) => entry.sessionId === sessionId)
		.at(-1)!
		.finish()
	for (const entry of runs.slice(before + 1)) if (entry.sessionId !== sessionId) await entry.finish()
	// Run reconnection can back off for five seconds before the finished state arrives.
	await expect
		.poll(() => page.getByRole("button", { name: "Stop", exact: true }).count(), { timeout: 10_000 })
		.toBe(0)
	await expect
		.poll(() => page.locator(".chat-message.assistant").filter({ hasText: "Published before restart" }).count(), {
			timeout: 10_000,
		})
		.toBe(1)
	await send("after server restart")
	await expect.poll(() => runs.filter((entry) => entry.sessionId === sessionId).length).toBe(3)
	await runs
		.filter((entry) => entry.sessionId === sessionId)
		.at(-1)!
		.finish()
	await page.getByText("Reply to after server restart", { exact: true }).waitFor()
	const saved = (await (await context.request.get(`/api/sessions/${sessionId}/messages`)).json()) as Message[]
	const partial = saved.filter((row) => displayText(normalizeContent(row.content)) === "Published before restart")
	expect(partial).toHaveLength(1)
	expect(partial[0].id).toBe(originalMessageId)
	const { getChatRunRecord } = await import("$lib/server/observability/chat-run-history")
	const { runWithUserContext: withUser } = await import("$lib/server/core/users")
	expect(withUser("user-1", () => getChatRunRecord(originalRunId, true))).toMatchObject({ status: "interrupted" })
})

it("reloads authoritative history when the activity replay window expires", async () => {
	const sessionId = await freshSession()
	const { emitActivity } = await import("$lib/server/observability/activity")
	await emitActivity({ type: "marker", userId: "user-1" })
	await page.waitForTimeout(100)
	await (await import("./test-server")).closeTestSockets(server)
	for (let i = 0; i < 5100; i++) await emitActivity({ type: "filler", userId: "user-1" })
	const saved = await context.request.post(`/api/sessions/${sessionId}/messages`, {
		data: { role: "assistant", content: textContent("Saved while replay was unavailable") },
	})
	expect(saved.ok()).toBe(true)
	await (await import("./test-server")).openTestSockets(server)
	await page.getByText("Saved while replay was unavailable", { exact: true }).waitFor()
	expect(await page.getByText("Saved while replay was unavailable", { exact: true }).count()).toBe(1)
})

it("rejects unauthenticated and cross-origin live subscriptions and isolates private chat history", async () => {
	const { WebSocket } = await import("ws"),
		{ LIVE_PROTOCOL } = await import("@clara/shared")
	const cookie = (await context.cookies()).map((item) => `${item.name}=${item.value}`).join("; ")
	async function rejected(origin: string, withCookie = false) {
		return new Promise<number>((resolve, reject) => {
			const socket = new WebSocket(baseURL.replace("http:", "ws:") + "/api/live/ws", LIVE_PROTOCOL, {
				origin,
				headers: withCookie ? { Cookie: cookie } : {},
			})
			socket.on("unexpected-response", (_, response) => {
				response.resume()
				socket.terminate()
				resolve(response.statusCode ?? 0)
			})
			socket.on("open", () => {
				socket.terminate()
				reject(new Error("Unauthorized live subscription connected"))
			})
			socket.on("error", () => {
				/* Expected handshake rejection. */
			})
		})
	}
	expect(await rejected(baseURL)).toBe(401)
	expect(await rejected("http://unrelated.example", true)).toBe(403)
	const other = await browser.newContext({ baseURL })
	try {
		expect((await context.request.post("/api/users", { data: { id: "user-2", label: "Mary" } })).status()).toBe(201)
		expect((await other.request.post("/api/auth/login", { data: { userId: "user-2", pin: "0000" } })).ok()).toBe(
			true,
		)
		const sessionId = await freshSession()
		const otherCookie = (await other.cookies()).map((item) => `${item.name}=${item.value}`).join("; ")
		const socket = new WebSocket(baseURL.replace("http:", "ws:") + "/api/live/ws", LIVE_PROTOCOL, {
			origin: baseURL,
			headers: { Cookie: otherCookie },
		})
		try {
			const frames: import("@clara/shared").LiveFrame[] = []
			socket.on("message", (data) =>
				frames.push(
					JSON.parse(
						(Array.isArray(data)
							? Buffer.concat(data)
							: data instanceof ArrayBuffer
								? Buffer.from(data)
								: data
						).toString("utf8"),
					) as import("@clara/shared").LiveFrame,
				),
			)
			await new Promise<void>((resolve) => socket.once("open", () => resolve()))
			socket.send(JSON.stringify({ type: "subscribe", id: "private", channel: "chat", sessionId }))
			await expect.poll(() => frames.some((frame) => frame.type === "error" && frame.status === 404)).toBe(true)
			expect(frames.some((frame) => frame.type === "data")).toBe(false)
		} finally {
			socket.terminate()
		}
	} finally {
		await other.close()
	}
})

it("does not resurrect reverted history when a pre-recovery snapshot arrives late", async () => {
	const sessionId = await editableHistory()
	let release!: () => void,
		captured = false
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	await page.route(`**/api/sessions/${sessionId}/messages`, async (route) => {
		if (route.request().method() !== "GET" || captured) return route.continue()
		captured = true
		const response = await route.fetch()
		await gate
		await route.fulfill({ response })
	})
	try {
		// Editing can become visible while the initial refresh is still finishing.
		// Dispatch the fixture's wake only when that refresh can accept it.
		await expect
			.poll(async () => {
				if (captured) return true
				return page.evaluate(() => {
					const composer = document.querySelector<
						HTMLElement & {
							_x_dataStack?: { refreshing: boolean; historyLoading: boolean; historyBusy: boolean }[]
						}
					>("[x-data=chatComposer]")?._x_dataStack?.[0]
					if (!composer || composer.refreshing || composer.historyLoading || composer.historyBusy)
						return false
					window.dispatchEvent(new Event("focus"))
					return true
				})
			})
			.toBe(true)
		await expect.poll(() => captured).toBe(true)
		const sockets = await import("./test-server")
		await sockets.closeTestSockets(server)
		const saved = page.waitForResponse(
			(response) =>
				response.request().method() === "PUT" && response.url().endsWith(`/sessions/${sessionId}/messages`),
		)
		await page.getByRole("button", { name: "Revert", exact: true }).click()
		expect((await saved).status()).toBe(200)
		await sockets.openTestSockets(server)
		release()
		await page.unrouteAll({ behavior: "wait" })
		await expect
			.poll(() => page.getByLabel("Live connection", { exact: true }).locator("visible=true").count())
			.toBe(0)
		await page.getByText("Previous answer", { exact: true }).waitFor()
		expect(await page.getByText("Selected revert point", { exact: true }).count()).toBe(0)
		expect(await page.getByText("Later answer", { exact: true }).count()).toBe(0)
		const history = (await (await context.request.get(`/api/sessions/${sessionId}/messages`)).json()) as Message[]
		expect(history.map((row) => displayText(normalizeContent(row.content)))).toEqual([
			"Previous question",
			"Previous answer",
		])
	} finally {
		release()
		await page.unrouteAll({ behavior: "wait" })
	}
})

it("does not reload an unchanged idle transcript on every queue poll", async () => {
	const sessionId = await freshSession()
	let reads = 0
	const track = (request: import("playwright-core").Request) => {
		if (request.method() === "GET" && new URL(request.url()).pathname === `/api/sessions/${sessionId}/messages`)
			reads++
	}
	page.on("request", track)
	try {
		await page.waitForTimeout(1200)
		const baseline = reads
		await page.waitForTimeout(3000)
		expect(reads).toBe(baseline)
	} finally {
		page.off("request", track)
	}
})

it("clears a temporary queue-read error after recovery without changing history or sending", async () => {
	const sessionId = await freshSession(),
		before = runs.length
	let fail = true
	const path = `**/api/chat/queue?sessionId=${sessionId}`
	await page.route(path, async (route) => {
		if (fail) {
			fail = false
			await route.fulfill({ status: 503, json: { message: "Temporary queue read unavailable" } })
		} else await route.continue()
	})
	try {
		await page.getByText("Temporary queue read unavailable", { exact: true }).waitFor()
		await expect.poll(() => page.locator(".chat-error").isVisible()).toBe(false)
		expect(await (await context.request.get(`/api/sessions/${sessionId}/messages`)).json()).toEqual([])
		expect(runs.length).toBe(before)
	} finally {
		await page.unroute(path)
	}
})

it("discovers an externally edited idle chat through its file revision", async () => {
	const sessionId = await freshSession()
	const { chatStore } = await import("$lib/server/chat/file-store"),
		{ runWithUserContext } = await import("$lib/server/core/users")
	runWithUserContext("user-1", () =>
		chatStore().appendMessage(sessionId, "assistant", textContent("Externally updated history")),
	)
	await page.getByText("Externally updated history", { exact: true }).waitFor()
	expect(await page.getByText("Externally updated history", { exact: true }).count()).toBe(1)
})

it("coalesces stalled history notifications and performs one follow-up read", async () => {
	const sessionId = await freshSession()
	await page.waitForTimeout(500)
	let held = 0,
		release!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	await page.route(`**/api/sessions/${sessionId}/messages`, async (route) => {
		held++
		await gate
		await route.continue()
	})
	try {
		await page.evaluate(() => {
			for (let i = 0; i < 20; i++) window.dispatchEvent(new Event("focus"))
		})
		await expect.poll(() => held).toBeGreaterThan(0)
		await page.waitForTimeout(1000)
		// One query-owned read and one imperative reconciliation can be in flight;
		// notification bursts must not create a request per event.
		expect(held).toBeLessThanOrEqual(2)
		release()
		await page.unrouteAll({ behavior: "wait" })
	} finally {
		release()
		await page.unrouteAll({ behavior: "wait" })
	}
})

it("offers history actions without editing Clara's thoughts or responses", async () => {
	const sessionId = await freshSession()
	for (const [role, text] of [
		["user", "Original question"],
		["assistant", "<think>Private thought</think>Original response"],
		["user", "Later message"],
	]) {
		expect(
			(
				await context.request.post(`/api/sessions/${sessionId}/messages`, {
					data: { role, content: textContent(text) },
				})
			).ok(),
		).toBe(true)
	}
	const before = (await (await context.request.get(`/api/sessions/${sessionId}/messages`)).json()) as Message[]
	await page.reload()
	await page.locator(".chat-message.assistant .chat-message-content").click()
	const actions = page.getByRole("group", { name: "Message actions", exact: true })
	expect(await actions.getByRole("button", { name: /Edit/ }).count()).toBe(0)
	expect(await actions.getByRole("button", { name: "Resend", exact: true }).count()).toBe(0)
	expect(await actions.getByRole("button", { name: "Revert", exact: true }).count()).toBe(0)
	expect(await actions.getByRole("button", { name: "Redo", exact: true }).count()).toBe(1)
	const response = await context.request.patch(`/api/sessions/${sessionId}/messages`, {
		data: {
			messageId: before[1].id,
			edits: [{ partIndex: 0, expectedText: "<think>Private thought</think>Original response", text: "Changed" }],
		},
	})
	expect(response.status()).toBe(404)
	expect(await (await context.request.get(`/api/sessions/${sessionId}/messages`)).json()).toMatchObject(
		before.map(({ id, session_id, role, content, created_at }) => ({ id, session_id, role, content, created_at })),
	)
})

it("pages the web transcript in tens, preserves reading position, and keeps full history available to model context", async () => {
	const sessionId = await freshSession()
	for (let number = 1; number <= 25; number++) {
		const response = await context.request.post(`/api/sessions/${sessionId}/messages`, {
			data: {
				role: number % 2 ? "user" : "assistant",
				content: textContent(
					`Window message ${number}.\n\n${"A paragraph with a variable height. ".repeat((number % 4) + 5)}`,
				),
			},
		})
		expect(response.ok(), await response.text()).toBe(true)
	}
	const history = (await (await context.request.get(`/api/sessions/${sessionId}/messages`)).json()) as Message[]
	await page.reload()
	const rows = page.locator(".chat-message")
	const viewport = page.locator("html")
	const scrollToTop = async () => {
		await viewport.evaluate((element) => {
			element.scrollTop = 0
			document.dispatchEvent(new Event("scroll"))
		})
	}
	await expect.poll(() => rows.count()).toBe(10)
	expect(
		await page.locator(".chat-history").evaluate((element) => element.scrollHeight <= element.clientHeight + 1),
	).toBe(true)
	expect(await viewport.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true)
	expect(await rows.first().innerText()).toContain("Window message 16.")
	expect(await page.getByText("Window message 1.", { exact: true }).count()).toBe(0)
	await page.getByLabel("Message", { exact: true }).fill("Draft while reading older messages")
	for (const [first, count] of [
		[16, 20],
		[6, 25],
	]) {
		await scrollToTop()
		const anchor = rows.filter({ hasText: `Window message ${first}.` })
		const before = (await anchor.boundingBox())!.y
		await page.getByRole("button", { name: "Load more", exact: true }).click()
		await expect.poll(() => rows.count()).toBe(count)
		await expect.poll(async () => Math.abs((await anchor.boundingBox())!.y - before)).toBeLessThan(2)
		expect(await page.getByLabel("Message", { exact: true }).inputValue()).toBe(
			"Draft while reading older messages",
		)
	}
	await expect
		.poll(() => page.getByRole("button", { name: "Load more", exact: true }).locator("visible=true").count())
		.toBe(0)
	// Viewing replies changes read metadata, never the canonical transcript.
	const after = (await (await context.request.get(`/api/sessions/${sessionId}/messages`)).json()) as Message[]
	const canonical = (messages: Message[]) => messages.map(({ read_token: _token, ...message }) => message)
	expect(canonical(after)).toEqual(canonical(history))
	await page.screenshot({ path: "/tmp/clara-chat-window-desktop.png" })
	await page.reload()
	await expect.poll(() => rows.count()).toBe(10)
	await page.setViewportSize({ width: 390, height: 844 })
	await scrollToTop()
	await page.screenshot({ path: "/tmp/clara-chat-window-mobile.png" })
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
	await page.setViewportSize({ width: 1280, height: 900 })
	const before = runs.length
	await send("Keep all earlier context")
	await expect.poll(() => runs.length).toBe(before + 1)
	const run = runs[before]
	const { assembledContextFixture } = await import("$lib/server/chat/context-frame-test-support")
	const { runWithUserContext } = await import("$lib/server/core/users")
	const modelHistory = await runWithUserContext("user-1", () => assembledContextFixture(sessionId))
	expect(
		modelHistory.cleanMessages
			.filter(
				(message, index) =>
					message.role !== "system" &&
					modelHistory.references[index]?.messageId !== run.run.assistantMessageId,
			)
			.map((message) => displayText(normalizeContent(message.content))),
	).toEqual([...history.map((message) => displayText(message.content)), "Keep all earlier context"])
	await expect.poll(() => rows.count()).toBe(10)
	await run.finish()
	await expect.poll(async () => (await queued(sessionId)).messages.length).toBe(0)
})

it("archives and unarchives through mobile chat options without starting inference", async () => {
	await page.setViewportSize({ width: 390, height: 844 })
	const before = runs.length,
		id = await freshSession()
	await context.request.put(`/api/sessions/${id}`, { data: { name: "Options archive round trip" } })
	await page.reload()
	const options = page.getByRole("button", { name: "Chat options", exact: true })
	for (const width of [390, 360]) {
		await page.setViewportSize({ width, height: 844 })
		const box = await options.boundingBox()
		expect(box).not.toBeNull()
		expect(box!.x).toBeGreaterThanOrEqual(0)
		expect(box!.x + box!.width).toBeLessThanOrEqual(width)
	}
	await options.click()
	await page
		.getByRole("dialog", { name: "Chat options", exact: true })
		.getByRole("button", { name: "Archive chat", exact: true })
		.click()
	await expect
		.poll(
			async () =>
				((await (await context.request.get(`/api/sessions/${id}`)).json()) as { archived_at: number | null })
					.archived_at,
		)
		.not.toBeNull()
	await page.getByRole("button", { name: "Open menu", exact: true }).click()
	await page.getByRole("button", { name: "Archived chats", exact: true }).click()
	await page
		.getByRole("region", { name: "Archived chats", exact: true })
		.getByRole("link", { name: "Options archive round trip", exact: true })
		.click()
	await options.click()
	await page
		.getByRole("dialog", { name: "Chat options", exact: true })
		.getByRole("button", { name: "Unarchive chat", exact: true })
		.click()
	await expect
		.poll(
			async () =>
				((await (await context.request.get(`/api/sessions/${id}`)).json()) as { archived_at: number | null })
					.archived_at,
		)
		.toBeNull()
	await page.screenshot({ path: "/tmp/clara-chat-archive-mobile.png", fullPage: true })
	expect(runs.length).toBe(before)
})

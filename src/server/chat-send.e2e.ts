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
const runs: { text: string; sessionId: string; run: ChatRun; finish: () => void }[] = []
let stopping = false
beforeAll(async () => {
	claraDir = mkdtempSync(join(tmpdir(), "clara-durable-chat-"))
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
			/* Queue tests use a stub model. */
		},
	}))
	vi.doMock("$lib/server/chat/runner", async () => {
		const actual = await vi.importActual<typeof import("$lib/server/chat/runner")>("$lib/server/chat/runner")
		const { emitRunText, finishRun } = await import("$lib/server/chat/run-state")
		const { currentUserId, runWithUserContext } = await import("$lib/server/core/users")
		return {
			...actual,
			startPersistentChatRun: (input: Parameters<typeof actual.startPersistentChatRun>[0]) => {
				const run = actual.createPersistentChatRun(input.sessionId)
				// This stub exercises durable queue fallback rather than consuming steers.
				run.acceptingSteers = false
				const userId = currentUserId(),
					text = displayText(normalizeContent(input.messages.at(-1)?.content))
				const completion = new Promise<void>((resolve) => {
					let finished = false
					runs.push({
						text,
						sessionId: input.sessionId,
						run,
						finish: () =>
							runWithUserContext(userId, () => {
								if (finished) return
								finished = true
								if (!stopping) emitRunText(run, `Reply to ${text}`)
								finishRun(run, stopping ? "cancelled" : "done")
								resolve()
							}),
					})
				})
				return { run, completion }
			},
		}
	})
	const { createApp } = await import("./app"),
		{ serve } = await import("@hono/node-server")
	const app = createApp()
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL })
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
	page = await context.newPage()
	await page.addInitScript(() => {
		Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true })
	})
}, 120_000)
afterAll(async () => {
	stopping = true
	;(await import("$lib/server/chat/message-queue")).stopChatMessageQueue()
	for (const run of runs) run.finish()
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (claraDir) rmSync(claraDir, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/chat/runner")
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
	await page.getByRole("button", { name: "New chat", exact: true }).click()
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

it("recovers a blackholed response stream without a refresh, a new generation, or duplicated text", async () => {
	const previousPage = page
	page = await context.newPage()
	try {
		await page.clock.install()
		const sessionId = await freshSession(),
			before = runs.length
		await page.evaluate((sessionId) => {
			const originalFetch = window.fetch.bind(window)
			let intercepted = false
			window.fetch = async (input, init) => {
				const response = await originalFetch(input, init)
				const url = new URL(
					typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
					location.href,
				)
				if (
					intercepted ||
					url.pathname !== "/api/chat" ||
					url.searchParams.get("sessionId") !== sessionId ||
					!response.body
				)
					return response
				intercepted = true
				const reader = response.body.getReader(),
					decoder = new TextDecoder()
				// Deliver the prefix, then leave the connection open while dropping every later byte.
				const body = new ReadableStream<Uint8Array>({
					async start(controller) {
						for (;;) {
							const { done, value } = await reader.read()
							if (done) {
								controller.close()
								return
							}
							controller.enqueue(value)
							if (decoder.decode(value).includes('"type":"text"')) return
						}
					},
					cancel: () => reader.cancel(),
				})
				return new Response(body, { status: response.status, headers: response.headers })
			}
		}, sessionId)
		await send("stalled transport")
		await expect.poll(() => runs.length).toBe(before + 1)
		const entry = runs[before]
		const { emitRunText, emitRunParts } = await import("$lib/server/chat/run-state")
		const { runWithUserContext } = await import("$lib/server/core/users")
		runWithUserContext("user-1", () => {
			emitRunText(entry.run, "Partial ")
			emitRunParts(entry.run, [])
		})
		await page.locator(".chat-message.assistant").filter({ hasText: "Partial" }).waitFor()
		const resumed = page.waitForResponse((response) => {
			const url = new URL(response.url())
			return (
				url.pathname === "/api/chat" &&
				url.searchParams.get("runId") === entry.run.id &&
				url.searchParams.get("afterEventIndex") === "0"
			)
		})
		await page.clock.fastForward(45_001)
		await page.clock.runFor(300)
		expect((await resumed).ok()).toBe(true)
		expect(entry.run.abort.signal.aborted).toBe(false)
		expect(entry.run.status).toBe("running")
		entry.finish()
		await page
			.locator(".chat-message.assistant")
			.filter({ hasText: "Partial Reply to stalled transport" })
			.waitFor()
		expect(await page.locator(".chat-message.assistant").filter({ hasText: "Partial" }).count()).toBe(1)
		expect(await page.locator(".chat-message.assistant").filter({ hasText: "Partial" }).innerText()).not.toContain(
			"Partial Partial",
		)
		expect(runs.length).toBe(before + 1)
		await expect.poll(() => page.getByRole("button", { name: "Stop", exact: true }).count()).toBe(0)
		await send("after recovery")
		await expect.poll(() => runs.length).toBe(before + 2)
		runs[before + 1].finish()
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
		.locator(".chat-message-queued")
		.getByText("queued", { exact: true })
		.waitFor()
	await page
		.locator(".chat-message.user")
		.filter({ hasText: "queue third" })
		.locator(".chat-message-queued")
		.getByText("queued", { exact: true })
		.waitFor()
	expect((await queued(sessionId)).messages).toHaveLength(3)
})

it("shows processing and preparation while the response stream is unavailable, including after refresh", async () => {
	const sessionId = await freshSession()
	await page.route(/\/api\/chat\?/, (route) => route.abort("failed"))
	try {
		await send("silent response")
		await page.getByRole("status").filter({ hasText: "Preparing response..." }).waitFor()
		expect(await page.getByRole("button", { name: "Stop", exact: true }).isVisible()).toBe(true)
		const current = runs.find((item) => item.sessionId === sessionId)!
		current.run.phase = "preparing"
		await page.getByRole("status").filter({ hasText: "Preparing response..." }).waitFor()
		await page.reload()
		await page.getByRole("status").filter({ hasText: "Preparing response..." }).waitFor()
		expect(await page.getByLabel("Message", { exact: true }).isEnabled()).toBe(true)
		expect(await page.getByRole("button", { name: "Stop", exact: true }).isVisible()).toBe(true)
		current.run.phase = "responding"
		await page.getByRole("status").filter({ hasText: "Processing..." }).waitFor()
		current.finish()
		await page.getByRole("status").filter({ hasText: "Processing..." }).waitFor({ state: "hidden" })
		await page.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden" })
	} finally {
		await page.unroute(/\/api\/chat\?/)
	}
})

it("continues FIFO processing with the browser closed and retains each message exactly once", async () => {
	const sessionId = await freshSession(),
		before = runs.length
	await send("offline first")
	await send("offline second")
	await send("offline third")
	await page.close()
	for (let index = 0; index < 3; index++) {
		await expect.poll(() => runs.length).toBe(before + index + 1)
		expect(runs[before + index].text).toBe(["offline first", "offline second", "offline third"][index])
		runs[before + index].finish()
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
	const { queuedRecords, updateQueueRecord } = await import("$lib/server/chat/queue-store"),
		{ runWithUserContext } = await import("$lib/server/core/users")
	await expect.poll(() => runs.some((run) => run.sessionId === sessionId && run.text === "retryable")).toBe(true)
	const latest = runs.find((run) => run.sessionId === sessionId && run.text === "retryable")!
	latest.finish()
	await expect.poll(async () => (await queued(sessionId)).messages.length).toBe(0)
	runWithUserContext("user-1", () => {
		for (const row of queuedRecords().filter((row) => row.session_id === sessionId))
			updateQueueRecord(row.id, { status: "failed", error: "Temporary failure" })
	})
	await page.reload()
	await page.getByRole("button", { name: "Retry", exact: true }).waitFor()
	await page.getByLabel("Message", { exact: true }).fill("newer typing")
	const response = page.waitForResponse(
		(response) => response.url().endsWith("/api/chat/queue") && response.request().method() === "POST",
	)
	await page.getByRole("button", { name: "Retry", exact: true }).click()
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
		expect(await bubble.locator(".chat-message-queued").textContent()).toBe("sending")
		const receipt = page.waitForResponse(
			(response) => response.url().endsWith("/api/chat/queue") && response.request().method() === "POST",
		)
		release()
		expect((await receipt).status()).toBe(202)
		await expect.poll(() => runs.some((item) => item.sessionId === sessionId)).toBe(true)
		await expect.poll(() => bubble.count()).toBe(1)
		runs.find((item) => item.sessionId === sessionId)!.finish()
		await page.getByText("Reply to visible before acknowledgement", { exact: true }).waitFor()
		expect(await bubble.count()).toBe(1)
		expect(await bubble.locator(".chat-message-queued").count()).toBe(0)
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
		.getByRole("button", { name: "Edit and resend" })
		.click()
	return sessionId
}

it("reverts through the selected message and completes locally even when subsequent history reads fail", async () => {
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
	expect(((await response.json()) as ChatHistoryReplacement).messages.length).toBe(3)
	await expect.poll(() => page.getByLabel("Edit message", { exact: true }).count()).toBe(0)
	await page.getByText("Selected revert point", { exact: true }).waitFor()
	expect(await page.getByText("Later answer", { exact: true }).count()).toBe(0)
	expect(await page.getByText("History edit failed", { exact: true }).count()).toBe(0)
	expect(runs.length).toBe(before)
	expect(
		((await (await context.request.get(`/api/sessions/${sessionId}/messages`)).json()) as Message[]).map(
			(r: { content: unknown }) => displayText(normalizeContent(r.content)),
		),
	).toEqual(["Previous question", "Previous answer", "Selected revert point"])
	await page.reload()
	await page.getByText("Selected revert point", { exact: true }).waitFor()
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
		await page.getByText("Selected revert point", { exact: true }).waitFor()
		expect(puts).toBe(1)
	} finally {
		release()
		await page.unroute(`**/api/sessions/${sessionId}/messages`)
	}
})

it("edit and resend replaces the selected message while revert retains it", async () => {
	const sessionId = await editableHistory(),
		before = runs.length
	await page.getByLabel("Edit message", { exact: true }).fill("Revised selected question")
	await page.getByRole("button", { name: "Resend", exact: true }).click()
	await expect.poll(() => runs.length).toBe(before + 1)
	expect(runs[before].text).toBe("Revised selected question")
	runs[before].finish()
	await page.getByText("Reply to Revised selected question", { exact: true }).waitFor()
	const saved = (await (await context.request.get(`/api/sessions/${sessionId}/messages`)).json()) as Message[]
	expect(saved.map((row: { content: unknown }) => displayText(normalizeContent(row.content)))).toEqual([
		"Previous question",
		"Previous answer",
		"Revised selected question",
		"Reply to Revised selected question",
	])
})

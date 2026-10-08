import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"

/**
 * Real browser e2e for the core "talk to Clara" flow: type a message, send it, and assert
 * it reaches POST /api/chat with that text and the optimistic user message renders. (The
 * assistant reply isn't asserted — the stub doesn't persist it, so the post-run message
 * refetch transiently replaces it; the send path is what this guards.)
 *
 * Crucially it removes `crypto.randomUUID` from the page BEFORE the app loads, to
 * reproduce Clara's actual runtime — served over plain HTTP on the LAN, a NON-secure
 * context where `crypto.randomUUID` is `undefined`. That guards the exact regression
 * that broke chat sending (2026-06-13): an unguarded `crypto.randomUUID()` in the send
 * handler threw, so nothing reached the backend — invisible to server logs and unit tests.
 *
 * `/api/chat` is intercepted and answered with a canned structured stream, so no real
 * LLM/model is needed; the point is the front-end send path, not the model.
 */

interface ChatPayload {
	sessionId: string
	content: { parts: { type: string; text: string }[] }
	messages: { content: { parts: { type: string; text: string }[] } }[]
}

function gate() {
	let resolve!: () => void
	const promise = new Promise<void>((done) => {
		resolve = done
	})
	return { promise, resolve }
}

let claraDir: string
let server: ServerType
let baseURL: string
let browser: Browser
let context: BrowserContext
let page: Page

beforeAll(async () => {
	claraDir = mkdtempSync(join(tmpdir(), "clara-e2e-chat-"))
	mkdirSync(join(claraDir, "tasks"), { recursive: true })

	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: claraDir,
		SHARED_DIR: join(claraDir, "shared"),
		USERS_DIR: join(claraDir, "users"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_TASK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))

	const { createApp } = await import("./app")
	const app = createApp()
	const { serve } = await import("@hono/node-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`

	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL })
	// Authenticate via the real login endpoint (default user "user-1", default PIN "0000").
	const login = await context.request.post(`${baseURL}/api/auth/login`, { data: { userId: "user-1", pin: "0000" } })
	expect(login.ok()).toBe(true)
	page = await context.newPage()

	// Reproduce the plain-HTTP LAN runtime: a non-secure context exposes no crypto.randomUUID.
	await page.addInitScript(() => {
		try {
			Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true })
		} catch {
			/* some engines disallow the override; the production guard must not rely on it anyway */
		}
	})
}, 120_000)

afterAll(async () => {
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (claraDir) rmSync(claraDir, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
})

describe("chat send (browser e2e)", () => {
	it("sends a message and posts it to /api/chat with crypto.randomUUID unavailable", async () => {
		// Answer /api/chat with a canned structured stream so the flow needs no real LLM, and
		// short-circuit the reconnect/abort GETs.
		await page.route("**/api/chat**", async (route) => {
			if (route.request().method() !== "POST") {
				await route.fulfill({ status: 204, body: "" })
				return
			}
			await route.fulfill({
				status: 200,
				headers: {
					"Content-Type": "text/plain; charset=utf-8",
					"X-Assistant-Message-Id": "999",
					"X-Chat-Run-Id": "e2e-run",
				},
				body: `${JSON.stringify({ type: "text", text: "Reply from the e2e stub." })}\n`,
			})
		})

		await page.goto(`${baseURL}/app/chat`, { waitUntil: "domcontentloaded" })

		const composer = page.getByLabel("Message")
		await composer.waitFor({ state: "visible" })
		await composer.fill("hello from e2e")

		// Send, and deterministically wait for the chat POST it must produce. If the send handler
		// threw (e.g. on an unguarded crypto.randomUUID, which is undefined here), this never fires.
		const [chatResponse] = await Promise.all([
			page.waitForResponse((r) => r.url().includes("/api/chat") && r.request().method() === "POST", {
				timeout: 15_000,
			}),
			page.getByRole("button", { name: "Send" }).click(),
		])

		expect(chatResponse.status()).toBe(200)
		expect(chatResponse.request().postData() ?? "").toContain("hello from e2e")
		// The optimistic user message is rendered — proof the send handler ran to completion.
		await page.getByText("hello from e2e").first().waitFor({ state: "visible", timeout: 15_000 })
	})
})

it("queues rapid sends during startup and a pending steer without overwriting newer typing", async () => {
	await page.unroute("**/api/chat**")
	const firstGate = gate()
	const steerGate = gate()
	const transcriptGate = gate()
	const requests: { text: string; sessionId: string }[] = []
	let started = false
	let steerCount = 0
	await page.route("**/api/sessions/*/messages", async (route) => {
		if (started && route.request().method() === "GET") await transcriptGate.promise
		await route.continue()
	})
	await page.route("**/api/chat**", async (route) => {
		if (route.request().method() !== "POST") {
			await route.fulfill({ status: 204, body: "" })
			return
		}
		const body = route.request().postDataJSON() as ChatPayload
		const steering = route.request().url().includes("/steer")
		const content = steering ? body.content : body.messages[body.messages.length - 1].content
		const text = content.parts
			.filter((part: { type: string }) => part.type === "text")
			.map((part: { text: string }) => part.text)
			.join("")
		requests.push({ text, sessionId: body.sessionId })
		if (steering) {
			steerCount++
			if (steerCount === 1) await steerGate.promise
			const saved = await context.request.post(`${baseURL}/api/sessions/${body.sessionId}/messages`, {
				data: { role: "user", content },
			})
			expect(saved.ok()).toBe(true)
			const message = (await saved.json()) as { id: number }
			await route.fulfill({ status: 202, json: { messageId: message.id } })
		} else {
			await firstGate.promise
			started = true
			await route.fulfill({
				status: 200,
				headers: {
					"Content-Type": "text/plain; charset=utf-8",
					"X-Assistant-Message-Id": "999",
					"X-Chat-Run-Id": "queued-run",
				},
				body: `${JSON.stringify({ type: "text", text: "Queued reply." })}\n`,
			})
		}
	})
	try {
		await page.goto(`${baseURL}/app/chat`)
		const composer = page.getByLabel("Message")
		for (const text of ["queue first", "queue second", "queue third"]) {
			await composer.fill(text)
			await page.getByRole("button", { name: "Send", exact: true }).click()
		}
		await composer.fill("still writing a fourth message")
		await expect.poll(() => requests.map((request) => request.text)).toEqual(["queue first"])
		expect(await composer.isEnabled()).toBe(true)
		expect(await page.getByRole("button", { name: "Send", exact: true }).isEnabled()).toBe(true)
		firstGate.resolve()
		await expect.poll(() => requests.map((request) => request.text)).toEqual(["queue first", "queue second"])
		expect(await composer.inputValue()).toBe("still writing a fourth message")
		steerGate.resolve()
		await expect
			.poll(() => requests.map((request) => request.text))
			.toEqual(["queue first", "queue second", "queue third"])
		expect(new Set(requests.map((request) => request.sessionId)).size).toBe(1)
		transcriptGate.resolve()
		await expect
			.poll(async () => {
				const response = await context.request.get(`${baseURL}/api/sessions/${requests[0].sessionId}/messages`)
				const body: unknown = await response.json()
				return JSON.stringify(body)
			})
			.toContain("queue third")
		expect(await composer.inputValue()).toBe("still writing a fourth message")
	} finally {
		firstGate.resolve()
		steerGate.resolve()
		transcriptGate.resolve()
		await page.unroute("**/api/chat**")
		await page.unroute("**/api/sessions/*/messages")
	}
})

it("retains a rejected message and later queued messages for retry without replacing the draft", async () => {
	let rejected = true
	const appendGate = gate()
	let attempts = 0
	await page.route("**/api/sessions/*/messages", async (route) => {
		if (route.request().method() === "POST") {
			attempts++
			if (rejected) {
				await appendGate.promise
				await route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } })
				return
			}
		}
		await route.continue()
	})
	const received: string[] = []
	await page.route("**/api/chat**", async (route) => {
		if (route.request().method() !== "POST") {
			await route.fulfill({ status: 204, body: "" })
			return
		}
		if (route.request().url().includes("/steer")) {
			await route.fulfill({ status: 404, json: { error: "No active run" } })
			return
		}
		received.push(JSON.stringify((route.request().postDataJSON() as ChatPayload).messages.slice(-1)[0].content))
		await route.fulfill({ status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" }, body: "" })
	})
	try {
		await page.goto(`${baseURL}/app/chat`)
		const composer = page.getByLabel("Message")
		for (const text of ["retry first", "retry second"]) {
			await composer.fill(text)
			await page.getByRole("button", { name: "Send", exact: true }).click()
		}
		await composer.fill("unfinished newer draft")
		appendGate.resolve()
		await page.getByRole("button", { name: "Retry", exact: true }).waitFor()
		expect(attempts).toBe(1)
		expect(received).toEqual([])
		expect(await composer.inputValue()).toBe("unfinished newer draft")
		rejected = false
		await page.getByRole("button", { name: "Retry", exact: true }).click()
		await expect.poll(() => received.length).toBe(2)
		expect(received[0]).toContain("retry first")
		expect(received[1]).toContain("retry second")
		expect(await composer.inputValue()).toBe("unfinished newer draft")
	} finally {
		appendGate.resolve()
		await page.unroute("**/api/chat**")
		await page.unroute("**/api/sessions/*/messages")
	}
})

it("creates only one conversation for multiple sends while session creation is pending", async () => {
	const createGate = gate()
	let creations = 0
	let created = false
	const targets: string[] = []
	await page.route("**/api/sessions", async (route) => {
		if (route.request().method() === "POST") {
			creations++
			await createGate.promise
			created = true
		}
		if (!created && route.request().method() === "GET") {
			await route.fulfill({ json: [] })
			return
		}
		await route.continue()
	})
	await page.route("**/api/chat**", async (route) => {
		if (route.request().method() !== "POST") {
			await route.fulfill({ status: 204, body: "" })
			return
		}
		if (route.request().url().includes("/steer")) {
			await route.fulfill({ status: 404, json: { error: "No active run" } })
			return
		}
		targets.push((route.request().postDataJSON() as ChatPayload).sessionId)
		await route.fulfill({ status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" }, body: "" })
	})
	try {
		await page.goto(`${baseURL}/app/chat`)
		const composer = page.getByLabel("Message")
		for (const text of ["new first", "new second", "new third"]) {
			await composer.fill(text)
			await page.getByRole("button", { name: "Send", exact: true }).click()
		}
		await expect.poll(() => creations).toBe(1)
		createGate.resolve()
		await expect.poll(() => targets.length).toBe(3)
		expect(creations).toBe(1)
		expect(new Set(targets).size).toBe(1)
	} finally {
		createGate.resolve()
		await page.unroute("**/api/sessions")
		await page.unroute("**/api/chat**")
	}
})

it("retries failed run startup without persisting the same user message twice", async () => {
	let fail = true
	let appends = 0
	let sessionId = ""
	await page.route("**/api/sessions/*/messages", async (route) => {
		if (route.request().method() === "POST") appends++
		await route.continue()
	})
	await page.route("**/api/chat**", async (route) => {
		if (route.request().method() !== "POST") {
			await route.fulfill({ status: 204, body: "" })
			return
		}
		sessionId = (route.request().postDataJSON() as ChatPayload).sessionId
		await route.fulfill(
			fail
				? { status: 503, json: { error: "Model unavailable" } }
				: { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8" }, body: "" },
		)
	})
	try {
		await page.goto(`${baseURL}/app/chat`)
		const composer = page.getByLabel("Message")
		await composer.fill("persisted startup retry")
		await page.getByRole("button", { name: "Send", exact: true }).click()
		await page.getByRole("button", { name: "Retry", exact: true }).waitFor()
		await composer.fill("new typing during retry")
		fail = false
		const response = page.waitForResponse(
			(response) => response.url().endsWith("/api/chat") && response.request().method() === "POST",
		)
		await page.getByRole("button", { name: "Retry", exact: true }).click()
		expect((await response).status()).toBe(200)
		expect(appends).toBe(1)
		const transcript: unknown = await (
			await context.request.get(`${baseURL}/api/sessions/${sessionId}/messages`)
		).json()
		expect(JSON.stringify(transcript).split("persisted startup retry").length - 1).toBe(1)
		expect(await composer.inputValue()).toBe("new typing during retry")
	} finally {
		await page.unroute("**/api/chat**")
		await page.unroute("**/api/sessions/*/messages")
	}
})

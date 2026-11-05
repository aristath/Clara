import { afterEach, expect, it, vi } from "vitest"
import { startPushDelivery, stopPushDelivery } from "./push"
import { notificationRuntime } from "./runtime"

const transport = vi.hoisted(() => ({ failures: 0 }))
vi.mock("../chat/conversation-engine.ts", async (original) => {
	const actual = await original<typeof import("../chat/conversation-engine.ts")>()
	const { GoTransportError } = await import("../core/go-engine")
	const query = Object.assign(<T>(request: Record<string, unknown>): T => {
		if (request.action === "push-runtime" && transport.failures > 0) {
			transport.failures--
			throw new GoTransportError("Native owner temporarily unavailable")
		}
		return actual.conversationQuery<T>(request)
	}, actual.conversationQuery)
	return { ...actual, conversationQuery: query }
})
afterEach(async () => {
	transport.failures = 0
	await stopPushDelivery()
})
it("starts once, stops, and can restart through the real native owner", async () => {
	startPushDelivery()
	startPushDelivery()
	expect(notificationRuntime<{ done: boolean }>("start").done).toBe(false)
	await stopPushDelivery()
	expect(notificationRuntime<{ done: boolean }>("stop").done).toBe(true)
	startPushDelivery()
	expect(notificationRuntime<{ done: boolean }>("start").done).toBe(false)
	await stopPushDelivery()
	expect(notificationRuntime<{ done: boolean }>("stop").done).toBe(true)
})
it("recovers startup transport loss and completes a stop requested during recovery", async () => {
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	try {
		transport.failures = 4
		startPushDelivery()
		await stopPushDelivery()
		expect(notificationRuntime<{ done: boolean }>("stop").done).toBe(true)
		expect(warning).toHaveBeenCalled()
	} finally {
		warning.mockRestore()
	}
})

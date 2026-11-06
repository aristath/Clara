import { afterEach, expect, it, vi } from "vitest"
import { startPushDelivery, stopPushDelivery } from "./lifecycle"
import { domainQueryAsync, domainTransport } from "../core/domain-client"
import { GoTransportError } from "../core/go-engine"

afterEach(async () => {
	await stopPushDelivery()
	vi.restoreAllMocks()
})
it("announces one start, drains, and can restart through the native owner", async () => {
	const calls = vi.spyOn(domainTransport, "async")
	startPushDelivery()
	startPushDelivery()
	await stopPushDelivery()
	expect(calls.mock.calls.filter(([q]) => q.domain === "notification-runtime" && q.command === "start")).toHaveLength(
		1,
	)
	expect(
		(await domainQueryAsync<{ done: boolean }>({ domain: "notification-runtime", command: "stop" })).result.done,
	).toBe(true)
	startPushDelivery()
	await stopPushDelivery()
	expect(calls.mock.calls.filter(([q]) => q.domain === "notification-runtime" && q.command === "start")).toHaveLength(
		2,
	)
})
it("preserves start-before-stop ordering through transport recovery", async () => {
	const original = domainTransport.async
	let failures = 4
	const commands: unknown[] = []
	vi.spyOn(domainTransport, "async").mockImplementation(async (request, signal) => {
		if (request.domain === "notification-runtime") {
			if (failures > 0) {
				failures--
				throw new GoTransportError("Native owner temporarily unavailable", true)
			}
			commands.push(request.command)
		}
		return original(request, signal)
	})
	startPushDelivery()
	await stopPushDelivery()
	expect(failures).toBe(0)
	expect(commands).toEqual(["start", "stop"])
})

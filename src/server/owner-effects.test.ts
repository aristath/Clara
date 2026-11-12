import { afterEach, expect, it, vi } from "vitest"
const effects = vi.hoisted(() => ({
	seed: vi.fn(),
}))
vi.mock("$lib/server/core/identity", () => ({ seedSoul: effects.seed }))
import { ownerEffect } from "./owner-effects"
import { executionEffectAsync } from "$lib/server/core/execution-client"
import { domainObservations } from "$lib/server/core/domain-client"
import { randomUUID } from "node:crypto"

afterEach(() => vi.restoreAllMocks())

it.each([NaN, Infinity, -Infinity, -0])(
	"retains special number %s without interpreting user metadata",
	async (offset) => {
		const callId = randomUUID()
		const args = { offset, numbers: [{ value: "Infinity", path: ["literal"] }] }
		try {
			const reply = await executionEffectAsync<{ active: { callId: string; args: unknown }[] }>(
				"domainObservations",
				{ pending: { callId, args } },
			)
			expect(reply.active.find((row) => row.callId === callId)?.args).toEqual(args)
		} finally {
			domainObservations({ settled: callId })
		}
	},
)

it("preserves deferred identity initialization without holding login open", async () => {
	let complete!: () => void
	effects.seed.mockImplementationOnce((_user: string, deferred: () => void) => {
		deferred()
		return new Promise<void>((resolve) => {
			complete = resolve
		})
	})
	const response = await ownerEffect(
		new Request("http://private/_clara/effects", {
			method: "POST",
			body: JSON.stringify({ action: "seedSoul", userId: "user-1", args: { deferredOK: true } }),
		}),
	)
	expect(response.status).toBe(200)
	expect(await response.json()).toEqual({ value: null })
	expect(effects.seed).toHaveBeenCalledWith("user-1", expect.any(Function))
	complete()
})
it.each([false, true])("handles identity rejection after deferral: %s", async (deferredFirst) => {
	let reject!: (error: Error) => void
	effects.seed.mockImplementationOnce((_user: string, deferred: () => void) => {
		if (deferredFirst) deferred()
		return new Promise<void>((_resolve, fail) => {
			reject = fail
		})
	})
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	const pending = ownerEffect(
		new Request("http://private/_clara/effects", {
			method: "POST",
			body: JSON.stringify({ action: "seedSoul", userId: "user-1", args: { deferredOK: true } }),
		}),
	)
	await vi.waitFor(() => expect(reject).toBeTypeOf("function"))
	if (deferredFirst) expect((await pending).status).toBe(200)
	reject(new Error("seed needs repair"))
	expect((await pending).status).toBe(200)
	await vi.waitFor(() => expect(warning).toHaveBeenCalledWith("SOUL initialization deferred:", "seed needs repair"))
})
it("does not dispatch arbitrary actions", async () => {
	const response = await ownerEffect(
		new Request("http://private/_clara/effects", {
			method: "POST",
			body: JSON.stringify({ action: "constructor", userId: "user-1", args: {} }),
		}),
	)
	expect(response.status).toBe(404)
})

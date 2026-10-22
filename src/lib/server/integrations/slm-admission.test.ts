import { expect, it } from "vitest"
import { acquireSlm } from "./slm-admission"
it("serializes inference, prioritizes foreground compaction at boundaries, and releases once", async () => {
	const first = await acquireSlm(true)
	const order: string[] = []
	const background = acquireSlm(true).then((release) => {
		order.push("inner")
		release()
	})
	const foreground = acquireSlm(false).then((release) => {
		order.push("compaction")
		release()
	})
	await Promise.resolve()
	expect(order).toEqual([])
	first()
	first()
	await Promise.all([background, foreground])
	expect(order).toEqual(["compaction", "inner"])
})
it("removes cancelled waiters without aborting active inference or blocking the next request", async () => {
	const release = await acquireSlm(true)
	const abort = new AbortController()
	const waiting = acquireSlm(true, abort.signal)
	const rejected = expect(waiting).rejects.toThrow("cancelled")
	abort.abort(new Error("cancelled"))
	await rejected
	release()
	const next = await acquireSlm(false)
	next()
	expect(() => acquireSlm(true, abort.signal)).toThrow("cancelled")
})

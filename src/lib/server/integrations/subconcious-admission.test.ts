import { expect, it } from "vitest"
import { acquireSubconcious } from "./subconcious-admission"
it("serializes inference, prioritizes foreground compaction at boundaries, and releases once", async () => {
	const first = await acquireSubconcious(true)
	const order: string[] = []
	const background = acquireSubconcious(true).then((release) => {
		order.push("inner")
		release()
	})
	const foreground = acquireSubconcious(false).then((release) => {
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
	const release = await acquireSubconcious(true)
	const abort = new AbortController()
	const waiting = acquireSubconcious(true, abort.signal)
	const rejected = expect(waiting).rejects.toThrow("cancelled")
	abort.abort(new Error("cancelled"))
	await rejected
	release()
	const next = await acquireSubconcious(false)
	next()
	expect(() => acquireSubconcious(true, abort.signal)).toThrow("cancelled")
})

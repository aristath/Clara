import { expect, it, vi } from "vitest"
import { deleteMediaSelection, mediaDeleteTargets, type MediaDeleteTarget } from "./bulk-delete.js"

it("retains healthy unique targets and reports damage without mutating the source", () => {
	const source = [["one", "First"], null, ["", "Invalid"], ["one", "Duplicate"], ["two", ""]]
	expect(mediaDeleteTargets(source)).toEqual({
		targets: [
			["one", "First"],
			["two", "two"],
		],
		damaged: true,
	})
	expect(source[0]).toEqual(["one", "First"])
	expect(mediaDeleteTargets({})).toEqual({ targets: [], damaged: true })
})
it("continues after partial failures and counts numeric or string 404 as authoritative absence", async () => {
	const remove = vi
			.fn()
			.mockResolvedValueOnce({})
			.mockRejectedValueOnce({ status: "404" })
			.mockRejectedValueOnce(Error("Unavailable")),
		progress = vi.fn()
	expect(
		await deleteMediaSelection(
			[
				["one", "First"],
				["gone", "Gone"],
				["bad", "Failed"],
			],
			remove,
			progress,
		),
	).toEqual({ deleted: 2, total: 3, failures: [{ id: "bad", name: "Failed", error: "Unavailable" }] })
	expect(progress.mock.calls).toEqual([
		[1, "one", true],
		[2, "gone", true],
		[3, "bad", false],
	])
})
it("snapshots names and targets before the first asynchronous effect", async () => {
	const files: MediaDeleteTarget[] = [
			["one", "First"],
			["two", "Second"],
		],
		release = Promise.withResolvers<void>(),
		remove = vi.fn(async (id: string) => {
			if (id === "one") await release.promise
			else throw Error("Retry")
		})
	const work = deleteMediaSelection(files, remove, vi.fn())
	files.splice(1, 1, ["other", "Unrelated"])
	release.resolve()
	expect((await work).failures).toEqual([{ id: "two", name: "Second", error: "Retry" }])
	expect(remove.mock.calls).toEqual([["one"], ["two"]])
})
it("stops dispatching on interruption, preserving every remaining original target", async () => {
	const controller = new AbortController(),
		remove = vi.fn(() => {
			controller.abort()
			return Promise.resolve()
		}),
		progress = vi.fn()
	const result = await deleteMediaSelection(
		[
			["one", "First"],
			["two", "Second"],
			["three", "Third"],
		],
		remove,
		progress,
		controller.signal,
	)
	expect(result.deleted).toBe(1)
	expect(result.failures.map((item) => item.id)).toEqual(["two", "three"])
	expect(remove).toHaveBeenCalledTimes(1)
	expect(progress).toHaveBeenCalledWith(1, "one", true)
})

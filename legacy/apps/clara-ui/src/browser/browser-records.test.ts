import { expect, it, vi } from "vitest"
import { preserveBrowserRecord, recoverBrowserRecord } from "./browser-records.js"

it("keeps an unread source blocked even when its storage accepts writes", () => {
	const storage = { setItem: vi.fn() }
	expect(preserveBrowserRecord("draft", undefined, storage)).toBe(false)
	expect(storage.setItem).not.toHaveBeenCalled()
	expect(preserveBrowserRecord("draft", null, storage)).toBe(true)
	expect(storage.setItem).not.toHaveBeenCalled()
})
it("copies the exact original under unique recovery keys before permitting replacement", () => {
	const storage = { setItem: vi.fn() },
		raw = '{"unreadable": [1, "original"]}\u0000'
	expect(preserveBrowserRecord("draft", raw, storage)).toBe(true)
	expect(preserveBrowserRecord("draft", raw, storage)).toBe(true)
	const [[first, one], [second, two]] = storage.setItem.mock.calls
	expect(first).toMatch(/^draft:recovery:/)
	expect(second).toMatch(/^draft:recovery:/)
	expect(first).not.toBe(second)
	expect(one).toBe(raw)
	expect(two).toBe(raw)
})
it("blocks replacement if the recovery copy cannot be retained", () => {
	const storage = {
		setItem: vi.fn(() => {
			throw Error("Quota")
		}),
	}
	expect(preserveBrowserRecord("draft", "pending work", storage)).toBe(false)
})

it("recovers journaling only after storage can read and retain its original", () => {
	const storage = {
		getItem: vi
			.fn<() => string | null>()
			.mockImplementationOnce(() => {
				throw Error("Unavailable")
			})
			.mockReturnValue("older work"),
		setItem: vi.fn(),
	}
	expect(recoverBrowserRecord("draft", storage)).toBe(false)
	expect(storage.setItem).not.toHaveBeenCalled()
	expect(recoverBrowserRecord("draft", storage)).toBe(true)
	expect(storage.setItem).toHaveBeenCalledWith(expect.stringMatching(/^draft:recovery:/), "older work")
	storage.setItem.mockImplementation(() => {
		throw Error("Quota")
	})
	expect(recoverBrowserRecord("draft", storage)).toBe(false)
})

import { afterEach, expect, it, vi } from "vitest"
import { readStoredActiveSessionId } from "./session-storage"
afterEach(() => vi.unstubAllGlobals())
it("consumes a public conversation deep link without losing other URL state", () => {
	const storage = { getItem: vi.fn(() => "old"), setItem: vi.fn() },
		history = { state: { a: 1 }, replaceState: vi.fn() }
	vi.stubGlobal("window", {
		location: { href: "http://clara/app/chat?session=chosen-id&other=value#last" },
		localStorage: storage,
		history,
	})
	expect(readStoredActiveSessionId()).toBe("chosen-id")
	expect(storage.setItem).toHaveBeenCalledWith("clara.activeSessionId", "chosen-id")
	expect(String(history.replaceState.mock.calls[0][2])).toBe("http://clara/app/chat?other=value#last")
})
it("does not reinterpret a non-chat query as an active conversation", () => {
	vi.stubGlobal("window", {
		location: { href: "http://clara/app/media?session=other" },
		localStorage: { getItem: () => "stored" },
	})
	expect(readStoredActiveSessionId()).toBe("stored")
})

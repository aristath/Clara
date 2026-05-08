import { describe, expect, it, vi } from "vitest"

const browserOpenMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/integrations/browser", () => ({
	browserOpen: browserOpenMock,
}))

const route = await import("./+server")

function request(body: unknown): Request {
	return new Request("http://test/api/browser/open", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	})
}

describe("browser open API", () => {
	it("rejects non-string URLs before opening the browser", async () => {
		await expect(route.POST({
			locals: { userId: "user-1" },
			request: request({ url: { href: "https://example.com" } }),
		} as Parameters<typeof route.POST>[0])).rejects.toMatchObject({ status: 400 })

		expect(browserOpenMock).not.toHaveBeenCalled()
	})
})

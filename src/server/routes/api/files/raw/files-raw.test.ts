import { Readable } from "node:stream"
import { beforeEach, describe, expect, it, vi } from "vitest"

const openWorkspaceReadStreamMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/files/workspace", () => ({
	openWorkspaceReadStream: openWorkspaceReadStreamMock,
}))

const route = await import("./route")

beforeEach(() => {
	openWorkspaceReadStreamMock.mockReset()
	openWorkspaceReadStreamMock.mockResolvedValue({
		stream: Readable.from([Buffer.from("hello raw\n")]),
		sizeBytes: 10,
		mimeType: "text/plain; charset=utf-8",
		filename: "note.txt",
	})
})

describe("raw files API", () => {
	it("returns a consumable web response body", async () => {
		const response = await route.GET({
			locals: { userId: "user-1" },
			url: new URL("http://test/api/files/raw?path=note.txt"),
		} as unknown as Parameters<typeof route.GET>[0])

		expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8")
		await expect(response.text()).resolves.toBe("hello raw\n")
	})
})

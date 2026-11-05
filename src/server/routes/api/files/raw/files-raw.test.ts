import { Readable } from "node:stream"
import { beforeEach, describe, expect, it, vi } from "vitest"

const openWorkspaceReadStreamMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/files/workspace", () => ({
	openWorkspaceReadStream: openWorkspaceReadStreamMock,
}))

vi.mock("$lib/server/core/users", () => ({ currentUserId: () => "user-1" }))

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

it("rejects stale profile image/raw links before opening a file", async () => {
	await expect(
		route.GET({
			url: new URL("http://test/api/files/raw?path=note.txt&expectedUserId=user-2"),
		} as unknown as Parameters<typeof route.GET>[0]),
	).rejects.toMatchObject({ status: 409 })
	expect(openWorkspaceReadStreamMock).not.toHaveBeenCalled()
	const response = await route.GET({
		url: new URL("http://test/api/files/raw?path=note.txt&expectedUserId=user-1"),
	} as unknown as Parameters<typeof route.GET>[0])
	await expect(response.text()).resolves.toBe("hello raw\n")
})

it("serves Unicode filenames without corrupting the response or injecting headers", async () => {
	const filename = "περίγραμμα 🍝'\"\r\n.bin"
	openWorkspaceReadStreamMock.mockResolvedValue({
		stream: Readable.from([Buffer.from("raw bytes")]),
		sizeBytes: 9,
		mimeType: "application/octet-stream",
		filename,
	})
	const response = await route.GET({
		url: new URL("http://test/api/files/raw?path=unicode.bin"),
	} as unknown as Parameters<typeof route.GET>[0])
	expect(response.status).toBe(200)
	await expect(response.text()).resolves.toBe("raw bytes")
	const disposition = response.headers.get("content-disposition")!
	expect(disposition).not.toMatch(/[\r\n]/)
	expect(decodeURIComponent(disposition.split("filename*=UTF-8''")[1])).toBe(filename)
})

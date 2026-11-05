import { Readable } from "node:stream"
import { beforeEach, describe, expect, it, vi } from "vitest"

const openWorkspaceReadStreamMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/files/workspace", () => ({
	openWorkspaceReadStream: openWorkspaceReadStreamMock,
}))

const route = await import("./route")

beforeEach(() => {
	openWorkspaceReadStreamMock.mockReset().mockResolvedValue({
		stream: Readable.from([Buffer.from("video")]),
		sizeBytes: 5,
		mimeType: "video/mp4",
		filename: "clip.mp4",
	})
})

describe("internal chat media API", () => {
	it("streams video bytes for the local inference server", async () => {
		const response = await route.GET({
			locals: { userId: "user-1" },
			url: new URL("http://test/api/chat/media?path=Incoming/Web/id/clip.mp4"),
			request: new Request("http://test/api/chat/media?path=Incoming/Web/id/clip.mp4"),
		} as unknown as Parameters<typeof route.GET>[0])

		expect(response.headers.get("content-type")).toBe("video/mp4")
		await expect(response.text()).resolves.toBe("video")
	})

	it("streams GIF bytes through the temporal visual input path", async () => {
		openWorkspaceReadStreamMock.mockResolvedValue({
			stream: Readable.from([Buffer.from("gif")]),
			sizeBytes: 3,
			mimeType: "image/gif",
			filename: "animation.gif",
		})
		const response = await route.GET({
			locals: { userId: "user-1" },
			url: new URL("http://test/api/chat/media?path=Incoming/Web/id/animation.gif"),
			request: new Request("http://test/api/chat/media?path=Incoming/Web/id/animation.gif"),
		} as unknown as Parameters<typeof route.GET>[0])

		expect(response.headers.get("content-type")).toBe("image/gif")
		await expect(response.text()).resolves.toBe("gif")
	})

	it("does not expose non-video workspace files", async () => {
		openWorkspaceReadStreamMock.mockResolvedValue({
			stream: Readable.from([Buffer.from("secret")]),
			sizeBytes: 6,
			mimeType: "text/plain; charset=utf-8",
			filename: "secret.txt",
		})
		await expect(
			route.GET({
				locals: { userId: "user-1" },
				url: new URL("http://test/api/chat/media?path=secret.txt"),
				request: new Request("http://test/api/chat/media?path=secret.txt"),
			} as unknown as Parameters<typeof route.GET>[0]),
		).rejects.toMatchObject({ status: 415 })
	})
})

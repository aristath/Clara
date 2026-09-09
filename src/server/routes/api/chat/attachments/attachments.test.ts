import { beforeEach, describe, expect, it, vi } from "vitest"

const saveUploadedAssetMock = vi.hoisted(() => vi.fn())
const createWorkspaceStreamFileMock = vi.hoisted(() =>
	vi.fn(async (_path: string, content: AsyncIterable<Uint8Array>) => {
		for await (const _chunk of content) {
			// Consume the route's bounded stream exactly as workspace storage does.
		}
	}),
)
const deleteWorkspacePathMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/chat/assets", () => ({
	saveUploadedAsset: saveUploadedAssetMock,
	UnsupportedImageFormatError: class UnsupportedImageFormatError extends Error {
		status = 415
	},
}))

vi.mock("$lib/server/files/workspace", () => ({
	createWorkspaceStreamFile: createWorkspaceStreamFileMock,
	deleteWorkspacePath: deleteWorkspacePathMock,
	mimeTypeFor: (filename: string) => (filename.toLowerCase().endsWith(".gif") ? "image/gif" : "image/png"),
}))

const route = await import("./route")

beforeEach(() => {
	saveUploadedAssetMock.mockReset()
	createWorkspaceStreamFileMock.mockClear()
	deleteWorkspacePathMock.mockReset()
})

describe("chat attachment upload API", () => {
	it("stores GIFs as temporal external context instead of still-image assets", async () => {
		const request = new Request("http://test/api/chat/attachments", {
			method: "POST",
			headers: { "content-type": "image/gif", "x-clara-filename": "animation.gif" },
			body: new Uint8Array(Buffer.from("GIF89a-animation")),
		})
		const response = await route.POST({ request } as unknown as Parameters<typeof route.POST>[0])
		const part = (await response.json()) as {
			type: string
			source: string
			label: string
			mimeType: string
			sizeBytes: number
			uri: string
		}

		expect(response.status).toBe(201)
		expect(saveUploadedAssetMock).not.toHaveBeenCalled()
		expect(createWorkspaceStreamFileMock).toHaveBeenCalledOnce()
		expect(part).toMatchObject({
			type: "external_context",
			source: "web_upload",
			label: "animation.gif",
			mimeType: "image/gif",
			sizeBytes: 16,
		})
		expect(part.uri).toMatch(/^@\/Incoming\/Web\/[^/]+\/animation\.gif$/)
	})
})

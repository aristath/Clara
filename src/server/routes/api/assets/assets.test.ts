import { describe, expect, it, vi, beforeEach } from "vitest"

const listAssetsMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/chat/assets", () => ({
	listAssets: listAssetsMock,
	saveUploadedAsset: vi.fn(),
	UnsupportedImageFormatError: class UnsupportedImageFormatError extends Error {
		status = 400
	},
}))

const route = await import("./route")

beforeEach(() => {
	listAssetsMock.mockReset()
	listAssetsMock.mockReturnValue([])
})

describe("assets API", () => {
	it("rejects invalid list limits before listing assets", async () => {
		await expect(
			route.GET({
				url: new URL("http://test/api/assets?limit=nope"),
			} as unknown as Parameters<typeof route.GET>[0]),
		).rejects.toMatchObject({ status: 400 })

		expect(listAssetsMock).not.toHaveBeenCalled()
	})
})

import { describe, expect, it, vi, beforeEach } from "vitest"

const listAssetsMock = vi.hoisted(() => vi.fn())
const uploadMock = vi.hoisted(() => vi.fn())
const saveBufferMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/chat/assets", async (original) => ({
	...(await original<typeof import("$lib/server/chat/assets")>()),
	listAssets: listAssetsMock,
	saveUploadedAsset: uploadMock,
	saveAssetBuffer: saveBufferMock,
	UnsupportedImageFormatError: class UnsupportedImageFormatError extends Error {
		status = 400
	},
}))

const route = await import("./route")

beforeEach(() => {
	listAssetsMock.mockReset()
	listAssetsMock.mockReturnValue([])
	uploadMock.mockReset()
	saveBufferMock.mockReset()
})

describe("assets API", () => {
	it("stores document bytes with the inferred MIME type and upload origin", async () => {
		const asset = { id: "notes", filename: "notes.txt", mimeType: "text/plain" }
		saveBufferMock.mockResolvedValue(asset)
		const form = new FormData()
		form.set("file", new File(["notes"], "notes.txt", { type: "application/octet-stream" }))
		form.set("source", "generated")
		const response = await route.POST({
			request: new Request("http://test/api/assets", { method: "POST", body: form }),
		} as Parameters<typeof route.POST>[0])
		expect(response.status).toBe(201)
		expect(await response.json()).toEqual(asset)
		expect(saveBufferMock).toHaveBeenCalledWith(Buffer.from("notes"), {
			filename: "notes.txt",
			mimeType: "text/plain; charset=utf-8",
			source: "upload",
		})
		expect(uploadMock).not.toHaveBeenCalled()
	})
	it("keeps image normalization for image uploads even when the browser omits their MIME type", async () => {
		uploadMock.mockResolvedValue({ id: "photo" })
		const form = new FormData()
		form.set("file", new File(["image"], "photo.png"))
		await route.POST({
			request: new Request("http://test/api/assets", { method: "POST", body: form }),
		} as Parameters<typeof route.POST>[0])
		expect(uploadMock).toHaveBeenCalledOnce()
		expect(saveBufferMock).not.toHaveBeenCalled()
	})
	it("rejects invalid list limits before listing assets", async () => {
		await expect(
			route.GET({
				url: new URL("http://test/api/assets?limit=nope"),
			} as unknown as Parameters<typeof route.GET>[0]),
		).rejects.toMatchObject({ status: 400 })

		expect(listAssetsMock).not.toHaveBeenCalled()
	})
})

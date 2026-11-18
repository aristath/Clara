import { expect, it, vi } from "vitest"
import type { Asset } from "../../browser/index.js"
import { findUploadedMedia } from "./upload-recovery.js"
const file = new File(["hello"], "saved.png", { type: "image/png" })
const asset = (id: string, extra: Partial<Asset> = {}) =>
	({ id, filename: file.name, sizeBytes: file.size, source: "upload", url: `/api/assets/${id}`, ...extra }) as Asset
it("continues past unavailable and mismatched candidates to confirm complete original bytes", async () => {
	const items = [asset("broken"), asset("wrong"), asset("saved")]
	const client = { media: { list: vi.fn().mockResolvedValue({ items }) } } as unknown as Parameters<
		typeof findUploadedMedia
	>[0]
	const fetcher = vi
		.fn<typeof fetch>()
		.mockRejectedValueOnce(Error("unavailable"))
		.mockResolvedValueOnce(new Response("other"))
		.mockResolvedValueOnce(new Response("hello"))
	expect(await findUploadedMedia(client, fetcher, file)).toEqual(items[2])
	expect(client.media.list).toHaveBeenCalledWith({ source: "uploaded", search: "saved.png", limit: 100 })
})
it("does not confirm unavailable reads or same-named transformed content", async () => {
	const client = {
		media: { list: vi.fn().mockResolvedValue({ items: [asset("transformed")] }) },
	} as unknown as Parameters<typeof findUploadedMedia>[0]
	expect(
		await findUploadedMedia(client, vi.fn<typeof fetch>().mockResolvedValue(new Response("abcde")), file),
	).toBeNull()
	vi.mocked(client.media.list).mockRejectedValue(Error("list unavailable"))
	expect(await findUploadedMedia(client, fetch, file)).toBeNull()
})
it("skips unrelated names, sizes and breathing records without reading their bytes", async () => {
	const client = {
		media: {
			list: vi.fn().mockResolvedValue({
				items: [
					asset("other-name", { filename: "else.png" }),
					asset("other-size", { sizeBytes: 9 }),
					asset("breathing", { source: "breathing" }),
				],
			}),
		},
	} as unknown as Parameters<typeof findUploadedMedia>[0]
	const fetcher = vi.fn<typeof fetch>()
	expect(await findUploadedMedia(client, fetcher, file)).toBeNull()
	expect(fetcher).not.toHaveBeenCalled()
})

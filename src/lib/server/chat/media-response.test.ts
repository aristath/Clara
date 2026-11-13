import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, beforeEach, expect, it } from "vitest"
import type { Asset } from "../../../../apps/clara-ui/src/browser/index.js"
import { mediaResponse } from "./media-response"

let dir: string, path: string
const asset: Asset = {
	id: "clip",
	filename: 'Δοκιμή "clip".mp4',
	mimeType: "video/mp4",
	sizeBytes: 10,
	url: "/api/assets/clip",
}
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "clara-media-response-"))
	path = join(dir, "video")
	await writeFile(path, "0123456789")
})
afterEach(async () => {
	await rm(dir, { recursive: true, force: true })
})

it.each([
	[undefined, 200, "0123456789"],
	["bytes=2-5", 206, "2345"],
	["bytes=7-", 206, "789"],
	["bytes=-3", 206, "789"],
	["bytes=8-999", 206, "89"],
	["bytes=-999", 206, "0123456789"],
	["bytes=10-", 416, ""],
	["bytes=4-2", 416, ""],
	["bytes=-0", 416, ""],
	["bytes=0-1,4-5", 416, ""],
	["malformed", 416, ""],
])("serves %s with bounded streaming", async (range, status, body) => {
	const request = new Request("http://test/clip", { headers: range ? { Range: range } : {} })
	const response = await mediaResponse(asset, path, request)
	expect(response.status).toBe(status)
	expect(await response.text()).toBe(body)
	expect(response.headers.get("cache-control")).toBe("private, no-store")
	if (status === 416) expect(response.headers.get("content-range")).toBe("bytes */10")
})
it("downloads active documents and encodes filenames without header injection", async () => {
	const response = await mediaResponse({ ...asset, mimeType: "text/html" }, path, new Request("http://test/file"))
	expect(response.headers.get("content-disposition")).toBe(
		`attachment; filename*=UTF-8''${encodeURIComponent(asset.filename)}`,
	)
	expect(response.headers.get("x-content-type-options")).toBe("nosniff")
	await response.text()
})
it("serves empty files and reports missing bytes as 404", async () => {
	await writeFile(path, "")
	const response = await mediaResponse(asset, path, new Request("http://test/file"))
	expect(response.headers.get("content-length")).toBe("0")
	expect(await response.text()).toBe("")
	await rm(path)
	await expect(mediaResponse(asset, path, new Request("http://test/file"))).rejects.toMatchObject({ status: 404 })
})

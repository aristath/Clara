import { createHash, randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ExternalContextPart, ImagePart } from "@clara/shared"
import type { HttpBindings } from "@hono/node-server"
import { getAsset, getAssetLocalPath, listAssets } from "$lib/server/chat/assets"
import { mediaCatalog } from "$lib/server/chat/media-catalog"
import { toWireMessages } from "$lib/server/chat/messages"
import { CLARA_DIR } from "$lib/server/core/paths"
import { runWithUserContext, userDataDir } from "$lib/server/core/users"
import { inspectWorkspaceFile } from "$lib/server/files/workspace"
import { nativeMediaHTTP } from "../../../../media-http-test-support"
const POST = ({ request }: { request: Request }) => nativeMediaHTTP(request)
const readMedia = ({ request }: { request: Request }) => nativeMediaHTTP(request, true)
import { createRequestCookies } from "../../../../cookies"
import { withLocalServiceRequestMarker, PROXY_IDENTITY_HEADER } from "../../../../local-service-request"

vi.mock("$lib/server/core/runtime-config", async (original) => {
	const runtime = await original<typeof import("$lib/server/core/runtime-config")>()
	return {
		default: {
			...runtime.default,
			media: { ...runtime.default.media, ffmpeg: "/usr/bin/ffmpeg", ffprobe: "/usr/bin/ffprobe" },
		},
	}
})

let user: string
const asUser = <T>(fn: () => T) => runWithUserContext(user, fn)

function request(filename: string, mimeType: string, chunks: Uint8Array[], extraHeaders = {}) {
	return new Request("http://test/api/chat/attachments", {
		method: "POST",
		headers: { "content-type": mimeType, "x-clara-filename": encodeURIComponent(filename), ...extraHeaders },
		body: new ReadableStream({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(chunk)
				controller.close()
			},
		}),
		duplex: "half",
	} as RequestInit)
}
beforeEach(() => {
	user = `upload-${randomUUID()}`
})

describe("chat attachment upload API", () => {
	it.each([
		["animation.gif", "image/gif"],
		["report.pdf", "application/pdf"],
		["clip.mp4", "video/mp4"],
		["recording.m4a", "audio/mp4"],
		["notes.txt", "text/plain; charset=utf-8"],
		["data.bin", "application/octet-stream"],
	])("stores %s as a private, catalogued asset without changing its bytes", async (filename, mimeType) => {
		const chunks = [Buffer.from("first chunk"), Buffer.from("second chunk")]
		const bytes = Buffer.concat(chunks)
		const response = await asUser(() => POST({ request: request(filename, mimeType, chunks) }))
		const part = (await response.json()) as ExternalContextPart & { uri: string }
		expect(response.status).toBe(201)
		expect(part).toMatchObject({
			type: "external_context",
			source: "web_upload",
			label: filename,
			mimeType,
			sizeBytes: bytes.length,
			untrusted: true,
		})
		const [asset] = asUser(() => listAssets())
		expect(asset).toMatchObject({ filename, mimeType, sizeBytes: bytes.length, source: "upload" })
		const path = asUser(() => getAssetLocalPath(asset.id))
		expect(path).toContain(join("users", user, "assets"))
		expect(part.uri).toBe(`@/users/${user}/assets/${path.split("/").at(-1)}`)
		expect(await readFile(path)).toEqual(bytes)
		expect(asUser(() => mediaCatalog().get(asset.id)?.sha256)).toBe(
			createHash("sha256").update(bytes).digest("hex"),
		)
		expect(
			JSON.parse(await readFile(join(userDataDir(user), "assets", `${asset.id}.meta.json`), "utf8")),
		).toMatchObject({ id: asset.id, filename, sizeBytes: bytes.length })
		expect(runWithUserContext("other-profile", () => getAsset(asset.id))).toBeNull()
		await expect(runWithUserContext("other-profile", () => inspectWorkspaceFile(part.uri))).rejects.toThrow()
		expect(existsSync(join(CLARA_DIR, "Incoming"))).toBe(false)
	})
	it("keeps normal image uploads in the same user asset store", async () => {
		const png = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
			"base64",
		)
		const response = await asUser(() => POST({ request: request("photo.png", "image/png", [png]) }))
		const part = (await response.json()) as ImagePart
		expect(part.type).toBe("image")
		expect(asUser(() => getAsset(part.assetId))).toMatchObject({ filename: "photo.png", mimeType: "image/png" })
		expect(await readFile(asUser(() => getAssetLocalPath(part.assetId)))).toEqual(png)
	})
	it.each(["image/png", "application/octet-stream"])(
		"preserves UTF-16 labels and the native filename boundary for %s",
		async (mime) => {
			const filename = "a".repeat(239) + "😀"
			const response = await asUser(() => POST({ request: request(filename, mime, [Buffer.from("bytes")]) }))
			expect(response.status).toBe(201)
			const part = (await response.json()) as { filename?: string; label?: string }
			const [asset] = asUser(() => listAssets())
			expect(asset.filename).toBe("a".repeat(239) + "�")
			if (mime === "image/png") expect(part.filename).toBe(asset.filename)
			else expect(part.label).toBe(filename.slice(0, 240))
		},
	)
	it.each(["attachment", "multipart"] as const)(
		"normalizes a %s upload through the retained codec and the same native owner",
		async (mode) => {
			const bytes = await readFile("packages/media/testdata/processing/source.avif")
			let upload = request("photo.avif", "image/avif", [bytes])
			if (mode === "multipart") {
				const form = new FormData()
				form.set("file", new File([bytes], "photo.avif", { type: "image/avif" }))
				form.set("source", "camera")
				upload = new Request("http://test/api/assets", { method: "POST", body: form })
			}
			const response = await asUser(() => nativeMediaHTTP(upload))
			expect(response.status).toBe(201)
			const saved = (await response.json()) as {
				id?: string
				assetId?: string
				mimeType: string
				filename: string
			}
			const id = saved.assetId ?? saved.id!
			expect(saved).toMatchObject({ mimeType: "image/png", filename: "photo.png" })
			const asset = asUser(() => getAsset(id))!
			expect(asset).toMatchObject({ id, source: mode === "multipart" ? "camera" : "upload" })
			const normalized = await readFile(asUser(() => getAssetLocalPath(id)))
			expect(normalized.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
			expect(asset.sizeBytes).toBe(normalized.length)
			expect(asUser(() => mediaCatalog().get(id)?.sha256)).toBe(
				createHash("sha256").update(normalized).digest("hex"),
			)
			expect(asUser(() => listAssets()).map((item) => item.id)).toEqual([id])
		},
	)
	it.each([
		["animation.gif", "image/gif"],
		["clip.mp4", "video/mp4"],
	])("keeps %s readable through the temporal media endpoint", async (filename, mimeType) => {
		const bytes = Buffer.from("unaltered temporal media")
		const upload = await asUser(() => POST({ request: request(filename, mimeType, [bytes]) }))
		const part = (await upload.json()) as ExternalContextPart & { uri: string }
		const response = await asUser(() =>
			readMedia({
				url: new URL(`http://test/api/chat/media?path=${encodeURIComponent(part.uri)}`),
				request: new Request(`http://test/api/chat/media?path=${encodeURIComponent(part.uri)}`),
			} as never),
		)
		expect(response.headers.get("content-type")).toBe(mimeType)
		expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes)
	})
	it("lets local inference fetch a non-default profile's private video without exposing it to other users", async () => {
		const bytes = Buffer.from("private video")
		const upload = await asUser(() => POST({ request: request("clip.mp4", "video/mp4", [bytes]) }))
		const part = (await upload.json()) as ExternalContextPart & { uri: string }
		const [message] = await asUser(() => toWireMessages({ role: "user", content: { version: 3, parts: [part] } }))
		if (!Array.isArray(message.content)) throw new Error("Expected native video input")
		const video = message.content.find((p) => "video_url" in p) as unknown as { video_url: { url: string } }
		const url = new URL(video.video_url.url)
		expect(url.searchParams.get("user")).toBe(user)
		const local = withLocalServiceRequestMarker(
			new Request(url, {
				headers: {
					[PROXY_IDENTITY_HEADER]: JSON.stringify({
						userId: "inference-default",
						authenticatedUserId: "",
						serviceAuthenticated: true,
						localService: true,
					}),
				},
			}),
			{ incoming: { socket: { remoteAddress: "127.0.0.1" } } } as unknown as HttpBindings,
			true,
		)
		const response = await runWithUserContext("inference-default", () =>
			readMedia({ url, request: local, cookies: createRequestCookies(null) } as never),
		)
		expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes)
		const remote = withLocalServiceRequestMarker(
			new Request(url, { headers: { "x-clara-local-service-request": "1" } }),
			{
				incoming: { socket: { remoteAddress: "192.168.1.22" } },
			} as unknown as HttpBindings,
		)
		await expect(
			runWithUserContext("other-profile", () =>
				readMedia({ url, request: remote, cookies: createRequestCookies(null) } as never),
			),
		).rejects.toMatchObject({ status: 403 })
		const browser = withLocalServiceRequestMarker(
			new Request(url, {
				headers: {
					[PROXY_IDENTITY_HEADER]: JSON.stringify({
						userId: "other-profile",
						authenticatedUserId: "other-profile",
						serviceAuthenticated: false,
						localService: true,
					}),
					cookie: "clara_user=other-profile",
				},
			}),
			{} as HttpBindings,
			true,
		)
		await expect(
			runWithUserContext("other-profile", () =>
				readMedia({
					url,
					request: browser,
					cookies: createRequestCookies("clara_user=other-profile"),
				} as never),
			),
		).rejects.toMatchObject({ status: 403 })
	})
	it("rejects advertised oversized uploads before creating an asset", async () => {
		await expect(
			asUser(() =>
				POST({
					request: request("report.pdf", "application/pdf", [], {
						"content-length": String(513 * 1024 * 1024),
					}),
				}),
			),
		).rejects.toMatchObject({ status: 413 })
		expect(asUser(() => listAssets())).toEqual([])
	})
})

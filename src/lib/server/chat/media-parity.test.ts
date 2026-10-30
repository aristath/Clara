import { afterEach, expect, it, vi } from "vitest"
import {
	chmodSync,
	mkdirSync,
	writeFileSync,
	rmSync,
	symlinkSync,
	readdirSync,
	readlinkSync,
	readFileSync,
} from "node:fs"
import { join } from "node:path"
vi.mock("$lib/server/chat/media-references", () => ({
	mediaReferences: () => ({ assets: new Set<string>(), pending: "" }),
}))
import { userDataDir, runWithUserContext } from "$lib/server/core/users"
import { mediaCatalog, visibleMediaRecords } from "$lib/server/chat/media-catalog"
import { writeAtomicFile } from "../files/atomic"
import {
	saveAssetBuffer,
	saveAssetFile,
	saveAssetStream,
	deleteAsset,
	getAsset,
	getAssetPath,
	getAssetProvenance,
} from "$lib/server/chat/assets"
import { stopMediaCleanup } from "$lib/server/chat/media-deletion"
const as = <T>(user: string, f: () => T) => runWithUserContext(user, f)
const seed = (id: string, backend?: string) =>
	writeAtomicFile(join(userDataDir(), "assets", id + ".meta.json"), JSON.stringify(record(id, backend)), true)
function record(id: string, backend?: string) {
	return {
		id,
		storageKey: id + ".png",
		filename: id + ".png",
		mimeType: "image/png",
		sizeBytes: 1,
		sha256: "hash",
		width: null,
		height: null,
		source: "tool",
		createdAt: 1,
		description: "",
		people: [],
		tags: [],
		provenance: backend ? { tool: "generate_image", backend_job_id: backend } : null,
	}
}
afterEach(() => {
	stopMediaCleanup()
	vi.restoreAllMocks()
	for (const u of ["ari", "clara", "other"]) as(u, () => mediaCatalog().close())
	for (const user of ["ari", "clara", "other"]) rmSync(userDataDir(user), { recursive: true, force: true })
	vi.unstubAllGlobals()
})
it("protects a backend whose other-profile ownership was externally added", async () => {
	const frozen = Date.now()
	vi.spyOn(Date, "now").mockReturnValue(frozen)
	const calls: string[] = []
	vi.stubGlobal(
		"fetch",
		vi.fn((input: string) => {
			calls.push(input)
			return Promise.resolve(new Response(null, { status: 200 }))
		}),
	)
	as("ari", () => seed("root", "shared-backend"))
	as("other", () => {
		seed("seed")
		visibleMediaRecords()
	})
	writeFileSync(
		join(userDataDir("other"), "assets", "new-owner.meta.json"),
		JSON.stringify(record("new-owner", "shared-backend")),
	)
	await new Promise((resolve) => setTimeout(resolve, 60))
	await as("ari", () => deleteAsset("root"))
	expect(calls).toEqual([])
})
it("reads an owned asset even if the optional shared directory is unusable", () => {
	as("ari", () => seed("own"))
	mkdirSync(userDataDir("clara"), { recursive: true })
	symlinkSync(join(userDataDir("ari"), "assets"), join(userDataDir("clara"), "assets"))
	const result = as("ari", () => getAsset("own"))
	expect(result?.id).toBe("own")
})
it("rejects an unusable storage directory before requesting upload input", async () => {
	mkdirSync(userDataDir("other"), { recursive: true })
	writeFileSync(join(userDataDir("other"), "assets"), "not a directory")
	let started = false
	async function* source() {
		started = true
		yield await Promise.resolve(Buffer.from("data"))
	}
	await expect(
		as("other", () => saveAssetStream(source(), { filename: "data.bin", mimeType: "application/octet-stream" })),
	).rejects.toThrow("Each runtime directory must be a real directory")
	expect(started).toBe(false)
})

it("preserves the actual exclusive-publication error", async () => {
	const data = Buffer.alloc(4 * 1024 * 1024)
	const opts = { id: "same", filename: "same.png", mimeType: "image/png" }
	await as("other", () => saveAssetBuffer(data, opts))
	await expect(as("other", () => saveAssetBuffer(data, opts))).rejects.toMatchObject({ code: "EEXIST" })
})

it("rejects an unreadable file import without an unhandled stream error", async () => {
	mkdirSync(userDataDir("other"), { recursive: true })
	const source = join(userDataDir("other"), "unreadable.mp4")
	writeFileSync(source, "video")
	chmodSync(source, 0)
	try {
		await expect(as("other", () => saveAssetFile(source, "video.mp4", "video/mp4"))).rejects.toMatchObject({
			code: "EACCES",
		})
		expect(as("other", () => visibleMediaRecords())).toEqual([])
		expect(readdirSync(join(userDataDir("other"), "assets"))).toEqual([])
	} finally {
		chmodSync(source, 0o600)
	}
})

it("does not leave the source file open when its destination already exists", async () => {
	const opts = { id: "same", filename: "same.mp4", mimeType: "video/mp4" }
	await as("other", () => saveAssetBuffer(Buffer.from("existing"), opts))
	const source = join(userDataDir("other"), "source.mp4")
	writeFileSync(source, Buffer.alloc(128 * 1024))
	await expect(
		as("other", () => saveAssetFile(source, opts.filename, opts.mimeType, undefined, false, opts.id)),
	).rejects.toMatchObject({ code: "EEXIST" })
	const openFiles = readdirSync("/proc/self/fd").flatMap((fd) => {
		try {
			return [readlinkSync(`/proc/self/fd/${fd}`)]
		} catch {
			return [] // Descriptors may close between listing and reading.
		}
	})
	expect(openFiles).not.toContain(source)
	expect(as("other", () => getAsset(opts.id))?.sizeBytes).toBe(8)
})

it("imports complete file bytes and retains their metadata", async () => {
	mkdirSync(userDataDir("other"), { recursive: true })
	const source = join(userDataDir("other"), "source.mp4")
	const bytes = Buffer.alloc(128 * 1024, 7)
	const provenance = { tool: "generate_video", backend_job_id: "video-job" }
	writeFileSync(source, bytes)
	const asset = await as("other", () =>
		saveAssetFile(source, "imported.mp4", "video/mp4", provenance, true, "imported"),
	)
	expect(asset).toMatchObject({
		id: "imported",
		filename: "imported.mp4",
		source: "tool",
		nsfw: true,
		sizeBytes: bytes.length,
	})
	as("other", () => {
		expect(getAsset(asset.id)).toEqual(asset)
		expect(getAssetProvenance(asset.id)).toEqual(provenance)
		expect(readFileSync(getAssetPath(asset.id)!)).toEqual(bytes)
	})
})

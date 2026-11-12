import { afterEach, beforeAll, expect, it, vi } from "vitest"
import {
	chmodSync,
	mkdirSync,
	writeFileSync,
	rmSync,
	lstatSync,
	symlinkSync,
	readdirSync,
	readlinkSync,
	readFileSync,
} from "node:fs"
import { join } from "node:path"
const cleanup = vi.hoisted(() => ({ attempts: 0 }))
vi.mock("../integrations/process-runtime", async (original) => {
	const actual = await original<typeof import("../integrations/process-runtime")>()
	return {
		...actual,
		runNativeProcess: async <T>(request: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
			if (String((request.args as unknown[])?.[0]).endsWith("clara_media_cleanup.py")) {
				cleanup.attempts++
				throw new Error("A shared backend must not reach physical cleanup")
			}
			return actual.runNativeProcess<T>(request, signal)
		},
	}
})
import { CLARA_DIR } from "../core/paths"
import { enableTestCoreEffects } from "../../../server/test-core-owner"
beforeAll(() => enableTestCoreEffects(CLARA_DIR))
import { userDataDir, runWithUserContext } from "$lib/server/core/users"
import { mediaCatalog, visibleMediaRecords } from "$lib/server/chat/media-catalog"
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
const seed = (id: string, backend?: string) => {
	mkdirSync(join(userDataDir(), "assets"), { recursive: true })
	writeFileSync(join(userDataDir(), "assets", id + ".meta.json"), JSON.stringify(record(id, backend)), { flag: "wx" })
}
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
// Keep observed directories alive between cases, like the application owner.
// Remove only fixture files; the shared test owner is closed before final cleanup.
function clearFiles(path: string) {
	let info
	try {
		info = lstatSync(path)
	} catch {
		return
	}
	if (!info.isDirectory()) {
		rmSync(path)
		return
	}
	for (const name of readdirSync(path)) clearFiles(join(path, name))
}
afterEach(async () => {
	await stopMediaCleanup()
	vi.restoreAllMocks()
	for (const user of ["user-1", "clara", "other", "broken"]) clearFiles(userDataDir(user))
	for (const user of ["user-1", "clara", "other", "broken"]) as(user, () => mediaCatalog().close())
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
	as("user-1", () => seed("root", "shared-backend"))
	as("other", () => {
		seed("seed")
		visibleMediaRecords()
	})
	writeFileSync(
		join(userDataDir("other"), "assets", "new-owner.meta.json"),
		JSON.stringify(record("new-owner", "shared-backend")),
	)
	await new Promise((resolve) => setTimeout(resolve, 60))
	await as("user-1", () => deleteAsset("root"))
	expect(calls).toEqual([])
	expect(cleanup.attempts).toBe(0)
})
it("reads an owned asset even if the optional shared directory is unusable", () => {
	as("user-1", () => seed("own"))
	mkdirSync(userDataDir("clara"), { recursive: true })
	symlinkSync(join(userDataDir("user-1"), "assets"), join(userDataDir("clara"), "assets"))
	const result = as("user-1", () => getAsset("own"))
	expect(result?.id).toBe("own")
})
it("rejects an unusable storage directory before requesting upload input", async () => {
	mkdirSync(userDataDir("broken"), { recursive: true })
	writeFileSync(join(userDataDir("broken"), "assets"), "not a directory")
	let started = false
	async function* source() {
		started = true
		yield await Promise.resolve(Buffer.from("data"))
	}
	await expect(
		as("broken", () => saveAssetStream(source(), { filename: "data.bin", mimeType: "application/octet-stream" })),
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
		as("other", () => saveAssetFile(source, opts.filename, opts.mimeType, undefined, opts.id)),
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
		saveAssetFile(source, "imported.mp4", "video/mp4", provenance, "imported"),
	)
	expect(asset).toMatchObject({
		id: "imported",
		filename: "imported.mp4",
		source: "tool",
		sizeBytes: bytes.length,
	})
	as("other", () => {
		expect(getAsset(asset.id)).toEqual(asset)
		expect(getAssetProvenance(asset.id)).toEqual(provenance)
		expect(readFileSync(getAssetPath(asset.id)!)).toEqual(bytes)
	})
})

import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { execFileSync } from "node:child_process"
import { expect, it, vi } from "vitest"

const fixture = resolve("packages/media/testdata/processing")
const predecessor = JSON.parse(readFileSync(join(fixture, "predecessor.json"), "utf8")) as Record<string, unknown>
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex")
const codecVersion = execFileSync("/usr/bin/ffmpeg", ["-version"], { encoding: "utf8" }).split("\n")[0]
function pixels(input: string | Buffer): Buffer {
	return execFileSync(
		"ffmpeg",
		[
			"-v",
			"error",
			"-i",
			typeof input === "string" ? input : "pipe:0",
			"-frames:v",
			"1",
			"-pix_fmt",
			"rgb24",
			"-f",
			"rawvideo",
			"pipe:1",
		],
		{ input: typeof input === "string" ? undefined : input },
	)
}

async function withMedia(
	work: (context: {
		root: string
		assets: typeof import("./assets")
		video: typeof import("./video-frames")
		catalog: (typeof import("./media-catalog"))["mediaCatalog"]
		users: typeof import("../core/users")
		runtime: (typeof import("../core/runtime-config"))["default"]
	}) => Promise<void>,
) {
	const root = mkdtempSync(join(tmpdir(), "clara-media-processing-"))
	vi.resetModules()
	vi.doMock("../core/paths", () => ({
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		USERS_DIR: join(root, "users"),
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		CLARA_SCOPE_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
		PLAYBOOKS_DIR: join(root, "playbooks"),
	}))
	vi.doMock("../core/runtime-config.ts", async () => {
		const original = await vi.importActual<typeof import("../core/runtime-config.ts")>("../core/runtime-config.ts")
		return {
			default: {
				...original.default,
				media: { ...original.default.media, ffmpeg: "/usr/bin/ffmpeg", ffprobe: "/usr/bin/ffprobe" },
			},
		}
	})
	const users = await import("../core/users")
	const assets = await import("./assets")
	const { mediaCatalog: catalog } = await import("./media-catalog")
	const video = await import("./video-frames")
	const runtime = (await import("../core/runtime-config")).default
	try {
		await users.runWithUserContext("ari", async () => {
			for (const id of ["clip-a", "clip-b", "clip-short"])
				await assets.saveAssetBuffer(readFileSync(join(fixture, id + ".mp4")), {
					id,
					filename: id + ".mp4",
					mimeType: "video/mp4",
					nsfw: id === "clip-b",
				})
			await work({ root, assets, video, catalog, users, runtime })
		})
	} finally {
		users.runWithUserContext("ari", () => catalog().close())
		rmSync(root, { recursive: true, force: true })
		vi.doUnmock("../core/paths")
		vi.doUnmock("../core/runtime-config.ts")
		vi.resetModules()
	}
}

it("matches actual TypeScript frames, mixed-audio stitching, uploads and model images", async () => {
	await withMedia(async ({ assets, video, catalog }) => {
		const snapshot = (id: string) => {
			const { createdAt: _createdAt, ...record } = catalog().get(id)!
			return record
		}
		const output: Record<string, unknown> = {
			revision: predecessor.revision,
			codecVersion: predecessor.codecVersion,
			frames: [],
			movies: [],
			images: [],
		}
		for (const source of ["clip-a", "clip-short"])
			for (const frame of ["first", "middle", "last"] as const) {
				const id = await video.extractVideoFrame(source, frame)
				;(output.frames as unknown[]).push({ source, frame, record: snapshot(id) })
				expect(await video.extractVideoFrame(source, frame)).toBe(id)
			}
		for (const audio of [true, false]) {
			const result = await video.stitchVideos(["clip-a", "clip-b"], audio, "movie α.mp4")
			const info: unknown = JSON.parse(
				execFileSync(
					"ffprobe",
					[
						"-v",
						"error",
						"-show_entries",
						"stream=codec_type,width,height,avg_frame_rate:format=duration",
						"-of",
						"json",
						assets.getAssetLocalPath(result.asset_id),
					],
					{ encoding: "utf8" },
				),
			)
			;(output.movies as unknown[]).push({ audio, result, record: snapshot(result.asset_id), info })
			expect(await video.stitchVideos(["clip-a", "clip-b"], audio, "movie α.mp4")).toEqual(result)
		}
		for (const [input, mime, filename] of [
			["source.avif", "image/avif", "sample.AVIF"],
			["source.heic", "image/heic", "rainbow.heic"],
		]) {
			const bytes = readFileSync(join(fixture, input))
			const saved = await assets.saveUploadedAsset(new File([bytes], filename, { type: mime }))
			const { id: _id, storageKey: _storageKey, ...record } = snapshot(saved.id)
			const original = await assets.saveAssetBuffer(bytes, {
				filename,
				mimeType: mime,
				id: "original-" + mime.split("/")[1],
			})
			const url = await assets.getAssetDataUrl(original.id)
			expect(pixels(Buffer.from(url.split(",")[1], "base64"))).toEqual(pixels(join(fixture, input)))
			;(output.images as unknown[]).push({
				filename,
				mime,
				inputSha256: hash(bytes),
				record,
				dataUrlMime: url.slice(0, url.indexOf(";")),
				dataUrlSha256: hash(Buffer.from(url.split(",")[1], "base64")),
			})
			expect(readFileSync(assets.getAssetLocalPath(original.id))).toEqual(bytes)
		}
		// Codec releases can change compressed bytes; metadata and decoded content still apply.
		const structural = (value: unknown): unknown =>
			JSON.parse(
				JSON.stringify(value, (key, item: unknown) =>
					["sha256", "sizeBytes", "dataUrlSha256"].includes(key) ? undefined : item,
				),
			)
		expect(structural(output)).toEqual(structural(predecessor))
		if (codecVersion === predecessor.codecVersion) expect(output).toEqual(predecessor)
	})
}, 60000)

it("coalesces identical requests, retains classification and isolates users", async () => {
	await withMedia(async ({ root, assets, video, runtime, catalog, users }) => {
		const script = join(root, "codec"),
			count = join(root, "count")
		writeFileSync(script, `#!/bin/sh\nprintf x >> '${count}'\nexec /usr/bin/ffmpeg "$@"\n`, { mode: 0o700 })
		runtime.media.ffmpeg = script
		const [one, two] = await Promise.all([
			video.extractVideoFrame("clip-a", "middle"),
			video.extractVideoFrame("clip-a", "middle"),
		])
		expect(one).toBe(two)
		expect(readFileSync(count, "utf8")).toBe("x")
		catalog().update("clip-a", { nsfw: true })
		expect(await video.extractVideoFrame("clip-a", "middle")).toBe(one)
		expect(assets.getAsset(one)?.nsfw).toBe(true)
		expect(readFileSync(count, "utf8")).toBe("x")
		await users.runWithUserContext("bob", async () => {
			await expect(video.extractVideoFrame("clip-a", "middle")).rejects.toThrow(/accessible video/)
		})
		expect(existsSync(join(root, "users/bob/assets"))).toBe(false)
	})
})

function alive(pid: number): boolean {
	try {
		return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ")
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
		return false
	}
}

it.each(["frame", "movie"])(
	"retains known classification when source metadata disappears during %s processing",
	async (kind) => {
		await withMedia(async ({ root, assets, video, runtime, catalog }) => {
			catalog().update("clip-a", { nsfw: true })
			catalog().update("clip-b", { nsfw: false })
			const ready = join(root, "ready"),
				release = join(root, "release"),
				script = join(root, "codec")
			writeFileSync(
				script,
				`#!/bin/sh\nprintf ready > '${ready}'\nwhile [ ! -e '${release}' ]; do sleep 0.02; done\nexec /usr/bin/ffmpeg "$@"\n`,
				{ mode: 0o700 },
			)
			runtime.media.ffmpeg = script
			const work =
				kind === "frame"
					? video.extractVideoFrame("clip-a", "middle")
					: video.stitchVideos(["clip-a", "clip-b"], false, "metadata-unavailable.mp4")
			void work.catch(() => undefined)
			try {
				await vi.waitFor(() => expect(existsSync(ready)).toBe(true))
				rmSync(join(root, "users/ari/assets/clip-a.meta.json"))
				writeFileSync(release, "go")
				const result = await work,
					id = typeof result === "string" ? result : result.asset_id
				expect(assets.getAsset(id)?.nsfw).toBe(true)
				expect(assets.getAsset("clip-a")).toBeNull()
				expect(existsSync(join(root, "users/ari/assets/clip-a.mp4"))).toBe(true)
			} finally {
				writeFileSync(release, "go")
				await work.catch(() => undefined)
			}
		})
	},
)

it("updates classification on a reused shared movie in its actual owner", async () => {
	await withMedia(async ({ root, assets, video, runtime, catalog, users }) => {
		const result = await users.runWithUserContext("clara", async () => {
			await assets.saveAssetBuffer(readFileSync(join(fixture, "clip-a.mp4")), {
				id: "shared-clip",
				filename: "shared.mp4",
				mimeType: "video/mp4",
				source: "tool",
				provenance: { tool: "generate_video" },
			})
			const saved = await video.stitchVideos(["shared-clip", "shared-clip"], false, "shared-movie.mp4")
			catalog().update("shared-clip", { nsfw: true })
			catalog().close()
			return saved
		})
		runtime.media.ffmpeg = join(root, "must-not-encode-again")
		expect(await video.stitchVideos(["shared-clip", "shared-clip"], false, "shared-movie.mp4")).toEqual(result)
		expect(assets.getAsset(result.asset_id)?.nsfw).toBe(true)
		expect(catalog().get(result.asset_id)).toBeNull()
		expect(users.runWithUserContext("clara", () => catalog().get(result.asset_id)?.nsfw)).toBe(true)
	})
})

it.each(["cancel", "owner loss"])(
	"cleans codecs and temporary files after %s without replay",
	async (failure) => {
		await withMedia(async ({ root, assets, video, runtime }) => {
			const script = join(root, "codec"),
				ready = join(root, "ready"),
				count = join(root, "count")
			writeFileSync(script, `#!/bin/sh\nprintf x >> '${count}'\nprintf '%s' "$$" > '${ready}'\nexec sleep 30\n`, {
				mode: 0o700,
			})
			runtime.media.ffmpeg = script
			const abort = new AbortController(),
				running = video.extractVideoFrame("clip-a", "middle", abort.signal)
			const rejected =
				failure === "owner loss"
					? expect(running).rejects.toMatchObject({ outcomeUnknown: true })
					: expect(running).rejects.toMatchObject({ name: "AbortError", code: "ABORT_ERR" })
			let pid = 0
			try {
				await vi.waitFor(() => expect(existsSync(ready)).toBe(true))
				pid = Number(readFileSync(ready, "utf8"))
				const owner = Number(/^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1])
				const output = readdirSync(`/proc/${owner}/fd`).flatMap((fd) => {
					try {
						const path = readlinkSync(`/proc/${owner}/fd/${fd}`)
						return path.includes("/clara-media-") && path.endsWith("/frame.png") ? [path] : []
					} catch {
						return []
					}
				})
				expect(output).toHaveLength(1)
				const workspace = dirname(output[0])
				if (failure === "owner loss") process.kill(owner, "SIGKILL")
				else abort.abort()
				await rejected
				await vi.waitFor(() => expect(alive(pid)).toBe(false))
				expect(existsSync(workspace)).toBe(false)
				expect(readFileSync(count, "utf8")).toBe("x")
				expect(assets.getAsset("clip-a")).not.toBeNull()
			} finally {
				abort.abort()
				await running.catch(() => undefined)
				if (pid && alive(pid)) process.kill(pid, "SIGKILL")
			}
		})
	},
	10000,
)

import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { execFileSync, spawn } from "node:child_process"
import { expect, it, vi } from "vitest"
import { forgetTestCoreRoot, restartTestCoreOwner } from "../../../server/test-core-owner"

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>()
	return { ...actual, spawn: vi.fn(actual.spawn) }
})

const fixture = resolve("packages/media/testdata/processing")
const predecessor = JSON.parse(readFileSync(join(fixture, "predecessor.json"), "utf8")) as Record<string, unknown>
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex")
const ffmpeg = execFileSync("/bin/sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).trim()
const ffprobe = execFileSync("/bin/sh", ["-c", "command -v ffprobe"], { encoding: "utf8" }).trim()
const codecVersion = execFileSync(ffmpeg, ["-version"], { encoding: "utf8" }).split("\n")[0]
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
				media: { ...original.default.media, ffmpeg, ffprobe },
			},
		}
	})
	const users = await import("../core/users")
	const assets = await import("./assets")
	const { mediaCatalog: catalog } = await import("./media-catalog")
	const video = await import("./video-frames")
	const runtime = (await import("../core/runtime-config")).default
	try {
		await users.runWithUserContext("user-1", async () => {
			for (const id of ["clip-a", "clip-b", "clip-short"])
				await assets.saveAssetBuffer(readFileSync(join(fixture, id + ".mp4")), {
					id,
					filename: id + ".mp4",
					mimeType: "video/mp4",
				})
			await work({ root, assets, video, catalog, users, runtime })
		})
	} finally {
		users.runWithUserContext("user-1", () => catalog().close())
		forgetTestCoreRoot(root)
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
			// ffprobe versions differ in whether empty optional sections are emitted.
			const info = {
				programs: [],
				stream_groups: [],
				...(JSON.parse(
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
				) as Record<string, unknown>),
			}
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

it("coalesces identical requests and isolates users", async () => {
	await withMedia(async ({ root, assets, video, runtime, catalog, users }) => {
		const script = join(root, "codec"),
			count = join(root, "count")
		writeFileSync(script, `#!/bin/sh\nprintf x >> '${count}'\nexec '${ffmpeg}' "$@"\n`, { mode: 0o700 })
		runtime.media.ffmpeg = script
		const [one, two] = await Promise.all([
			video.extractVideoFrame("clip-a", "middle"),
			video.extractVideoFrame("clip-a", "middle"),
		])
		expect(one).toBe(two)
		expect(readFileSync(count, "utf8")).toBe("x")
		expect(await video.extractVideoFrame("clip-a", "middle")).toBe(one)
		expect(readFileSync(count, "utf8")).toBe("x")
		await users.runWithUserContext("user-2", async () => {
			await expect(video.extractVideoFrame("clip-a", "middle")).rejects.toThrow(/accessible video/)
		})
		expect(existsSync(join(root, "users/user-2/assets"))).toBe(false)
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

it("reuses a shared movie from its actual owner", async () => {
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
			catalog().close()
			return saved
		})
		runtime.media.ffmpeg = join(root, "must-not-encode-again")
		expect(await video.stitchVideos(["shared-clip", "shared-clip"], false, "shared-movie.mp4")).toEqual(result)
		expect(assets.getAsset(result.asset_id)?.id).toBe(result.asset_id)
		expect(catalog().get(result.asset_id)).toBeNull()
		expect(users.runWithUserContext("clara", () => catalog().get(result.asset_id)?.id)).toBe(result.asset_id)
	})
})

it.each(["cancel", "owner loss", "owner loss with cleanup failure"])(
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
				failure !== "cancel"
					? expect(running).rejects.toMatchObject({ outcomeUnknown: true })
					: expect(running).rejects.toMatchObject({ name: "AbortError", code: "ABORT_ERR" })
			let pid = 0,
				ownerKilled = false
			let cleanupFailed = false
			let observations: (typeof import("../core/domain-client"))["domainObservations"] | undefined
			const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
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
				if (failure !== "cancel") {
					if (failure === "owner loss with cleanup failure") {
						const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process")
						observations = (await import("../core/domain-client")).domainObservations
						vi.mocked(spawn).mockImplementationOnce((file, args, options) => {
							if (args?.[0] !== "--cleanup") return actual.spawn(file, args, options)
							expect(observations!().active).toContainEqual(
								expect.objectContaining({ domain: "media", op: "extract-frame" }),
							)
							cleanupFailed = true
							return actual.spawn(process.execPath, ["-e", "process.exit(1)"], options)
						})
					}
					process.kill(owner, "SIGKILL")
					ownerKilled = true
				} else abort.abort()
				await rejected
				if (failure === "owner loss with cleanup failure") {
					expect(cleanupFailed).toBe(true)
					expect(observations!().active).not.toContainEqual(
						expect.objectContaining({ domain: "media", op: "extract-frame" }),
					)
					expect(warning).toHaveBeenCalledWith(expect.stringContaining("cleanup retained"), expect.any(Error))
				}
				if (ownerKilled) {
					await restartTestCoreOwner()
					ownerKilled = false
				}
				await vi.waitFor(() => expect(alive(pid)).toBe(false))
				expect(existsSync(workspace)).toBe(false)
				expect(readFileSync(count, "utf8")).toBe("x")
				expect(assets.getAsset("clip-a")).not.toBeNull()
			} finally {
				vi.mocked(spawn).mockImplementation(
					(await vi.importActual<typeof import("node:child_process")>("node:child_process")).spawn,
				)
				warning.mockRestore()
				abort.abort()
				await running.catch(() => undefined)
				if (ownerKilled) await restartTestCoreOwner()
				if (pid && alive(pid)) process.kill(pid, "SIGKILL")
			}
		})
	},
	10000,
)

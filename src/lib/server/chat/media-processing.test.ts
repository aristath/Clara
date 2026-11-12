import { existsSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { execFileSync } from "node:child_process"
import { expect, it, vi } from "vitest"
import { configureTestCoreMedia, forgetTestCoreRoot, restartTestCoreOwner } from "../../../server/test-core-owner"

const fixture = resolve("packages/media/testdata/processing")
const ffmpeg = execFileSync("/bin/sh", ["-c", "command -v ffmpeg"], { encoding: "utf8" }).trim()
const ffprobe = execFileSync("/bin/sh", ["-c", "command -v ffprobe"], { encoding: "utf8" }).trim()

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
			configureTestCoreMedia(root, runtime.media)
			for (const id of ["clip-a", "clip-b", "clip-short"])
				await assets.saveAssetBuffer(readFileSync(join(fixture, id + ".mp4")), {
					id,
					filename: id + ".mp4",
					mimeType: "video/mp4",
				})
			await work({ root, assets, video, catalog, users, runtime })
			const { executionEffectAsync } = await import("../core/execution-client")
			for (const user of ["user-1", "clara", "user-2"]) {
				const state = await users.runWithUserContext(user, () =>
					executionEffectAsync<{ calls: { id: string; status: string }[] }>("jobProvider", {
						command: "list",
					}),
				)
				expect(state.calls.map((call) => ({ id: call.id, status: call.status }))).toEqual([])
			}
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

it("coalesces identical requests and isolates users", async () => {
	await withMedia(async ({ root, assets, video, runtime, catalog, users }) => {
		const script = join(root, "codec"),
			count = join(root, "count")
		writeFileSync(script, `#!/bin/sh\nprintf x >> '${count}'\nexec '${ffmpeg}' "$@"\n`, { mode: 0o700 })
		runtime.media.ffmpeg = script
		configureTestCoreMedia(root, runtime.media)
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
		configureTestCoreMedia(root, runtime.media)
		expect(await video.stitchVideos(["shared-clip", "shared-clip"], false, "shared-movie.mp4")).toEqual(result)
		expect(assets.getAsset(result.asset_id)?.id).toBe(result.asset_id)
		expect(catalog().get(result.asset_id)).toBeNull()
		expect(users.runWithUserContext("clara", () => catalog().get(result.asset_id)?.id)).toBe(result.asset_id)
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
			configureTestCoreMedia(root, runtime.media)
			const abort = new AbortController(),
				running = video.extractVideoFrame("clip-a", "middle", abort.signal)
			const rejected =
				failure !== "cancel"
					? expect(running).rejects.toMatchObject({ outcomeUnknown: true })
					: expect(running).rejects.toMatchObject({ name: "AbortError", code: "ABORT_ERR" })
			let pid = 0,
				ownerKilled = false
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
					process.kill(owner, "SIGKILL")
					ownerKilled = true
				} else abort.abort()
				await rejected
				if (ownerKilled) {
					await restartTestCoreOwner()
					ownerKilled = false
					const { nativeMediaJSON } = await import("../../../server/media-http-test-support")
					expect(await nativeMediaJSON("/api/media/clip-a?meta=1")).not.toBeNull()
					// Replacement must settle the original retained publication before its
					// source can be removed by fixture teardown.
					const { executionEffectAsync } = await import("../core/execution-client")
					await vi.waitFor(async () => {
						const state = await executionEffectAsync<{ active: Record<string, unknown>[] }>(
							"domainObservations",
						)
						expect(state.active.filter((frame) => frame.domain === "media-processing-step")).toEqual([])
					})
				}
				await vi.waitFor(() => expect(alive(pid)).toBe(false))
				expect(existsSync(workspace)).toBe(false)
				expect(readFileSync(count, "utf8")).toBe("x")
				expect(assets.getAsset("clip-a")).not.toBeNull()
			} finally {
				abort.abort()
				await running.catch(() => undefined)
				if (ownerKilled) await restartTestCoreOwner()
				if (pid && alive(pid)) process.kill(pid, "SIGKILL")
			}
		})
	},
	10000,
)

import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { createServer } from "node:http"
import { once } from "node:events"
import { existsSync, readdirSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
const fixture = await vi.hoisted(async () => {
	const fs = await import("node:fs")
	const { tmpdir } = await import("node:os")
	const { join, resolve } = await import("node:path")
	const app = fs.mkdtempSync(join(tmpdir(), "clara-delete-app-"))
	fs.cpSync(resolve("data"), join(app, "data"), { recursive: true })
	for (const name of ["scripts", ".bin"]) fs.symlinkSync(resolve(name), join(app, name))
	return { app }
})
vi.mock("../core/app-root", () => ({ appRoot: () => fixture.app }))
import { saveAssetBuffer, deleteAsset, getAssetPath, getAsset } from "./assets"
import { mediaCatalog } from "./media-catalog"
import { userDataDir, runWithUserContext } from "../core/users"
import { CLARA_DIR } from "../core/paths"
import { retryMediaDeletions, stopMediaCleanup } from "./media-deletion"
import { enableTestCoreEffects, interceptTestCoreEffect, restartTestCoreOwner } from "../../../server/test-core-owner"
import { jobProviderEffect } from "../../../server/native-physical-test-support"
import { serializeAction } from "./markdown"
import { mediaQuery } from "./media-engine"
import { domainTransport } from "../core/domain-client"
import { GoTransportError } from "../core/go-engine"
const retired: string[] = []
let requests: string[] = []
let onDelete: (() => number | void) | undefined
let imageStores: string[] = []
beforeAll(() => enableTestCoreEffects(CLARA_DIR))
afterAll(() => {
	for (const path of retired) rmSync(path, { recursive: true, force: true })
	rmSync(fixture.app, { recursive: true, force: true })
})
function protectPending(reference: string) {
	mkdirSync(join(userDataDir(), "actions"), { recursive: true })
	writeFileSync(
		join(userDataDir(), "actions/reference.md"),
		serializeAction("reference", {
			meta: { id: "reference", status: "pending", deliveredAt: null },
			payloads: { "args.json": { revision: 0, value: { reference } } },
		}),
	)
}
async function asset(filename: string, mimeType: string, backend_job_id?: string) {
	return saveAssetBuffer(Buffer.from(filename), {
		filename,
		mimeType,
		source: "tool",
		...(backend_job_id
			? {
					provenance: {
						tool:
							mimeType.startsWith("video") || filename === "video-preview.png"
								? "generate_video"
								: "generate_image",
						backend_job_id,
					},
				}
			: {}),
	})
}
async function retainedCleanup(id: string) {
	const reply = (await jobProviderEffect({ command: "list" })) as {
		calls: { id: string; receipt: string; status: string; input: { job: { mediaDeletion?: string } } }[]
	}
	return reply.calls.filter((call) => call.input.job.mediaDeletion === id && call.status === "done")
}
let fixtureId = 0
function mediaTest(name: string, work: () => Promise<void>) {
	it(name, () =>
		runWithUserContext(`media-delete-${fixtureId++}`, async () => {
			requests = []
			onDelete = undefined
			imageStores = [join(userDataDir(), "test-image-store")]
			const server = createServer((request, response) => {
				requests.push(`${request.method} ${request.url}`)
				if (request.method !== "DELETE") throw new Error("Uncontrolled provider request")
				response.writeHead(onDelete?.() ?? 200)
				response.end()
			})
			server.listen(0, "127.0.0.1")
			await once(server, "listening")
			const address = server.address()
			if (!address || typeof address === "string") throw new Error("Backend did not listen")
			const path = join(fixture.app, "data/runtime.json")
			const config = JSON.parse(readFileSync(path, "utf8")) as typeof import("../core/runtime-config").default
			config.media.imageStores = imageStores
			config.services.videoBaseUrl = `http://127.0.0.1:${address.port}`
			writeFileSync(path, JSON.stringify(config))
			try {
				await work()
			} finally {
				interceptTestCoreEffect()
				vi.restoreAllMocks()
				await stopMediaCleanup()
				await new Promise<void>((resolve, reject) =>
					server.close((error) => (error ? reject(error) : resolve())),
				)
				for (const path of imageStores) rmSync(path, { recursive: true, force: true })
				rmSync(join(userDataDir(), "actions/reference.md"), { force: true })
				rmSync(join(userDataDir(), "kept-reference.json"), { force: true })
				mediaCatalog().close()
				retired.push(userDataDir())
			}
		}),
	)
}
mediaTest("deletes the media, metadata, backup, owned preview and backend files", async () => {
	const video = await asset("video.mp4", "video/mp4", "video-job"),
		preview = await asset("video-preview.png", "image/png", "video-job")
	mediaCatalog().update(video.id, { ownedAssetIds: [preview.id] })
	const paths = [
		getAssetPath(video.id)!,
		getAssetPath(preview.id)!,
		join(userDataDir(), "assets", video.id + ".meta.json"),
		join(userDataDir(), "assets", preview.id + ".meta.json"),
	]
	expect(await deleteAsset(video.id)).toBe(true)
	for (const path of paths) {
		expect(existsSync(path)).toBe(false)
	}
	expect(requests).toEqual(["DELETE /jobs/video-job"])
	expect(readdirSync(join(userDataDir(), "assets/.deletions"))).toEqual([])
})
mediaTest("recognises legacy video previews by their generating backend job", async () => {
	const video = await asset("video.mp4", "video/mp4", "legacy"),
		preview = await asset("video-preview.png", "image/png", "legacy")
	await deleteAsset(video.id)
	expect(getAsset(preview.id)).toBeNull()
})
mediaTest("preserves derivatives used independently by another item or conversation", async () => {
	const parent = await asset("story.json", "application/json"),
		shared = await asset("scene.png", "image/png"),
		other = await asset("other.json", "application/json")
	mediaCatalog().update(parent.id, { ownedAssetIds: [shared.id] })
	mediaCatalog().update(other.id, { ownedAssetIds: [shared.id] })
	await deleteAsset(parent.id)
	expect(getAsset(shared.id)).not.toBeNull()
	const second = await asset("second.json", "application/json")
	mediaCatalog().update(second.id, { ownedAssetIds: [shared.id] })
	writeFileSync(join(userDataDir(), "kept-reference.json"), JSON.stringify({ assetId: shared.id }))
	await deleteAsset(second.id)
	expect(getAsset(shared.id)).not.toBeNull()
})
mediaTest("does not remove media used by pending work", async () => {
	const image = await asset("image.png", "image/png")
	protectPending(image.id)
	await expect(deleteAsset(image.id)).rejects.toThrow("in use by pending work")
	expect(existsSync(getAssetPath(image.id)!)).toBe(true)
})
mediaTest("retains only a pending cleanup intent when backend deletion fails, then retries idempotently", async () => {
	const image = await asset("image.png", "image/png", "0123456789abcdef0123456789abcdef")
	const folder = join(imageStores[0], "jobs", "0123456789abcdef0123456789abcdef")
	mkdirSync(folder, { recursive: true })
	writeFileSync(join(folder, "job.json"), JSON.stringify({ status: "generating" }))
	await expect(deleteAsset(image.id)).rejects.toThrow("cleanup is pending")
	expect(getAsset(image.id)).toBeNull()
	const path = join(userDataDir(), "assets/.deletions", image.id + ".json")
	expect(existsSync(path)).toBe(true)
	writeFileSync(join(folder, "job.json"), JSON.stringify({ status: "completed" }))
	await retryMediaDeletions()
	expect(existsSync(path)).toBe(false)
})
mediaTest("keeps shared backend files until the last library owner is removed", async () => {
	const a = await asset("a.png", "image/png", "0123456789abcdef0123456789abcdef"),
		b = await asset("b.png", "image/png", "0123456789abcdef0123456789abcdef")
	const folder = join(imageStores[0], "output", "0123456789abcdef0123456789abcdef")
	mkdirSync(folder, { recursive: true })
	writeFileSync(join(folder, "image.png"), "retained")
	await deleteAsset(a.id)
	expect(existsSync(folder)).toBe(true)
	await deleteAsset(b.id)
	expect(existsSync(folder)).toBe(false)
	expect(requests).toEqual([])
})
mediaTest("protects an output still being imported by pending backend work", async () => {
	const image = await asset("image.png", "image/png", "0123456789abcdef0123456789abcdef")
	protectPending("backend 0123456789abcdef0123456789abcdef")
	await expect(deleteAsset(image.id)).rejects.toThrow("in use by pending work")
	expect(getAsset(image.id)).not.toBeNull()
})

mediaTest("retains confirmed backend cleanup through damaged acknowledgement and actual Core replacement", async () => {
	const video = await asset("video.mp4", "video/mp4", "retained-job")
	const path = join(userDataDir(), "assets/.deletions", video.id + ".json")
	let original: Buffer | undefined
	onDelete = () => {
		original = readFileSync(path)
		writeFileSync(path, "damaged acknowledgement")
	}
	const deleting = deleteAsset(video.id)
	void deleting.catch(() => undefined)
	try {
		await vi.waitFor(async () => expect(await retainedCleanup(video.id)).toHaveLength(1))
		expect((await mediaQuery.async<{ active: number }>({ op: "activity" })).active).toBeGreaterThan(0)
		expect(requests).toHaveLength(1)
		await restartTestCoreOwner()
		await vi.waitFor(async () =>
			expect((await mediaQuery.async<{ active: number }>({ op: "activity" })).active).toBeGreaterThan(0),
		)
		expect(existsSync(path)).toBe(true)
		expect(readFileSync(path, "utf8")).toBe("damaged acknowledgement")
		writeFileSync(path, original!)
		expect(await deleting).toBe(true)
		expect(requests).toHaveLength(1)
		expect(await retainedCleanup(video.id)).toHaveLength(0)
	} finally {
		if (original && existsSync(path)) writeFileSync(path, original)
		await deleting
	}
})
for (const boundary of ["ack-delete-backend", "complete-delete"]) {
	mediaTest(`does not repeat accepted backend cleanup after a lost ${boundary} reply`, async () => {
		const video = await asset("video.mp4", "video/mp4", "accepted-job")
		const path = join(userDataDir(), "assets/.deletions", video.id + ".json")
		let interrupted = false
		const transport = domainTransport.async
		if (boundary === "complete-delete")
			vi.spyOn(domainTransport, "async").mockImplementation(async (request, signal) => {
				const reply = await transport(request, signal)
				if (
					!interrupted &&
					request.domain === "media" &&
					(request.request as { op?: string })?.op === "delete-files" &&
					(reply as { result?: boolean }).result === true
				) {
					interrupted = true
					await restartTestCoreOwner()
					throw new GoTransportError("Controlled loss of completed deletion reply")
				}
				return reply
			})
		interceptTestCoreEffect(async (request) => {
			if (interrupted || requests.length !== 1) return
			const args = request.args as { command?: string }
			const completed = !existsSync(path)
			const acknowledged =
				!completed && (JSON.parse(readFileSync(path, "utf8")) as { backends: unknown[] }).backends.length === 0
			if (
				boundary === "ack-delete-backend" &&
				request.action === "jobProvider" &&
				args.command === "ack" &&
				acknowledged
			) {
				interrupted = true
				interceptTestCoreEffect()
				await restartTestCoreOwner()
			}
		})
		expect(await deleteAsset(video.id)).toBe(true)
		expect(interrupted).toBe(true)
		expect(requests).toHaveLength(1)
		expect(readdirSync(join(userDataDir(), "assets/.deletions"))).toEqual([])
		await retryMediaDeletions()
		expect(await retainedCleanup(video.id)).toHaveLength(0)
	})
}
mediaTest("retains accepted cleanup through damaged settlement data while other intents recover", async () => {
	const video = await asset("video.mp4", "video/mp4", "accepted-damaged-intent")
	const path = join(userDataDir(), "assets/.deletions", video.id + ".json")
	let original: Buffer | undefined
	onDelete = () => {
		original = readFileSync(path)
		writeFileSync(path, "damaged local receipt")
	}
	const deleting = deleteAsset(video.id)
	void deleting.catch(() => undefined)
	try {
		await vi.waitFor(async () => expect(await retainedCleanup(video.id)).toHaveLength(1))
		const healthy = await asset("healthy.txt", "text/plain")
		mediaQuery({
			op: "begin-delete",
			directory: join(userDataDir(), "assets"),
			usersDirectory: join(userDataDir(), ".."),
			id: healthy.id,
			now: Date.now(),
			references: { assets: [], pending: "" },
		})
		await retryMediaDeletions()
		expect(getAsset(healthy.id)).toBeNull()
		expect(existsSync(join(userDataDir(), "assets/.deletions", healthy.id + ".json"))).toBe(false)
		expect(requests).toHaveLength(1)
	} finally {
		if (original) writeFileSync(path, original)
		await deleting
	}
	expect(requests).toHaveLength(1)
})

mediaTest(
	"preserves damaged progress when its accepted physical receipt is unavailable instead of issuing a fresh delete",
	async () => {
		const video = await asset("video.mp4", "video/mp4", "missing-cleanup-receipt")
		const path = join(userDataDir(), "assets/.deletions", video.id + ".json")
		let original: Buffer | undefined
		onDelete = () => {
			original = readFileSync(path)
			writeFileSync(path, "damaged acknowledgement")
		}
		const deleting = deleteAsset(video.id)
		void deleting.catch(() => undefined)
		await vi.waitFor(async () => expect(await retainedCleanup(video.id)).toHaveLength(1))
		const receipt = (await retainedCleanup(video.id))[0]
		await jobProviderEffect({ command: "ack", id: receipt.id, receipt: receipt.receipt })
		await restartTestCoreOwner()
		await expect(deleting).rejects.toThrow("restore its canonical intent")
		expect(requests).toHaveLength(1)
		expect(readFileSync(path, "utf8")).toBe("damaged acknowledgement")
		// The operator repairs the existing intent to reflect the already accepted
		// deletion. No parallel receipt or journal is created for this repair.
		const repaired = JSON.parse(original!.toString()) as { backends: unknown[] }
		repaired.backends = []
		writeFileSync(path, JSON.stringify(repaired))
		await retryMediaDeletions()
		expect(existsSync(path)).toBe(false)
		expect(requests).toHaveLength(1)
	},
)

mediaTest("keeps a rejected video cleanup pending and retries its original target after backend repair", async () => {
	const video = await asset("video.mp4", "video/mp4", "rejected-cleanup")
	const path = join(userDataDir(), "assets/.deletions", video.id + ".json")
	onDelete = () => 503
	await expect(deleteAsset(video.id)).rejects.toThrow("HTTP 503")
	await vi.waitFor(async () =>
		expect((await mediaQuery.async<{ active: number }>({ op: "activity" })).active).toBe(0),
	)
	expect(getAsset(video.id)).toBeNull()
	expect((JSON.parse(readFileSync(path, "utf8")) as { backends: unknown[] }).backends).toEqual([
		{ kind: "video", id: "rejected-cleanup" },
	])
	expect(await retainedCleanup(video.id)).toHaveLength(0)
	const attempts = requests.length
	onDelete = undefined
	await retryMediaDeletions()
	expect(existsSync(path)).toBe(false)
	expect(requests).toHaveLength(attempts + 1)
	expect(requests.every((request) => request === "DELETE /jobs/rejected-cleanup")).toBe(true)
})

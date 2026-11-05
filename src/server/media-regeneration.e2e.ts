import { existsSync, mkdirSync, mkdtempSync, rmSync, cpSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { beforeAll, afterAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import type { MediaGenerationJob, Asset } from "@clara/shared"
import { invocationFingerprint } from "$lib/server/tools/jobs/invocation"
import type { ToolJob } from "$lib/server/tools/jobs/store"
let root: string, server: ServerType, browser: Browser, context: BrowserContext, page: Page, photo: Asset
let rerollImage: Asset, rerollVideo: Asset, sharedImage: Asset
const frozenImage = (settings: Record<string, unknown> = {}) => ({
	pipeline: { id: "fixture", render: "fixture.mjs", sources: { "fixture.mjs": "fixture" } },
	settings: { model_id: "krea", width: 512, height: 512, steps: 8, guidance: 1, seed: 42, ...settings },
})

const releases = new Map<string, () => void>(),
	executed: ToolJob[] = []
beforeAll(async () => {
	root = join(mkdtempSync(join(tmpdir(), "clara-create-media-")), ".clara")
	mkdirSync(root, { recursive: true })
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		USERS_DIR: join(root, "users"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
		PLAYBOOKS_DIR: join(root, "playbooks"),
	}))
	const imageFolder = join(root, "playbooks/generate-clara-image")
	cpSync(join(process.cwd(), "data/playbooks/generate-clara-image"), imageFolder, { recursive: true })
	const imageRecipe = JSON.parse(readFileSync(join(imageFolder, "recipe.json"), "utf8")) as {
		pipelines: Record<string, { describe: string }>
	}
	imageRecipe.pipelines.krea2.describe = "ready.mjs"
	writeFileSync(join(imageFolder, "recipe.json"), JSON.stringify(imageRecipe))
	writeFileSync(
		join(imageFolder, "ready.mjs"),
		`console.log(JSON.stringify(Object.fromEntries(Object.keys(JSON.parse(process.env.IMAGE_MODELS)).map(id=>[id,true]))))`,
	)
	const originalFetch = globalThis.fetch
	vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const url = input instanceof Request ? input.url : input.toString()
		if (url.includes(":8896/health"))
			return Promise.resolve(
				Response.json({ models: { "wan-remix": { ready: true }, "minimax-h3": { ready: true } } }),
			)
		return originalFetch(input, init)
	})
	vi.doMock("$lib/server/tools/jobs/backend", () => ({
		executeDetachedTool: async (job: ToolJob, signal: AbortSignal) => {
			executed.push(job)
			await new Promise<void>((resolve, reject) => {
				releases.set(job.id, resolve)
				signal.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true })
			})
			const { saveAssetBuffer } = await import("$lib/server/chat/assets")
			const asset = await saveAssetBuffer(
				Buffer.from(
					"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
					"base64",
				),
				{
					filename: "created-image.png",
					mimeType: "image/png",
					source: "tool",
					provenance: {
						tool: job.name,
						job_id: job.id,
						invocation_id: `${job.owner.runId}:${job.callId}`,
						request_sha256: invocationFingerprint(job.args),
						prompt:
							String(job.args.prompt ?? job.args.instruction) +
							(job.args.style === "softwatercolor" ? "\n\nArt Deco watercolor style" : ""),
						parameters: {
							...job.args,
							model_id: job.args.model,
							width: 512,
							height: 512,
							steps: 8,
							guidance: 1,
							seed: 123,
						},
					},
				},
			)
			return {
				ok: true,
				text: "Created",
				attachments: [
					{ assetId: asset.id, mimeType: asset.mimeType, filename: asset.filename, url: asset.url },
				],
			}
		},
		pollExternalJobs: () => null,
		cancelExternalJobs: () => undefined,
	}))
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { seedProfiles } = await import("./test-profiles")
	await seedProfiles([
		{ id: "user-1", label: "John" },
		{ id: "other", label: "Other" },
	])
	const { saveAssetBuffer } = await import("$lib/server/chat/assets")
	photo = await runWithUserContext("user-1", () =>
		saveAssetBuffer(Buffer.from("reference"), {
			filename: "reference.png",
			mimeType: "image/png",
			source: "upload",
		}),
	)
	rerollImage = await runWithUserContext("user-1", () =>
		saveAssetBuffer(Buffer.from("original image"), {
			filename: "reroll-image.png",
			mimeType: "image/png",
			source: "tool",
			provenance: {
				tool: "generate_image",
				prompt: "Saved identity\n\nSaved olive tree prompt",
				parameters: {
					model_id: "krea",
					image_generation: frozenImage({ prompt: "Saved identity\n\nSaved olive tree prompt" }),
					prompt: "Saved olive tree prompt",
					width: 512,
					height: 512,
					steps: 8,
					guidance: 1,
					seed: 42,
					identities: [{ subject: "Clara", description: "Saved identity" }],
					style: null,
					sampler: "euler",
					scheduler: "simple",
				},
			},
		}),
	)
	rerollVideo = await runWithUserContext("user-1", () =>
		saveAssetBuffer(Buffer.from("original video"), {
			filename: "reroll-video.mp4",
			mimeType: "video/mp4",
			source: "tool",
			provenance: {
				tool: "generate_video",
				prompt: "Video identity\n\nWave",
				parameters: {
					model: "wan-remix",
					prompt: "Video identity\n\nWave",
					width: 544,
					height: 736,
					steps: 8,
					guidance: 1,
					seed: 42,
					duration_seconds: 49 / 16,
					frames: 49,
					fps: 16,
					start_frame: photo.id,
					references: [{}],
					include_audio: false,
				},
			},
		}),
	)
	sharedImage = await runWithUserContext("clara", () =>
		saveAssetBuffer(Buffer.from("shared expression"), {
			filename: "shared-image.png",
			mimeType: "image/png",
			source: "tool",
			provenance: {
				tool: "generate_image",
				job_id: "private-job",
				session_id: "private-session",
				parameters: {
					model_id: "krea",
					image_generation: frozenImage({ prompt: "Shared scene" }),
					prompt: "Shared scene",
					width: 512,
					height: 512,
					steps: 8,
					guidance: 1,
					seed: 42,
				},
			},
		}),
	)
	const { createApp } = await import("./app"),
		{ serve } = await import("./test-server")
	const app = createApp(),
		port = await new Promise<number>((resolve) => {
			server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
		})
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL: `http://127.0.0.1:${port}`, viewport: { width: 390, height: 844 } })
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
	page = await context.newPage()
	page.setDefaultTimeout(10000)
})
afterAll(async () => {
	for (const resolve of releases.values()) resolve()
	const { stopToolJobs } = await import("$lib/server/tools/jobs/service")
	await stopToolJobs()
	const { stopChatMessageQueue } = await import("$lib/server/chat/message-queue")
	stopChatMessageQueue()
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	vi.unstubAllGlobals()
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/tools/jobs/backend")
	if (root) rmSync(join(root, ".."), { recursive: true, force: true })
})
it("regenerates saved images and videos idempotently while preserving originals and ownership", async () => {
	const requestId = randomUUID(),
		path = `/api/media/${rerollImage.id}/regenerate`
	const before = await (await context.request.get(`/api/assets/${rerollImage.id}`)).body()
	const accepted = await context.request.post(path, { data: { requestId } })
	expect(accepted.status()).toBe(202)
	const job = (await accepted.json()) as MediaGenerationJob
	const retry = await context.request.post(path, { data: { requestId } })
	expect(((await retry.json()) as MediaGenerationJob).id).toBe(job.id)
	await expect.poll(() => executed.some((j) => j.id === job.id)).toBe(true)
	expect(executed.filter((j) => j.id === job.id)).toHaveLength(1)
	expect(executed.find((j) => j.id === job.id)?.args).toMatchObject({
		model: "krea",
		prompt: "Saved olive tree prompt",
		image_generation: expect.objectContaining({
			settings: expect.objectContaining({ seed: 42, width: 512, height: 512, steps: 8 }) as unknown,
		}) as unknown,
		identities: [{ subject: "Clara", description: "Saved identity" }],
	})
	expect(await (await context.request.get(`/api/assets/${rerollImage.id}`)).body()).toEqual(before)
	for (const id of [photo.id, "missing"])
		expect(
			(await context.request.post(`/api/media/${id}/regenerate`, { data: { requestId: randomUUID() } })).status(),
		).toBe(400)
	expect((await context.request.post(path, { data: { requestId: "invalid" } })).status()).toBe(400)
	const other = await browser.newContext({ baseURL: new URL(accepted.url()).origin })
	await other.request.post("/api/auth/login", { data: { userId: "other", pin: "0000" } })
	expect((await other.request.post(path, { data: { requestId: randomUUID() } })).status()).toBe(400)
	await other.close()
	releases.get(job.id)!()
	await expect
		.poll(
			async () =>
				((await (await context.request.get(`/api/media-generations/${job.id}`)).json()) as MediaGenerationJob)
					.status,
		)
		.toBe("succeeded")
	await expect.poll(() => existsSync(join(root, "users/user-1/actions", job.id + ".md"))).toBe(false)
	expect(await (await context.request.post(path, { data: { requestId } })).json()).toMatchObject({
		id: job.id,
		status: "succeeded",
	})
	expect(executed.filter((j) => j.id === job.id)).toHaveLength(1)
	const response = await context.request.post(`/api/media/${rerollVideo.id}/regenerate`, {
		data: { requestId: randomUUID() },
	})
	expect(response.status()).toBe(202)
	const video = (await response.json()) as MediaGenerationJob
	await expect.poll(() => executed.some((j) => j.id === video.id)).toBe(true)
	expect(executed.find((j) => j.id === video.id)?.args).toMatchObject({
		model: "wan-remix",
		prompt: "Video identity\n\nWave",
		entities: [],
		seed: -1,
		start_frame: photo.id,
		frames: 49,
		fps: 16,
		include_audio: false,
	})
	await context.request.delete(`/api/media-generations/${video.id}`)
})
it("regenerates an edit through edit_image with the original source and retains its receipt", async () => {
	const { saveAssetBuffer } = await import("$lib/server/chat/assets")
	const { runWithUserContext } = await import("$lib/server/core/users")
	const edited = await runWithUserContext("user-1", () =>
		saveAssetBuffer(Buffer.from("edited"), {
			filename: "edited.png",
			mimeType: "image/png",
			source: "tool",
			provenance: {
				tool: "edit_image",
				parameters: {
					model_id: "krea",
					image_generation: frozenImage({ operation: "edit", input_path: photo.id }),
					instruction: "Make the sky blue",
					input_path: photo.id,
					width: 512,
					height: 512,
					steps: 8,
					guidance: 1,
					style: { id: "softwatercolor", strength: 1 },
				},
			},
		}),
	)
	const requestId = randomUUID(),
		path = `/api/media/${edited.id}/regenerate`
	const response = await context.request.post(path, { data: { requestId } })
	expect(response.status()).toBe(202)
	const job = (await response.json()) as MediaGenerationJob
	expect(job).toMatchObject({ kind: "image", prompt: "Make the sky blue" })
	await expect.poll(() => executed.some((j) => j.id === job.id)).toBe(true)
	expect(executed.find((j) => j.id === job.id)).toMatchObject({
		name: "edit_image",
		args: {
			instruction: "Make the sky blue",
			input_path: photo.id,
			image_generation: expect.objectContaining({
				settings: expect.objectContaining({ operation: "edit" }) as unknown,
			}) as unknown,
		},
	})
	expect(executed.find((j) => j.id === job.id)!.args).not.toHaveProperty("prompt")
	const pending = (await (await context.request.get("/api/media-generations")).json()) as {
		jobs: MediaGenerationJob[]
	}
	expect(pending.jobs.find(({ id }) => id === job.id)).toMatchObject({ kind: "image" })
	releases.get(job.id)!()
	await expect
		.poll(
			async () =>
				((await (await context.request.get(`/api/media-generations/${job.id}`)).json()) as MediaGenerationJob)
					.status,
		)
		.toBe("succeeded")
	expect(await (await context.request.post(path, { data: { requestId } })).json()).toMatchObject({
		id: job.id,
		kind: "image",
		status: "succeeded",
		prompt: "Make the sky blue",
	})
	expect(executed.filter((j) => j.id === job.id)).toHaveLength(1)
})
it("offers regeneration on media cards and previews and tracks the new result", async () => {
	await page.addInitScript(() => Object.defineProperty(crypto, "randomUUID", { value: undefined }))
	await page.setViewportSize({ width: 390, height: 844 })
	await page.goto("/app/media")
	await page.getByRole("button", { name: "Regenerate with new seed: reroll-image.png", exact: true }).click()
	await expect.poll(() => executed.filter((j) => j.args.prompt === "Saved olive tree prompt").length).toBe(2)
	const job = executed.filter((j) => j.args.prompt === "Saved olive tree prompt").at(-1)!
	await page.getByRole("button", { name: "Preview reroll-image.png", exact: true }).click()
	const preview = page.getByRole("dialog")
	await preview.getByRole("button", { name: "Regenerate with new seed", exact: true }).waitFor()
	expect(await preview.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
	await preview.getByRole("button", { name: "Close preview" }).click()
	releases.get(job.id)!()
	await expect
		.poll(
			async () =>
				((await (await context.request.get(`/api/media-generations/${job.id}`)).json()) as MediaGenerationJob)
					.status,
		)
		.toBe("succeeded")
	await page.getByRole("button", { name: "Preview reference.png", exact: true }).click()
	await expect
		.poll(() => preview.getByRole("button", { name: "Regenerate with new seed", exact: true }).count())
		.toBe(0)
	await preview.getByRole("button", { name: "Close preview" }).click()
	await page.screenshot({ path: "/tmp/clara-regenerate-media.png", animations: "disabled" })
})

it("regenerates a visible shared expression without copying private chat or job context", async () => {
	const response = await context.request.post(`/api/media/${sharedImage.id}/regenerate`, {
		data: { requestId: randomUUID() },
	})
	expect(response.status()).toBe(202)
	const job = (await response.json()) as MediaGenerationJob
	await expect.poll(() => executed.some((j) => j.id === job.id)).toBe(true)
	const dispatched = executed.find((j) => j.id === job.id)!
	expect(dispatched.owner.userId).toBe("user-1")
	expect(dispatched.owner.sessionId).toBeUndefined()
	expect(dispatched.args).toMatchObject({
		prompt: "Shared scene",
		model: "krea",
		image_generation: expect.objectContaining({
			settings: expect.objectContaining({ seed: 42 }) as unknown,
		}) as unknown,
	})
	expect(JSON.stringify(dispatched.args)).not.toMatch(/private-job|private-session/)
	await context.request.delete(`/api/media-generations/${job.id}`)
})

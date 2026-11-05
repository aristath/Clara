import { existsSync, mkdirSync, mkdtempSync, rmSync, cpSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { beforeAll, afterAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import type { MediaGenerationJob, MediaGenerationCatalog, Asset } from "@clara/shared"
import { invocationFingerprint } from "$lib/server/tools/jobs/invocation"
import type { ToolJob } from "$lib/server/tools/jobs/store"
let root: string, server: ServerType, browser: Browser, context: BrowserContext, page: Page, photo: Asset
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
						prompt: String(job.args.prompt),
						job_id: job.id,
						invocation_id: `${job.owner.runId}:${job.callId}`,
						request_sha256: invocationFingerprint(job.args),
						parameters: { ...job.args, seed: 123 },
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
	const { createApp } = await import("./app"),
		{ serve } = await import("./test-server")
	const app = createApp(),
		port = await new Promise<number>((resolve) => {
			server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
		})
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL: `http://127.0.0.1:${port}`, viewport: { width: 390, height: 844 } })
	// LAN HTTP does not expose randomUUID, unlike the trustworthy loopback test origin.
	await context.addInitScript(() => {
		Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true })
	})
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
it("exposes Clara's models, rejects invalid inputs and keeps owned durable jobs idempotent", async () => {
	const catalogResponse = await context.request.get("/api/media-generations?catalog=1")
	expect(catalogResponse.status()).toBe(200)
	const catalog = (await catalogResponse.json()) as MediaGenerationCatalog
	const recipe = JSON.parse(readFileSync(join(root, "playbooks/generate-clara-image/recipe.json"), "utf8")) as {
		models: Record<string, unknown>
	}
	expect(
		catalog.models
			.filter((m) => m.kind === "image")
			.map((m) => m.id)
			.sort(),
	).toEqual(Object.keys(recipe.models).sort())
	expect(catalog.models.filter((m) => m.kind === "video")).toHaveLength(2)
	expect(catalog.models.some((m) => m.id === "qwen-image-2.1")).toBe(false)
	expect(catalog.models.find((m) => m.id === "krea")?.fields.find((f) => f.key === "adapters")).toMatchObject({
		type: "array",
		choices: expect.arrayContaining([
			expect.objectContaining({ id: "realism-engine" }) as unknown,
			expect.objectContaining({ id: "retroanime" }) as unknown,
		]) as unknown,
	})
	const input = {
		requestId: randomUUID(),
		kind: "image",
		model: "krea",
		prompt: "Olive tree",
		parameters: { width: 512, height: 512, steps: 8, adapters: [] },
	}
	for (const bad of [
		{ ...input, parameters: { width: 513 } },
		{ ...input, parameters: { include_audio: true } },
		{ ...input, parameters: { adapters: ["missing"] } },
		{ ...input, model: "qwen-image-2.1" },
		{ ...input, references: { images: [photo.id] } },
		{ ...input, references: "bad" },
		{ ...input, kind: "video", model: "wan-remix", references: {} },
	])
		expect((await context.request.post("/api/media-generations", { data: bad })).status()).toBe(400)
	const accepted = await context.request.post("/api/media-generations", { data: input })
	expect(accepted.status()).toBe(202)
	const job = (await accepted.json()) as MediaGenerationJob
	const retry = await context.request.post("/api/media-generations", { data: input })
	expect(((await retry.json()) as MediaGenerationJob).id).toBe(job.id)
	expect(
		(await context.request.post("/api/media-generations", { data: { ...input, prompt: "Changed" } })).status(),
	).toBe(400)
	await expect.poll(() => executed.some((j) => j.id === job.id)).toBe(true)
	const stored = executed.find((j) => j.id === job.id)!
	expect(stored.owner.sessionId).toBeUndefined()
	expect(stored.args.adapters).toEqual([])
	const other = await browser.newContext({
		baseURL: new URL(accepted.url()).origin,
	})
	await other.request.post("/api/auth/login", { data: { userId: "other", pin: "0000" } })
	expect((await other.request.get(`/api/media-generations/${job.id}`)).status()).toBe(404)
	expect((await other.request.delete(`/api/media-generations/${job.id}`)).status()).toBe(404)
	expect(
		((await (await other.request.get("/api/media-generations")).json()) as { jobs: MediaGenerationJob[] }).jobs,
	).toEqual([])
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
	expect(
		((await (await context.request.get("/api/media-generations")).json()) as { jobs: MediaGenerationJob[] }).jobs,
	).toEqual([])
	const completedRetry = await context.request.post("/api/media-generations", { data: input })
	expect(completedRetry.status()).toBe(202)
	expect(await completedRetry.json()).toMatchObject({
		id: job.id,
		status: "succeeded",
		assetIds: [expect.any(String)],
	})
	expect(executed.filter((j) => j.id === job.id)).toHaveLength(1)
	expect(
		(
			await context.request.post("/api/media-generations", {
				data: { ...input, prompt: "Changed after completion" },
			})
		).status(),
	).toBe(400)
})
it("creates on a phone, survives closing and reload, shows the result and supports video references and cancellation", async () => {
	await page.goto("/app/media")
	await page.getByRole("button", { name: "Create media", exact: true }).click()
	const dialog = page.getByRole("dialog")
	expect(await dialog.getByRole("button", { name: "Reference files", exact: true }).count()).toBe(0)
	await dialog.getByRole("combobox", { name: "Model", exact: true }).click()
	expect(await page.getByRole("option", { name: "Qwen Image 2.1", exact: true }).count()).toBe(0)
	await page.getByRole("option", { name: "Original Krea Turbo FP8", exact: true }).click()
	await dialog.getByRole("textbox", { name: /Prompt/ }).fill("Misty forest from the library")
	await dialog.getByRole("button", { name: "Generation options", exact: true }).click()
	await dialog.getByLabel("Steps", { exact: true }).fill("8")
	expect(await dialog.getByRole("button", { name: "Remove Realism Engine Krea2 v3.1", exact: true }).count()).toBe(0)
	await dialog.getByRole("button", { name: "Remove Soft Watercolor · Art Deco", exact: true }).click()
	await dialog.getByRole("combobox", { name: "Add adapters and styles", exact: true }).click()
	await dialog.getByRole("combobox", { name: "Add adapters and styles", exact: true }).fill("realism")
	await page.getByRole("option", { name: "Realism Engine Krea2 v3.1", exact: true }).click()
	await dialog.getByRole("combobox", { name: "Add adapters and styles", exact: true }).fill("retro")
	await page.getByRole("option", { name: "Retro Anime", exact: true }).click()
	await dialog.getByLabel("Retro Anime strength", { exact: true }).fill("0.4")
	await dialog.getByRole("combobox", { name: "Add adapters and styles", exact: true }).fill("ink wash")
	await page.getByRole("option", { name: "Darkbrush · ink wash", exact: true }).click()
	await dialog.getByLabel("Darkbrush · ink wash strength", { exact: true }).fill("0.3")
	await dialog.getByRole("button", { name: "Move Darkbrush · ink wash up", exact: true }).click()

	expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
	await expect
		.poll(async () =>
			dialog.locator(".media-create-footer").evaluate((el) => {
				const r = el.getBoundingClientRect()
				return r.top >= 0 && r.bottom <= innerHeight
			}),
		)
		.toBe(true)
	await page.screenshot({ path: "/tmp/clara-catalog-create-media-mobile.png", animations: "disabled" })
	await dialog.getByRole("button", { name: "Create image", exact: true }).click()
	await dialog.waitFor({ state: "hidden" })
	await page.reload()
	await page.getByText("Misty forest from the library", { exact: true }).waitFor()
	const jobs = (
		(await (await context.request.get("/api/media-generations")).json()) as { jobs: MediaGenerationJob[] }
	).jobs
	const job = jobs.find((j) => j.prompt === "Misty forest from the library")!
	await expect.poll(() => releases.has(job.id)).toBe(true)
	expect(executed.find((item) => item.id === job.id)?.args.adapters).toEqual([
		{ id: "realism-engine" },
		{ id: "darkbrush", strength: 0.3 },
		{ id: "retroanime", strength: 0.4 },
	])
	expect(executed.find((item) => item.id === job.id)?.args.model).toBe("krea-2-turbo-original-fp8")
	releases.get(job.id)!()
	await page.getByRole("button", { name: "Preview created-image.png", exact: true }).first().waitFor()
	await page.reload()
	await page.getByRole("button", { name: "Preview created-image.png", exact: true }).first().click()
	await dialog.locator("img").waitFor()
	await dialog.getByRole("button", { name: "Close preview" }).click()
	await page.getByRole("button", { name: "Create media", exact: true }).click()
	await dialog.locator(".mantine-SegmentedControl-label").filter({ hasText: "Video" }).click()
	await dialog.getByRole("combobox", { name: "Model", exact: true }).click()
	await page.getByRole("option", { name: "WAN Remix", exact: true }).click()
	await dialog.getByRole("combobox", { name: "Starting image", exact: true }).click()
	await page.getByRole("option", { name: "reference.png", exact: true }).click()
	await page.keyboard.press("Escape")
	await dialog.getByRole("textbox", { name: /Prompt/ }).fill("Leaves moving in the wind")
	await dialog.getByRole("button", { name: "Create video", exact: true }).click()
	await dialog.waitFor({ state: "hidden" })
	await expect.poll(() => executed.some((j) => j.args.prompt === "Leaves moving in the wind")).toBe(true)
	const video = executed.find((j) => j.args.prompt === "Leaves moving in the wind")!
	expect(video.name).toBe("generate_video")
	expect(video.args.start_frame).toBe(photo.id)
	await page.getByRole("button", { name: "Cancel video creation", exact: true }).click()
	await expect.poll(async () => (await context.request.get(`/api/media-generations/${video.id}`)).status()).toBe(404)
	await expect.poll(() => existsSync(join(root, "users/user-1/actions", video.id + ".md"))).toBe(false)
	await page.setViewportSize({ width: 1280, height: 900 })
	await page.getByRole("button", { name: "Create media", exact: true }).click()
	await dialog.getByRole("textbox", { name: /Prompt/ }).waitFor()
	await expect.poll(() => dialog.evaluate((el) => getComputedStyle(el).opacity)).toBe("1")
	await page.screenshot({ path: "/tmp/clara-catalog-create-media-desktop.png", animations: "disabled" })
})

it("shows request preparation and submission failures without uncaught errors, preserving the retry receipt", async () => {
	const pageErrors: string[] = [],
		requestIds: string[] = []
	const onError = (error: Error) => pageErrors.push(error.message)
	page.on("pageerror", onError)
	await page.route("**/api/media-generations", async (route) => {
		if (route.request().method() !== "POST") return route.continue()
		requestIds.push((route.request().postDataJSON() as { requestId: string }).requestId)
		await route.fulfill({ status: 400, json: { error: "Image service unavailable" } })
	})
	try {
		await page.goto("/app/media")
		await page.getByRole("button", { name: "Create media", exact: true }).click()
		const dialog = page.getByRole("dialog")
		await dialog.getByRole("textbox", { name: "Prompt", exact: true }).fill("An HTTP request check")
		await page.evaluate(() =>
			Object.defineProperty(globalThis.crypto, "getRandomValues", { value: undefined, configurable: true }),
		)
		await dialog.getByRole("button", { name: "Create image", exact: true }).click()
		await dialog
			.getByRole("alert")
			.getByText("Random request identifiers are unavailable in this browser.", { exact: true })
			.waitFor()
		expect(requestIds).toHaveLength(0)
		expect(pageErrors).toEqual([])
		await page.reload()
		await page.getByRole("button", { name: "Create media", exact: true }).click()
		await dialog.getByRole("textbox", { name: "Prompt", exact: true }).fill("An HTTP request check")
		const create = dialog.getByRole("button", { name: "Create image", exact: true })
		await create.click()
		await dialog.getByRole("alert").getByText("Image service unavailable", { exact: true }).waitFor()
		await create.click()
		await expect.poll(() => requestIds.length).toBe(2)
		await dialog.getByRole("alert").getByText("Image service unavailable", { exact: true }).waitFor()
		expect(requestIds[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
		expect(requestIds[1]).toBe(requestIds[0])
		await dialog.getByRole("textbox", { name: "Prompt", exact: true }).fill("A changed HTTP request check")
		await create.click()
		await expect.poll(() => requestIds.length).toBe(3)
		expect(requestIds[2]).not.toBe(requestIds[0])
		expect(pageErrors).toEqual([])
	} finally {
		await page.unrouteAll({ behavior: "wait" })
		page.off("pageerror", onError)
	}
})

it("starts a fresh video request each time an image card action is opened", async () => {
	await page.goto("/app/media")
	const action = page.getByRole("button", { name: "Create video from reference.png", exact: true })
	await action.click()
	const dialog = page.getByRole("dialog")
	await dialog.getByRole("button", { name: "Create video", exact: true }).waitFor()
	await dialog.locator(".mantine-SegmentedControl-label").filter({ hasText: "Image" }).click()
	await dialog.getByRole("button", { name: "Create image", exact: true }).waitFor()
	await page.keyboard.press("Escape")
	await dialog.waitFor({ state: "hidden" })
	await action.click()
	await dialog.getByRole("button", { name: "Create video", exact: true }).waitFor()
	await dialog.getByRole("combobox", { name: "Starting image", exact: true }).waitFor()
	await dialog.locator(".mantine-Pill-label").filter({ hasText: "reference.png" }).waitFor()
	await dialog.getByRole("textbox", { name: "Prompt", exact: true }).fill("Animate this source")
	await expect.poll(() => dialog.getByRole("button", { name: "Create video", exact: true }).isEnabled()).toBe(true)
	await page.keyboard.press("Escape")
})

it("passes empty and selected video identities as entities to the unified generation tool", async () => {
	const catalog = (await (
		await context.request.get("/api/media-generations?catalog=1")
	).json()) as MediaGenerationCatalog
	expect(catalog.identities.length).toBeGreaterThan(0)
	for (const selection of [[], [catalog.identities[0]]]) {
		const response = await context.request.post("/api/media-generations", {
			data: {
				requestId: randomUUID(),
				kind: "video",
				model: "minimax-h3",
				prompt: "A boat",
				parameters: {},
				identities: selection,
			},
		})
		expect(response.status()).toBe(202)
		const job = (await response.json()) as MediaGenerationJob
		await expect.poll(() => executed.some((item) => item.id === job.id)).toBe(true)
		const queued = executed.find((item) => item.id === job.id)!
		expect(queued.args.entities).toEqual(selection)
		expect(queued.args).not.toHaveProperty("identities")
		await context.request.delete(`/api/media-generations/${job.id}`)
	}
})

it("retains damaged image definitions as unavailable while healthy video creation remains available", async () => {
	const path = join(root, "playbooks/generate-clara-image/adapters.json")
	const original = readFileSync(path, "utf8")
	try {
		writeFileSync(path, "damaged")
		const response = await context.request.get("/api/media-generations?catalog=1")
		expect(response.status()).toBe(200)
		const catalog = (await response.json()) as MediaGenerationCatalog
		expect(catalog.models.find((model) => model.id === "krea")?.available).toBe(false)
		expect(catalog.models.find((model) => model.id === "wan-remix")?.available).toBe(true)
		expect(catalog.warnings.some((message) => message.includes("needs repair"))).toBe(true)
	} finally {
		writeFileSync(path, original)
	}
})

it("accepts ordered style combinations and normalizes equivalent strength inputs", async () => {
	const input = {
		requestId: randomUUID(),
		kind: "image",
		model: "krea",
		prompt: "Combined styles",
		parameters: {
			adapters: [
				{ id: "retroanime", strength: "0.4" },
				{ id: "darkbrush", strength: 0.3 },
			],
		},
	}
	expect(
		(
			await context.request.post("/api/media-generations", {
				data: { ...input, parameters: { adapters: [{ id: "retroanime", strength: 3 }] } },
			})
		).status(),
	).toBe(400)
	const accepted = await context.request.post("/api/media-generations", { data: input })
	expect(accepted.status()).toBe(202)
	const job = (await accepted.json()) as MediaGenerationJob
	await expect.poll(() => releases.has(job.id)).toBe(true)
	expect(executed.find((item) => item.id === job.id)?.args.adapters).toEqual([
		{ id: "retroanime", strength: 0.4 },
		{ id: "darkbrush", strength: 0.3 },
	])
	releases.get(job.id)!()
})

import { startTestPhoneDisplay } from "../../../server/native-display-test-support"
import { createServer } from "node:http"
import { once } from "node:events"
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs"
import { join } from "node:path"
import { beforeAll, afterAll, afterEach, beforeEach, expect, it, vi } from "vitest"
import { PLAYBOOKS_DIR } from "../core/paths"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { startToolJobs, stopToolJobs, waitForToolJob } from "../tools/jobs/service"
import { readPlaybookQueueRuntimeState } from "../playbooks/queue-worker"
import { settingsMutation } from "../core/settings-engine"
import type {
	MediaGenerationJob,
	MediaGenerationCatalog,
	MediaGenerationRequest,
} from "../../../../apps/clara-ui/src/browser/index.js"
import { userDataDir } from "../core/users"
import { loadDeviceSettings } from "../core/settings"
import { nativeRuntime } from "../../../server/native-playbook-test-support"
import { domainTransport, domainQueryAsync, executionHostIdentity, domainObservations } from "../core/domain-client"
import { GoTransportError, decodeGoReply } from "../core/go-engine"
import { interceptTestCoreEffect, restartTestCoreOwner } from "../../../server/test-core-owner"

const fixture = vi.hoisted(() => ({ directory: "", failures: [] as unknown[] }))
vi.mock("../core/app-root", async (original) => {
	const actual = await original<typeof import("../core/app-root")>()
	const { mediaTestApp } = await import("../../../server/native-video-test-support")
	fixture.directory = mediaTestApp(actual.appRoot())
	return { ...actual, appRoot: () => fixture.directory }
})

let healthChecks = 0
const video = createServer((request, response) => {
	expect(request.method).toBe("GET")
	expect(request.url).toBe("/health")
	healthChecks++
	response.writeHead(200, { "Content-Type": "application/json" })
	response.end(
		JSON.stringify({
			models: { "minimax-h3": { ready: true, samplers: ["controlled-sampler"] }, "wan-remix": { ready: false } },
		}),
	)
})
const imageDirectory = join(PLAYBOOKS_DIR, "generate-clara-image")
beforeAll(async () => {
	mkdirSync(userDataDir(), { recursive: true })
	interceptTestCoreEffect((request) => {
		const pending = (
			request.args as { pending?: { toolInvocation?: { name?: string }; completed?: unknown } } | undefined
		)?.pending
		if (pending?.toolInvocation?.name === "generate_image" && pending.completed)
			fixture.failures.push(pending.completed)
		return Promise.resolve()
	})
	video.listen(0, "127.0.0.1")
	await once(video, "listening")
	const address = video.address()
	if (!address || typeof address === "string") throw new Error("Controlled video service did not listen")
	writeFileSync(
		join(fixture.directory, "data/runtime.json"),
		JSON.stringify({ services: { videoBaseUrl: `http://127.0.0.1:${address.port}` } }),
	)
	mkdirSync(imageDirectory, { recursive: true })
	for (const [name, value] of Object.entries({
		"playbook.json": { name: "Controlled image catalog", runAs: "caller" },
		"tools.json": {
			generate_image: {
				type: "function",
				function: {
					name: "generate_image",
					parameters: {
						type: "object",
						properties: {
							model: { type: "string" },
							prompt: { type: "string" },
							width: { type: "integer" },
						},
					},
				},
			},
		},
		"recipe.json": {
			default_model: "sketch",
			models: { sketch: { name: "Sketch", pipeline: "drawing" } },
			pipelines: {
				drawing: {
					describe: "ready.sh",
					config: "drawing.json",
					prepare: "prepare.sh",
					render: "render.sh",
					files: [],
				},
			},
		},
		"drawing.json": {
			operations: ["generate"],
			defaults: { width: 128 },
			fields: [{ key: "width", label: "Width", min: 64, max: 1024, step: 32 }],
			properties: { generate: { width: { type: "integer" } } },
		},
	}))
		writeFileSync(join(imageDirectory, name), JSON.stringify(value))

	const pixels = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII="
	const render = `printf x >> '${join(imageDirectory, "renders")}'\nprintf '%s' '${pixels}' | base64 -d > output.png\nprintf '%s' '{"path":"output.png","mimeType":"image/png","job_id":"controlled-pipeline","parameters":{"seed":42}}'\n`
	const args = {
		operation: "generate",
		prompt: "Controlled pipeline scene",
		model_id: "sketch",
		filename: "controlled.png",
		alt: "Controlled image",
		pipeline: { id: "drawing", render: "render.sh", sources: { "render.sh": render } },
		settings: { model_id: "sketch" },
		parameters: { prompt: "Controlled pipeline scene" },
	}
	writeFileSync(
		join(imageDirectory, "playbook.js"),
		`await run("hold.sh",{timeout:10}); const args=${JSON.stringify(args)}; args.prompt=process.env.prompt; args.parameters.prompt=args.prompt; args.parameters.image_generation={pipeline:args.pipeline,settings:args.settings,parameters:{prompt:args.prompt}}; await finish(await renderImage(args));`,
	)

	writeFileSync(
		join(imageDirectory, "hold.sh"),
		'printf x >> "$(dirname "$0")/hold-entered"\nwhile [ ! -e "$(dirname "$0")/release" ]; do sleep 0.02; done\nprintf accepted\n',
	)
	await settingsMutation("write-device", {
		value: { ...loadDeviceSettings(), defaultModel: "fixture-model", mcpServers: [] },
	})
	writeFileSync(
		join(imageDirectory, "ready.sh"),
		'test "$OPERATION" = describe || exit 1\nprintf x >> "$(dirname "$0")/ready-count"\nprintf \'{"sketch":true}\'\n',
	)
})
afterAll(async () => {
	interceptTestCoreEffect()
	await new Promise<void>((resolve, reject) => video.close((error) => (error ? reject(error) : resolve())))
	rmSync(fixture.directory, { recursive: true, force: true })
})

it("serves the native public catalog with an actual controlled readiness process", async () => {
	const catalog = await mediaGenerationCatalog()
	expect(catalog.defaults).toEqual({ image: "sketch", video: "wan-remix" })
	expect(catalog.models.find((model) => model.id === "sketch")).toEqual({
		id: "sketch",
		name: "Sketch",
		kind: "image",
		available: true,
		defaults: { width: 128 },
		fields: [{ key: "width", label: "Width", min: 64, max: 1024, step: 32, type: "integer" }],
		references: { images: 0, videos: 0, audios: 0, total: 0 },
	})
	expect(catalog.models.find((model) => model.id === "minimax-h3")).toMatchObject({
		available: true,
		fields: expect.arrayContaining([
			{ key: "sampler", label: "Sampler", type: "string", options: ["controlled-sampler"] },
		]) as unknown,
	})
	expect(catalog.models.find((model) => model.id === "wan-remix")?.available).toBe(false)
	expect(catalog.warnings).toEqual([])
	expect(healthChecks).toBe(1)
	expect(readFileSync(join(imageDirectory, "ready-count"), "utf8")).toBe("x")
})

beforeEach(async () => {
	for (const name of ["release", "hold-entered", "renders"]) rmSync(join(imageDirectory, name), { force: true })
	startToolJobs()
	await domainQueryAsync({ domain: "execution-host", command: "start", executionHost: executionHostIdentity })
})
const creations: string[] = []
function publicGeneration<T>(method: string, path: string, value?: unknown, user = "user-1") {
	return domainQueryAsync<T>({ domain: "_test-http", method, path, value, user })
}
async function generationResult<T>(method: string, path: string, value?: unknown): Promise<T> {
	const reply = await publicGeneration<T>(method, path, value)
	return decodeGoReply({ ...reply, value: reply.result })
}
const mediaGenerationCatalog = () => generationResult<MediaGenerationCatalog>("GET", "/api/media-generations?catalog=1")
const createMediaGeneration = (request: MediaGenerationRequest) =>
	generationResult<MediaGenerationJob>("POST", "/api/media-generations", request)
const mediaGenerationJob = (id: string) => generationResult<MediaGenerationJob>("GET", `/api/media-generations/${id}`)
const mediaGenerationJobs = async () =>
	(await generationResult<{ jobs: MediaGenerationJob[] }>("GET", "/api/media-generations")).jobs

afterEach(async () => {
	if (creations.length) {
		const waiting = Promise.all(creations.splice(0).map((id) => waitForToolJob(id, undefined, 5000)))
		writeFileSync(join(imageDirectory, "release"), "")
		await waiting
	}
	await vi.waitFor(() => expect(readPlaybookQueueRuntimeState().activePlaybookRuns).toEqual([]))
	await stopToolJobs()
})

it("prepares creation options and admits a canonical Go queue job", async () => {
	const creation = await createMediaGeneration({
		requestId: "00000000-0000-0000-0000-000000000001",
		kind: "image",
		model: "sketch",
		prompt: "Scene",
		parameters: { width: "128" },
	})
	creations.push(creation.id)
	const job = getToolJobStore().get(creation.id)
	expect(job).toMatchObject({
		name: "generate_image",
		args: { model: "sketch", prompt: "Scene", width: 128 },
		callId: "create",
		owner: { userId: "user-1", runId: "media-library:00000000-0000-0000-0000-000000000001" },
		dependencies: [],
	})
	expect(creation).toEqual({
		id: creation.id,
		kind: "image",
		model: "sketch",
		prompt: "Scene",
		status: "queued",
		createdAt: job!.createdAt,
		updatedAt: job!.createdAt,
		assetIds: [],
		error: null,
	})
	await vi.waitFor(
		() =>
			expect(
				existsSync(join(imageDirectory, "hold-entered")),
				JSON.stringify({ runs: nativeRuntime.listPlaybookRuns(), failures: fixture.failures }),
			).toBe(true),
		{ timeout: 3000 },
	)
	expect(await mediaGenerationJob(creation.id)).toMatchObject({
		id: creation.id,
		status: "running",
		prompt: "Scene",
		model: "sketch",
	})
	expect(await mediaGenerationJobs()).toEqual([expect.objectContaining({ id: creation.id, status: "running" })])
})

it("rejects invalid creation options in Go before enqueueing", async () => {
	await expect(
		createMediaGeneration({
			requestId: "00000000-0000-0000-0000-000000000002",
			kind: "image",
			model: "sketch",
			prompt: "Scene",
			parameters: { width: 99 },
		}),
	).rejects.toThrow("Width must be a multiple of 32")
	expect(
		getToolJobStore()
			.list()
			.some((job) => job.owner.runId === "media-library:00000000-0000-0000-0000-000000000002"),
	).toBe(false)
})

it("owns the public catalog and creation routes, isolates profiles and stops the same canonical job", async () => {
	startToolJobs()
	await domainQueryAsync({ domain: "execution-host", command: "start", executionHost: executionHostIdentity })
	const catalog = await publicGeneration<MediaGenerationCatalog>("GET", "/api/media-generations?catalog=1")
	expect(catalog.status).toBe(200)
	expect(catalog.headers?.["Cache-Control"]).toBe("no-store")
	expect(catalog.result.defaults.image).toBe("sketch")
	const request = {
		requestId: "00000000-0000-0000-0000-000000000004",
		kind: "image",
		model: "sketch",
		prompt: "Public scene",
		parameters: { width: "128" },
	}
	const created = await publicGeneration<MediaGenerationJob>("POST", "/api/media-generations", request)
	expect(created).toMatchObject({
		status: 202,
		result: { kind: "image", model: "sketch", prompt: "Public scene", status: "queued" },
	})
	const id = created.result.id
	creations.push(id)
	await vi.waitFor(
		() =>
			expect(
				existsSync(join(imageDirectory, "hold-entered")),
				JSON.stringify({
					failures: fixture.failures,
					jobs: getToolJobStore().list(),
					active: domainObservations().active.map(({ domain, command, user, id, runId, stage }) => ({
						domain,
						command,
						user,
						id,
						runId,
						stage,
					})),
					queue: readPlaybookQueueRuntimeState(),
					runs: nativeRuntime.listPlaybookRuns(),
				}),
			).toBe(true),
		{ timeout: 3000 },
	)
	expect(await publicGeneration("GET", `/api/media-generations/${id}`)).toMatchObject({
		status: 200,
		headers: { "Cache-Control": "no-store" },
		result: { id, status: "running" },
	})
	expect(await publicGeneration("GET", "/api/media-generations")).toMatchObject({
		status: 200,
		result: { jobs: [{ id, status: "running" }] },
	})
	expect(await publicGeneration("GET", `/api/media-generations/${id}`, undefined, "user-2")).toMatchObject({
		status: 404,
		error: "Creation not found",
	})
	expect(await publicGeneration("DELETE", `/api/media-generations/${id}`, undefined, "user-2")).toMatchObject({
		status: 404,
		error: "Creation not found",
	})
	expect(getToolJobStore().get(id)?.cancelRequested).toBe(false)
	const completion = waitForToolJob(id, undefined, 5000)
	expect(await publicGeneration("DELETE", `/api/media-generations/${id}`)).toMatchObject({
		status: 200,
		result: { id },
	})
	expect(await completion).toMatchObject({ ok: false })
	creations.splice(creations.indexOf(id), 1)
})

it("recovers an accepted public creation after Core death and a lost HTTP reply without executing twice", async () => {
	const actual = domainTransport.async
	let release!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	let accepted: { id: string } | undefined
	let interrupted = false

	const transport = vi
		.spyOn(domainTransport, "async")
		.mockImplementation(async <T>(input: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
			const result = await actual<T>(input, signal)
			if (
				input.domain === "_test-http" &&
				input.method === "POST" &&
				input.path === "/api/media-generations" &&
				!interrupted
			) {
				interrupted = true
				accepted = (result as { result: { id: string } }).result
				await gate
				throw new GoTransportError("Controlled loss of an accepted creation reply")
			}
			return result
		})
	const creation = createMediaGeneration({
		requestId: "00000000-0000-0000-0000-000000000003",
		kind: "image",
		model: "sketch",
		prompt: "Surviving scene",
		parameters: {},
	})
	const outcome = creation.catch((error: unknown) => error)
	try {
		await vi.waitFor(() => expect(accepted?.id).toBeTruthy())
		await vi.waitFor(
			() =>
				expect(
					existsSync(join(imageDirectory, "hold-entered")),
					JSON.stringify({
						failures: fixture.failures,
						jobs: getToolJobStore().list(),
						active: domainObservations().active.map(({ domain, command, user, id, runId, stage }) => ({
							domain,
							command,
							user,
							id,
							runId,
							stage,
						})),
						queue: readPlaybookQueueRuntimeState(),
						runs: nativeRuntime.listPlaybookRuns(),
					}),
				).toBe(true),
			{ timeout: 3000 },
		)
		const before = getToolJobStore().get(accepted!.id)
		expect(before).toMatchObject({ status: "running", args: { prompt: "Surviving scene" } })
		const restarted = await restartTestCoreOwner("SIGKILL")
		expect(restarted.after).not.toBe(restarted.before)

		release()
		expect(await outcome).toMatchObject({
			id: accepted!.id,
			kind: "image",
			model: "sketch",
			prompt: "Surviving scene",
			status: "running",
			assetIds: [],
			error: null,
		})
		const waiting = waitForToolJob(accepted!.id, undefined, 5000)
		writeFileSync(join(imageDirectory, "release"), "")
		expect(await waiting).toMatchObject({ ok: true, text: expect.stringContaining("Generated image.") as unknown })
		await vi.waitFor(() => expect(getToolJobStore().get(accepted!.id)).toBeNull())
		expect(readFileSync(join(imageDirectory, "hold-entered"), "utf8")).toBe("x")
		expect(readFileSync(join(imageDirectory, "renders"), "utf8")).toBe("x")
		const saved = await mediaGenerationJob(accepted!.id)
		expect(saved).toMatchObject({
			id: accepted!.id,
			status: "succeeded",
			prompt: "Surviving scene",
			model: "sketch",
			assetIds: [expect.any(String)],
		})
		const regenerated = await publicGeneration<MediaGenerationJob>(
			"POST",
			`/api/media/${saved.assetIds[0]}/regenerate`,
			{ requestId: "00000000-0000-0000-0000-000000000005" },
		)
		expect(regenerated).toMatchObject({
			status: 202,
			result: { kind: "image", model: "sketch", prompt: "Surviving scene" },
		})
		creations.push(regenerated.result.id)
		expect(getToolJobStore().get(regenerated.result.id)?.args).toMatchObject({
			model: "sketch",
			prompt: "Surviving scene",
			image_generation: {
				pipeline: { id: "drawing", render: "render.sh" },
				settings: { model_id: "sketch" },
				parameters: { prompt: "Surviving scene", seed: 42 },
			},
		})
		expect(
			getToolJobStore()
				.list()
				.some((job) => job.owner.runId === "media-library:00000000-0000-0000-0000-000000000003"),
		).toBe(false)
	} finally {
		release()
		writeFileSync(join(imageDirectory, "release"), "")
		await outcome
		transport.mockRestore()
	}
}, 15000)

let phone: Awaited<ReturnType<typeof startTestPhoneDisplay>>
beforeAll(async () => {
	phone = await startTestPhoneDisplay({ online: true, mode: "media" })
})
afterAll(async () => {
	await phone?.close()
})

import { serializePlaybookInputs } from "@clara/shared"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import type { SlmOptions } from "$lib/server/integrations/slm"
import type { ToolResult } from "$lib/server/tools/types"

let root: string
let selection = "default"
let settingSelection: string | undefined
const settingChoices = new Map<string, string>()
let reasoningLevels = ["low", "medium", "xhigh"]
let defaultReasoningEffort = "medium"
const requests: SlmOptions[] = []
const workspaces: string[] = []
const catalogues: { id: string; description: string }[][] = []
const ids: Record<string, string> = {}
const entityIds: Record<string, string[]> = {}
const entitySelections = new Map<string, string[]>()
const assetPaths: Record<string, string> = {}
const directTools: { runId: string; name: string; args: Record<string, unknown> }[] = []
const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
	"base64",
)
const generations: import("$lib/server/integrations/imagegen").ImageGenerationInput[] = []
const mp4 = Buffer.from(
	"AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAM6bW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAPoAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAmR0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAPoAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAACAAAAAgAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAD6AAAAAAABAAAAAAHcbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAwAAAADABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABh21pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAUdzdGJsAAAAt3N0c2QAAAAAAAAAAQAAAKdhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAACAAIABIAAAASAAAAAAAAAABFUxhdmM2Mi4yOC4xMDMgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAALWF2Y0MBQsAK/+EAFmdCwAraJbARAAADAAEAAAMAMA8SJqABAARozg/IAAAAEHBhc3AAAAABAAAAAQAAABRidHJ0AAAAAAAAUqAAAAAAAAAAGHN0dHMAAAAAAAAAAQAAAAYAAAIAAAAAFHN0c3MAAAAAAAAAAQAAAAEAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAYAAAABAAAALHN0c3oAAAAAAAAAAAAAAAYAAAJoAAAACQAAAAkAAAAJAAAACQAAAAkAAAAUc3RjbwAAAAAAAAABAAADagAAAGJ1ZHRhAAAAWm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALWlsc3QAAAAlqXRvbwAAAB1kYXRhAAAAAQAAAABMYXZmNjIuMTIuMTAzAAAACGZyZWUAAAKdbWRhdAAAAlQGBf//UNxF6b3m2Ui3lizYINkj7u94MjY0IC0gY29yZSAxNjUgcjMyMjIgYjM1NjA1YSAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjUgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0wIHJlZj0xIGRlYmxvY2s9MDowOjAgYW5hbHlzZT0wOjAgbWU9ZGlhIHN1Ym1lPTAgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MCBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTAgOHg4ZGN0PTAgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9MCB0aHJlYWRzPTEgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0wIHdlaWdodHA9MCBrZXlpbnQ9MjUwIGtleWludF9taW49MjQgc2NlbmVjdXQ9MCBpbnRyYV9yZWZyZXNoPTAgcmM9Y3JmIG1idHJlZT0wIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTAAgAAAAAxliIQ6JigACQLJ114AAAAFQZogJosAAAAFQZpAKosAAAAFQZpgKosAAAAFQZqAKosAAAAFQZqgKos=",
	"base64",
)
const videoGenerations: import("$lib/server/integrations/videogen").VideoRequest[] = []
const videoReceipts = new Map<string, import("$lib/server/integrations/videogen").VideoJob>()
const videoCancellations: string[] = []
let holdVideo = false
let unknownVideo = false
let videoPollFailures = 0
let denyVideo = false
let denyGeneration = false
let unknownGeneration = false

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "clara-identity-seeds-"))
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		USERS_DIR: join(root, "users"),
		PLAYBOOKS_DIR: join(root, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	vi.doMock("$lib/server/core/settings", async () => ({
		...(await vi.importActual<typeof import("$lib/server/core/settings")>("$lib/server/core/settings")),
		loadSettings: () =>
			Promise.resolve({
				llmBaseUrl: "http://unused/v1",
				llmApiKey: "local",
				defaultModel: "fixture",
				reasoningLevels,
				defaultReasoningEffort,
				contextSize: 250_000,
				workspace: root,
				mcpServers: [],
				toolPermissions: {
					profiles: {
						playbooks: {
							default: "allow",
							tools: {
								...(denyGeneration ? { generate_image: "deny" } : {}),
								...(denyVideo ? { generate_video: "deny" } : {}),
							},
							common: ["write_file"],
						},
					},
				},
			}),
	}))
	vi.doMock("$lib/server/integrations/llm", async () => ({
		...(await vi.importActual<typeof import("$lib/server/integrations/llm")>("$lib/server/integrations/llm")),
		createLLMClient: () => ({
			chat: {
				completions: {
					create: () => {
						throw new Error("Reference selectors must not call the main LLM")
					},
				},
			},
		}),
	}))
	vi.doMock("$lib/server/integrations/slm", async () => ({
		...(await vi.importActual<typeof import("$lib/server/integrations/slm")>("$lib/server/integrations/slm")),
		callSlm: (request: SlmOptions) => {
			requests.push(structuredClone(request))
			const content = request.prompt
			const artifacts = join(root, "playbooks/artifacts/identity-seeds")
			const workspace = readdirSync(artifacts)
				.map((dir) => join(artifacts, dir))
				.filter((dir) => existsSync(join(dir, "available-images.json")))
				.sort(
					(a, b) =>
						statSync(join(a, "available-images.json")).mtimeMs -
						statSync(join(b, "available-images.json")).mtimeMs,
				)
				.at(-1)!
			const catalogue = JSON.parse(readFileSync(join(workspace, "available-images.json"), "utf8")) as {
				id: string
				description: string
			}[]
			const sceneMatch = /Scene prompt, as a JSON string:\n("[^\n]+")/.exec(content)
			if (!sceneMatch) throw new Error("Scene prompt missing")
			const scene = JSON.parse(sceneMatch[1]) as string
			const isSetting = content.startsWith("Decide whether")
			const words = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"]
			const count = words.indexOf(/Select exactly (\w+)/.exec(content)?.[1] ?? "two") + 1
			const isClara = catalogue.some((image) => image.id === ids.best)
			const pool = Object.entries(entityIds).find(([, ids]) =>
				ids.some((id) => catalogue.some((image) => image.id === id)),
			)
			const label = (id: string) => `REF${catalogue.findIndex((image) => image.id === id) + 1}`
			const output = isSetting
				? (settingSelection ?? (settingChoices.has(scene) ? label(settingChoices.get(scene)!) : "NONE"))
				: !isClara
					? (entitySelections.get(pool![0]) ?? [...pool![1]].reverse()).slice(0, count).map(label).join(", ")
					: selection === "default"
						? [ids.third, ids.zero, ids.best].slice(0, count).map(label).join(", ")
						: selection
			workspaces.push(workspace)
			catalogues.push(catalogue.map(({ id, description }) => ({ id, description })))
			return Promise.resolve({ model: "slm-fixture", output, finish_reason: "stop", elapsed_ms: 1 })
		},
	}))
	vi.doMock("$lib/server/observability/run-logs", () => ({
		startRunLog: (_id: string, _name: string, runId: string) => ({
			runId,
			runDir: join(root, "logs", runId),
			log: (event: { eventType: string; toolName?: string; content?: string }) => {
				if (event.eventType === "orchestrator_tool" && event.toolName)
					directTools.push({
						runId,
						name: event.toolName,
						args: JSON.parse(event.content ?? "{}") as Record<string, unknown>,
					})
			},
			stepLogPath: () => "",
			flush: () => Promise.resolve(),
			finish: () => Promise.resolve(),
		}),
	}))
	vi.doMock("$lib/server/integrations/imagegen", async () => {
		const original = await vi.importActual<typeof import("$lib/server/integrations/imagegen")>(
			"$lib/server/integrations/imagegen",
		)
		return {
			...original,
			generateImage: (input: import("$lib/server/integrations/imagegen").ImageGenerationInput) => {
				generations.push(input)
				if (unknownGeneration)
					throw new original.ImageOutcomeUnknownError(
						"Image backend result is uncertain; do not resubmit",
						"uncertain-image-job",
					)
				return Promise.resolve({ buffer: png, jobId: `fixture-image-${generations.length}` })
			},
		}
	})
	vi.doMock("$lib/server/integrations/videogen", async () => ({
		...(await vi.importActual<typeof import("$lib/server/integrations/videogen")>(
			"$lib/server/integrations/videogen",
		)),
		submitVideo: (input: import("$lib/server/integrations/videogen").VideoRequest) => {
			videoGenerations.push(structuredClone(input))
			const directory = join(root, "video-backend", input.id)
			mkdirSync(directory, { recursive: true })
			writeFileSync(join(directory, "video.mp4"), mp4)
			writeFileSync(join(directory, "frame.png"), png)
			writeFileSync(join(directory, "prompt.txt"), input.prompt + "\n")
			writeFileSync(join(directory, "settings.json"), JSON.stringify(input))
			const job: import("$lib/server/integrations/videogen").VideoJob = {
				id: input.id,
				status: "queued",
				result: {
					video_path: join(directory, "video.mp4"),
					thumbnail_path: join(directory, "frame.png"),
					report_path: join(directory, "report.json"),
					width: input.width,
					height: input.height,
					duration_seconds: input.duration_seconds,
					include_audio: input.include_audio,
				},
			}
			videoReceipts.set(input.id, job)
			return Promise.resolve(job)
		},
		videoJobStatus: (id: string) => {
			const job = videoReceipts.get(id)
			if (!job) return Promise.resolve(null)
			if (videoPollFailures > 0) {
				videoPollFailures--
				return Promise.reject(new Error("Temporary video observation failure"))
			}
			if (job.status === "queued" && !holdVideo) {
				job.status = unknownVideo ? "unknown" : "succeeded"
				if (unknownVideo) job.error = "Video result is uncertain"
			}
			return Promise.resolve(structuredClone(job))
		},
		cancelVideo: (id: string) => {
			videoCancellations.push(id)
			const job = videoReceipts.get(id)
			if (job) job.status = "cancelled"
			return Promise.resolve()
		},
	}))
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { saveAssetBuffer, getAssetPath } = await import("$lib/server/chat/assets")
	const { updateMedia } = await import("$lib/server/chat/media-library")
	const { mediaCatalog } = await import("$lib/server/chat/media-catalog")
	await runWithUserContext("user-1", async () => {
		const fixtures = [
			["best", ["identity-seed", "writing", "seated", "side-braid"], "image/png", 1],
			["second", ["identity-seed", "writing", "seated"], "image/png", 2],
			["third", ["identity-seed", "seated"], "image/png", 3],
			["fourth", ["identity-seed", "writing"], "image/png", 2],
			["zero", ["identity-seed", "unrelated"], "image/png", 5],
			["unscoped", ["writing", "seated", "side-braid", "unscoped-only"], "image/png", 6],
			["audio", ["identity-seed", "writing", "seated", "side-braid", "audio-only"], "audio/wav", 7],
		] as const
		for (const [name, tags, mimeType, createdAt] of fixtures) {
			const asset = await saveAssetBuffer(
				mimeType === "image/png" ? Buffer.concat([png, Buffer.from(name)]) : Buffer.from(name),
				{
					filename: `${name}.${mimeType === "image/png" ? "png" : "wav"}`,
					mimeType,
					source: "upload",
				},
			)
			ids[name] = asset.id
			assetPaths[name] = getAssetPath(asset.id)!
			await updateMedia(asset.id, {
				tags: [...tags],
				people: ["Clara"],
				description:
					(
						{
							best: "Clara seated at a desk, writing in a notebook, viewed from the side.",
							second: "Clara wearing a cream blouse, writing with both hands visible.",
							third: "Clara smiling softly in a three-quarter view, with a clear face and a side braid.",
							fourth: "Clara bending over her notebook, face partly hidden.",
							zero: "Clear close-up portrait of Clara, looking toward the camera, auburn hair framing her face.",
						} as Record<string, string>
					)[name] ?? `${name} reference`,
			})
			mediaCatalog().update(asset.id, { createdAt })
		}
		for (const [name, description, people, tags] of [
			[
				"house-table",
				"Wooden dining table with woven chairs, a mug and bread box. Fridge and coffee machines behind.",
				["house"],
				["identity-seed", "table", "coffee-machine"],
			],
			[
				"house-sink",
				"Kitchen with a sink, countertop oven, red kettle, gray cabinets and teal tiles.",
				["house"],
				["identity-seed", "sink", "kitchen"],
			],
			[
				"house-garden",
				"Garden patio with a hanging wicker chair beneath leafy trees beside a stone path.",
				["house"],
				["identity-seed", "garden", "hanging-chair"],
			],
			["house-untagged", "Kitchen sink reference without the seed tag.", ["house"], ["sink"]],
			[
				"other-character",
				"Someone else with a clear face, seated at a desk.",
				["other"],
				["identity-seed", "writing", "seated"],
			],
			["unassigned", "Clara portrait without a person label.", [], ["identity-seed"]],
		] as const) {
			const asset = await saveAssetBuffer(Buffer.concat([png, Buffer.from(name)]), {
				filename: `${name}.png`,
				mimeType: "image/png",
				source: "upload",
			})
			ids[name] = asset.id
			assetPaths[name] = getAssetPath(asset.id)!
			await updateMedia(asset.id, { description, people: [...people], tags: [...tags] })
		}
	})
	const localRegistry = join(root, "users/user-1/reference-entities.json")
	writeFileSync(
		localRegistry,
		JSON.stringify({
			version: 1,
			entities: Array.from({ length: 10 }, (_, index) => ({
				id: `dog-${index + 1}`,
				name: `Dog ${index + 1}`,
				person: `Dog ${index + 1}`,
				aliases: index === 0 ? ["Pup"] : [],
				kind: "dog",
			})),
		}),
	)
	await runWithUserContext("user-1", async () => {
		for (const person of ["John", "Mary", ...Array.from({ length: 9 }, (_, i) => `Dog ${i + 1}`)]) {
			entityIds[person] = []
			const count = person === "Dog 1" || person === "Dog 2" ? 3 : 2
			for (let index = 0; index < count; index++) {
				const asset = await saveAssetBuffer(Buffer.concat([png, Buffer.from(`${person}-${index}`)]), {
					filename: `${person}-${index}.png`,
					mimeType: "image/png",
					source: "upload",
				})
				entityIds[person].push(asset.id)
				assetPaths[asset.id] = getAssetPath(asset.id)!
				await updateMedia(asset.id, {
					people: [person],
					tags: ["identity-seed"],
					description: person.startsWith("Dog")
						? `${person} with distinctive coat markings, muzzle and ears, viewpoint ${index}.`
						: `${person} portrait, visible face and hair.`,
				})
			}
		}
	})
	await runWithUserContext("user-2", async () => {
		const asset = await saveAssetBuffer(Buffer.from("private"), {
			filename: "private.png",
			mimeType: "image/png",
			source: "upload",
		})
		ids.private = asset.id
		await updateMedia(asset.id, {
			people: ["Clara"],
			tags: ["identity-seed", "writing", "seated", "side-braid", "private-only"],
		})
		const house = await saveAssetBuffer(Buffer.concat([png, Buffer.from("private-house")]), {
			filename: "house-private.png",
			mimeType: "image/png",
			source: "upload",
		})
		ids.privateHouse = house.id
		await updateMedia(house.id, {
			description: "Private dining room with a coffee machine.",
			people: ["house"],
			tags: ["identity-seed"],
		})
	})
})

afterAll(async () => {
	await (await import("$lib/server/playbooks/queue-worker")).stopPlaybookQueue()
	await (await import("$lib/server/tools/jobs/service")).stopToolJobs()
	await (await import("$lib/server/integrations/mcp-pool")).shutdownPool()
	for (const name of ["paths", "settings"]) vi.doUnmock(`$lib/server/core/${name}`)
	vi.doUnmock("$lib/server/integrations/llm")
	vi.doUnmock("$lib/server/integrations/slm")
	vi.doUnmock("$lib/server/observability/run-logs")
	vi.doUnmock("$lib/server/integrations/imagegen")
	vi.doUnmock("$lib/server/integrations/videogen")
	if (root) rmSync(root, { recursive: true, force: true })
})

function latestSettingPrompt() {
	return requests.findLast((request) => request.prompt.startsWith("Decide whether"))!.prompt
}

async function invoke(
	prompt = "Clara writing in a notebook, seated, with a side braid",
	userId = "user-1",
	reasoningEffort?: string,
	inputs: Record<string, string | number> = {},
) {
	const { runWithUserContext } = await import("$lib/server/core/users")
	return runWithUserContext(userId, () => invokeAsCurrentUser(prompt, reasoningEffort, inputs))
}

async function invokeAsCurrentUser(
	prompt: string,
	reasoningEffort?: string,
	inputs: Record<string, string | number> = {},
) {
	const { callBuiltinTool } = await import("$lib/server/tools/registry")
	const { getAppHandle } = await import("$lib/server/core/app-store")
	const result = (await callBuiltinTool("run_playbook", {
		reasoning_effort: reasoningEffort,
		playbook_id: "identity-seeds",
		inputs: { ...inputs, prompt },
	})) as ToolResult
	const runId = String(result.data?.runId)
	const output = getAppHandle()
		.listPlaybookRunEvents(runId)
		.find((event) => event.eventType === "node:complete")?.payload as { output?: string } | undefined
	return { runId, result, output: output?.output, run: getAppHandle().getPlaybookRun(runId) }
}

it("selects described images by ID and preserves the model order instead of tag-match ranking", async () => {
	const { callBuiltinTool } = await import("$lib/server/tools/registry")
	expect(await callBuiltinTool("list_playbooks", {})).toMatchObject({
		data: { playbooks: expect.arrayContaining([expect.objectContaining({ id: "identity-seeds" })]) as unknown[] },
	})
	const before = requests.length
	const completed = await invoke()
	expect(completed.result).toMatchObject({ ok: true, data: { status: "succeeded", final: true } })
	const images = JSON.parse(completed.output!) as { id: string; description: string; tags: string[] }[]
	expect(images.map((image) => image.id)).toEqual([ids.third, ids.zero])
	expect(Object.keys(images[0]).sort()).toEqual(["description", "filename", "id", "tags", "url"])
	expect(completed.result.text).toContain(completed.output!.trim())
	expect(completed.run).toMatchObject({ triggeringUserId: "user-1", runAsUserId: "user-1" })
	expect(requests[before]).toMatchObject({ thinking: false, temperature: 0 })
	expect(requests.length - before).toBe(1) // One SLM call; code writes the selection file.
	const promptInput = requests[before].prompt
	expect(promptInput).toContain(JSON.stringify("Clara writing in a notebook, seated, with a side braid"))
	expect(promptInput).toContain(
		JSON.stringify(
			catalogues.at(-1)!.map(({ description }, index) => ({ reference: `REF${index + 1}`, description })),
		),
	)
	expect(promptInput).not.toContain("write_file")
	expect(
		catalogues
			.at(-1)!
			.map((image) => image.id)
			.sort(),
	).toEqual([ids.best, ids.second, ids.third, ids.fourth, ids.zero].sort())
	expect(catalogues.at(-1)!.every((image) => Object.keys(image).sort().join(",") === "description,id")).toBe(true)
	expect(catalogues.at(-1)!.find((image) => image.id === ids.zero)?.description).toContain("Clear close-up portrait")
	expect(directTools.filter((call) => call.runId === completed.runId).map((call) => call.name)).toEqual([
		"media_list",
		"call_slm",
		"media_get",
		"media_get",
	])
	expect(
		directTools.find((call) => call.runId === completed.runId && call.name === "media_list")!.args,
	).not.toHaveProperty("keywords")
	expect(
		directTools.find((call) => call.runId === completed.runId && call.name === "media_list")!.args,
	).toMatchObject({
		tags: ["identity-seed"],
		people: ["Clara"],
		kind: "image",
		fields: ["id", "description"],
	})
	expect(workspaces.at(-1)).toBe(join(root, "playbooks/artifacts/identity-seeds", completed.runId))
	expect(existsSync(workspaces.at(-1)!)).toBe(false)
	expect(existsSync(assetPaths.best)).toBe(true)
	expect(
		existsSync(join(root, "playbooks/artifacts/identity-seeds/.work", `orchestrator.${completed.runId}.json`)),
	).toBe(false)
	const next = await invoke()
	expect(next.runId).not.toBe(completed.runId)
	expect(next.output).toBe(completed.output)
	expect(existsSync(join(root, "playbooks/artifacts/identity-seeds", next.runId))).toBe(false)
})

it.each([1, 3, 4])("selects an explicit count of %s identity images", async (count) => {
	const selected = [ids.best, ids.second, ids.third, ids.fourth].slice(0, count)
	selection = JSON.stringify(selected)
	const completed = await invoke("Clara reading", "user-1", "low", { count })
	expect(completed.result.ok, completed.result.text).toBe(true)
	expect((JSON.parse(completed.output!) as { id: string }[]).map((image) => image.id)).toEqual(selected)
	selection = "default"
})

it.each(["video"])("forwards an explicit seed count through %s generation", async (medium) => {
	for (const count of [1, 4]) {
		const selected = [ids.best, ids.second, ids.third, ids.fourth].slice(0, count)
		selection = JSON.stringify(selected)
		const completed = await generateClara(
			{ prompt: "Clara reading at a cafe", count },
			"user-1",
			"low",
			`generate-clara-${medium}`,
		)
		expect(completed.result.ok, completed.result.text).toBe(true)
		const plan = await savedReferencePlan(completed.child!.runId)
		expect(plan.entities.map((entity) => entity.count)).toEqual([count])
		expect(plan.reference_ids).toEqual(selected)
		expect(completed.run.inputs.count).toBe(count)
	}
	selection = "default"
})

it.each(["low", "medium", "xhigh"])(
	"stores run reasoning level %s without applying main-model reasoning to the SLM",
	async (effort) => {
		selection = "default"
		const before = requests.length
		const completed = await invoke("Clara writing", "user-1", effort)
		expect(completed.result.ok).toBe(true)
		expect(completed.run).toMatchObject({ reasoningEffort: effort })
		const { getAppHandle } = await import("$lib/server/core/app-store")
		expect(
			getAppHandle()
				.listWorkItems()
				.find((item) => item.id === completed.runId)?.reasoningEffort,
		).toBe(effort)
		for (const request of requests.slice(before)) {
			expect(request).toMatchObject({ thinking: false, temperature: 0 })
			expect(request.prompt).not.toContain("Run mode:")
		}
	},
)

it("uses configurable reasoning labels and omits the completion parameter when reasoning is disabled", async () => {
	try {
		reasoningLevels = ["quick", "thorough"]
		defaultReasoningEffort = "thorough"
		const before = requests.length
		const completed = await invoke()
		expect(completed.result.ok).toBe(true)
		for (const request of requests.slice(before)) expect(request.thinking).toBe(false)
		reasoningLevels = []
		const disabledBefore = requests.length
		const disabled = await invoke("Clara writing", "user-1", "xhigh")
		expect(disabled.result.ok).toBe(true)
		expect(disabled.run?.reasoningEffort).toBeNull()
		for (const request of requests.slice(disabledBefore)) expect(request).not.toHaveProperty("reasoning_effort")
	} finally {
		reasoningLevels = ["low", "medium", "xhigh"]
		defaultReasoningEffort = "medium"
	}
})

it("does not fall back to another user's identity seeds when the caller's library is empty", async () => {
	const before = requests.length
	const failed = await invoke("Writing while seated with a side braid", "clara")
	expect(failed.run).toMatchObject({ triggeringUserId: "clara", runAsUserId: "clara", status: "failed" })
	expect(failed.result.text).toContain("No identity-seed images are available")
	expect(requests).toHaveLength(before)
})

it.each([
	{ name: "unknown ID", content: () => JSON.stringify(["invented", ids.best]) },
	{ name: "empty selection", content: () => "[]" },
	{ name: "one ID", content: () => JSON.stringify([ids.best]) },
	{ name: "three IDs", content: () => JSON.stringify([ids.best, ids.second, ids.third]) },
	{ name: "other user ID", content: () => JSON.stringify([ids.private, ids.best]) },
	{ name: "wrong shape", content: () => '{"ids":["invented"]}' },
	{ name: "broken JSON", content: () => "broken JSON" },
	{ name: "duplicate ID", content: () => JSON.stringify([ids.best, ids.best]) },
	{ name: "more than three IDs", content: () => JSON.stringify([ids.best, ids.second, ids.third, ids.fourth]) },
	{ name: "audio ID", content: () => JSON.stringify([ids.audio, ids.best]) },
	{ name: "unscoped ID", content: () => JSON.stringify([ids.unscoped, ids.best]) },
	{ name: "house ID", content: () => JSON.stringify([ids["house-table"], ids.best]) },
	{ name: "other character ID", content: () => JSON.stringify([ids["other-character"], ids.best]) },
	{ name: "unassigned person ID", content: () => JSON.stringify([ids.unassigned, ids.best]) },
])("rejects invalid selected image IDs: $name", async ({ content }) => {
	selection = content()
	const failed = await invoke()
	expect(failed.result).toMatchObject({ ok: false, data: { status: "failed", final: true } })
	expect(failed.output).toBeUndefined()
	expect(
		readFileSync(join(root, "playbooks/artifacts/identity-seeds", failed.runId, "selection-response.txt"), "utf8"),
	).toBe(selection)
	expect(directTools.filter((call) => call.runId === failed.runId && call.name === "media_get")).toEqual([])
	expect(existsSync(join(root, "playbooks/artifacts/identity-seeds", failed.runId, "available-images.json"))).toBe(
		true,
	)
})

it("returns exactly two closest references even when the scene has no matching tags or activity", async () => {
	selection = JSON.stringify([ids.zero, ids.third])
	const completed = await invoke("Clara piloting a submarine through an underwater volcano")
	expect(completed.result.ok).toBe(true)
	expect(JSON.parse(completed.output!)).toMatchObject([{ id: ids.zero }, { id: ids.third }])
	const promptInput = requests.at(-1)!.prompt
	expect(promptInput).toContain("Select exactly two images, ordered by strongest match to the prompt")
	expect(promptInput).toContain("best match first, then remaining matches in descending usefulness")
	expect(promptInput).toContain("Always choose the two")
	expect(promptInput).toContain("even when none closely matches")
	expect(promptInput).not.toContain("empty array")
	expect(existsSync(join(root, "playbooks/artifacts/identity-seeds", completed.runId))).toBe(false)
})

it("includes every catalog page and allows selecting images from later pages", async () => {
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { saveAssetBuffer } = await import("$lib/server/chat/assets")
	const { updateMedia } = await import("$lib/server/chat/media-library")
	const extra: string[] = []
	await runWithUserContext("user-1", async () => {
		for (let index = 0; index < 101; index++) {
			const asset = await saveAssetBuffer(Buffer.concat([png, Buffer.from(`page-${index}`)]), {
				filename: `page-${index}.png`,
				mimeType: "image/png",
				source: "upload",
			})
			extra.push(asset.id)
			await updateMedia(asset.id, {
				tags: ["identity-seed"],
				people: ["Clara"],
				description: `Clara portrait ${index}. Visible face and hairstyle.`,
			})
		}
	})
	try {
		selection = JSON.stringify([ids.zero, extra[100]])
		const completed = await invoke()
		expect(completed.result.ok).toBe(true)
		expect(JSON.parse(completed.output!)).toMatchObject([{ id: ids.zero }, { id: extra[100] }])
		const catalogue = catalogues.at(-1)!
		expect(catalogue).toHaveLength(106)
		expect(catalogue.map((image) => image.id)).toEqual(expect.arrayContaining(extra))
		expect(catalogue.slice(100).map((image) => image.id)).toContain(ids.zero)
		expect(
			directTools
				.filter((call) => call.runId === completed.runId && call.name === "media_list")
				.map((call) => call.args.offset),
		).toEqual([0, 100])
	} finally {
		await runWithUserContext("user-1", async () => {
			for (const id of extra) await updateMedia(id, { tags: [] })
		})
	}
})

it("replays the actual bundled pipeline after cleanup without rereading deleted files or invoking the agent again", async () => {
	selection = JSON.stringify([ids.best, ids.second])
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { loadSettings } = await import("$lib/server/core/settings")
	const { getPlaybook } = await import("$lib/server/playbooks/definitions")
	const { executePlaybook } = await import("$lib/server/playbooks/executor")
	await runWithUserContext("user-1", async () => {
		const settings = await loadSettings()
		const definition = getPlaybook("identity-seeds")!
		const runId = "recovery-probe"
		const invokeEngine = () =>
			executePlaybook(
				definition,
				settings,
				undefined,
				undefined,
				{ prompt: "Writing in a notebook, seated, side braid" },
				"medium",
				undefined,
				{ runId },
			)
		const first = invokeEngine()
		let event = await first.next()
		while (!event.done && event.value.type !== "node:complete") event = await first.next()
		if (event.done || event.value.type !== "node:complete") throw new Error("Pipeline did not complete")
		const output = event.value.output
		const checkpoint = join(root, "playbooks/artifacts/identity-seeds/.work", `orchestrator.${runId}.json`)
		expect(JSON.parse(output)).toHaveLength(2)
		expect(existsSync(join(root, "playbooks/artifacts/identity-seeds", runId))).toBe(false)
		expect(existsSync(checkpoint)).toBe(true)
		await first.return(undefined)
		const before = requests.length
		let replayed: string | undefined
		for await (const item of invokeEngine()) if (item.type === "node:complete") replayed = item.output
		expect(replayed).toBe(output)
		expect(requests).toHaveLength(before)
		expect(existsSync(checkpoint)).toBe(false)
		expect(existsSync(join(root, "playbooks/artifacts/identity-seeds", runId))).toBe(false)
	})
})

it("fails a missing scene prompt before invoking the agent or creating a run workspace", async () => {
	const before = requests.length
	const failed = await invoke("")
	expect(failed.result).toMatchObject({ ok: false, data: { status: "failed" } })
	expect(failed.result.text).toContain("nonempty inputs.prompt")
	expect(requests).toHaveLength(before)
	expect(existsSync(join(root, "playbooks/artifacts/identity-seeds", failed.runId))).toBe(false)
})

async function generateClara(
	inputs: Record<string, string | number | boolean | string[]>,
	userId = "user-1",
	reasoningEffort?: string,
	playbookId = "generate-clara-image",
) {
	const { runWithUserContext } = await import("$lib/server/core/users")
	return runWithUserContext(userId, async () => {
		const { callBuiltinTool } = await import("$lib/server/tools/registry")
		const { getAppHandle } = await import("$lib/server/core/app-store")
		const result = (await callBuiltinTool("run_playbook", {
			playbook_id: playbookId,
			reasoning_effort: reasoningEffort,
			inputs,
		})) as ToolResult
		const runId = String(result.data?.runId)
		return {
			runId,
			result,
			run: getAppHandle().getPlaybookRun(runId)!,
			child: getAppHandle()
				.listPlaybookRunEvents(runId)
				.find((event) => event.eventType === "child_run")?.payload as { runId: string } | undefined,
		}
	})
}

function savedReferencePlan(runId: string) {
	return import("$lib/server/core/app-store").then(({ getAppHandle }) => {
		const event = getAppHandle()
			.listPlaybookRunEvents(runId)
			.find((event) => event.eventType === "node:complete")!
		return JSON.parse((event.payload as { output: string }).output) as {
			entities: { id: string; name: string; count: number; images: { id: string }[] }[]
			reference_ids: string[]
			prompt: string
		}
	})
}

it.each(["video"])(
	"supports named humans, dogs and mixed groups for %s",
	async (medium) => {
		selection = "default"
		const cases = [
			{ requested: ["Clara"], names: ["Clara"], counts: [2] },
			{ requested: ["John"], names: ["John"], counts: [2] },
			{ requested: ["Mary", "John"], names: ["Mary", "John"], counts: [2, 2] },
			{ requested: ["Dog 1", "Dog 3"], names: ["Dog 1", "Dog 3"], counts: [2, 2] },
			{ requested: ["Dog 3", "Mary", "Clara"], names: ["Dog 3", "Mary", "Clara"], counts: [2, 2, 2] },
			{
				requested: [" Μαίρη ", "MAY", "user-1", "Τζον", "Pup", "DOG 1"],
				names: ["Mary", "John", "Dog 1"],
				counts: [2, 2, 2],
			},
		]
		for (const fixture of cases) {
			const scene = `  ${fixture.names.join(" and ")} in a quiet cafe.\nKeep this wording.  `
			const agentBefore = requests.length
			const completed = await generateClara(
				{ prompt: scene, entities: fixture.requested },
				"user-1",
				"low",
				`generate-clara-${medium}`,
			)
			expect(completed.result.ok, completed.result.text).toBe(true)
			expect(completed.run.inputs.entities).toEqual(fixture.requested)
			const plan = await savedReferencePlan(completed.child!.runId)
			expect(plan.entities.map((entity) => entity.name)).toEqual(fixture.names)
			expect(plan.entities.map((entity) => entity.count)).toEqual(fixture.counts)
			const referenceIds = fixture.names.flatMap((name) =>
				name === "Clara" ? [ids.third, ids.zero] : [...entityIds[name]].reverse().slice(0, 2),
			)
			expect(plan.reference_ids).toEqual(referenceIds)
			const generated = medium === "image" ? generations.at(-1)! : videoGenerations.at(-1)!
			expect(generated.prompt).toContain(scene)
			const referenceBytes = referenceIds.map((id) =>
				readFileSync(
					assetPaths[id] ??
						Object.keys(ids)
							.map((key) => (ids[key] === id ? assetPaths[key] : undefined))
							.find(Boolean)!,
				),
			)
			if (medium === "image") {
				expect(generations.at(-1)!.references).toEqual(referenceBytes)
				const { runWithUserContext } = await import("$lib/server/core/users")
				const { getAsset } = await import("$lib/server/chat/assets")
				runWithUserContext("user-1", () => {
					const filename = getAsset(completed.result.attachments![0].assetId)!.filename
					expect(filename).toBe(
						`${plan.entities.length === 1 ? plan.entities[0].id : "image"}-${completed.runId}.png`,
					)
				})
			} else {
				const video = videoGenerations.at(-1)!
				expect(
					(video.reference_images ?? (video.reference ? [video.reference] : [])).map((reference) =>
						Buffer.from(reference.base64, "base64"),
					),
				).toEqual(referenceBytes)
			}
			let offset = 0
			for (const entity of plan.entities) {
				const labels = entity.images
					.map((_, index) =>
						medium === "image" ? `<image${offset + index + 1}>` : `<Picture ${offset + index + 1}>`,
					)
					.join(", ")
				expect(generated.prompt).toContain(`: ${labels}. Preserve`)
				expect(generated.prompt).toContain(`anatomy for ${entity.name}:`)
				offset += entity.count
			}
			if (!fixture.names.includes("Clara")) {
				expect(generated.prompt).not.toContain("Clara")
				expect(generated.prompt).not.toContain("auburn")
			}
			if (fixture.names.every((name) => name.startsWith("Dog")))
				expect(generated.prompt).not.toContain("Human anatomy")
			expect(completed.result.attachments![0].alt).toBe(`Generated ${medium} of ${fixture.names.join(" and ")}`)
			for (const request of requests.slice(agentBefore)) expect(request.thinking).toBe(false)
			const selectionPrompts = requests.slice(agentBefore).map((request) => request.prompt)
			for (const name of fixture.names.filter((name) => name.startsWith("Dog"))) {
				const dogPrompt = selectionPrompts.find((prompt) => prompt.includes(`dog ${JSON.stringify(name)}`))!
				expect(dogPrompt).toContain("coat color and markings, muzzle")
				expect(dogPrompt).toContain("strongest match first")
				expect(dogPrompt).toContain("closest available references")
			}
			expect(existsSync(join(root, `playbooks/artifacts/generate-clara-${medium}`, completed.runId))).toBe(false)
			expect(existsSync(join(root, "playbooks/artifacts/generation-references", completed.child!.runId))).toBe(
				false,
			)
		}
	},
	60_000,
)

it.each(["video"])("uses two references per subject plus the household setting for %s", async (medium) => {
	selection = "default"
	const scene = "Clara, Mary, John and their dogs drink coffee at the household table"
	settingChoices.set(scene, ids["house-table"])
	try {
		const completed = await generateClara(
			{ prompt: scene, entities: ["Clara", "Mary", "Dog 1", "Dog 2"] },
			"user-1",
			undefined,
			`generate-clara-${medium}`,
		)
		expect(completed.result.ok, completed.result.text).toBe(true)
		const plan = await savedReferencePlan(completed.child!.runId)
		expect(plan.entities.map((entity) => entity.count)).toEqual([2, 2, 2, 2])
		expect(plan.reference_ids).toHaveLength(9)
		expect(plan.reference_ids.at(-1)).toBe(ids["house-table"])
		expect(plan.prompt).toContain(`${medium === "image" ? "<image9>" : "<Picture 9>"}: Environment reference`)
	} finally {
		settingChoices.delete(scene)
	}
})

it.each(["video"])(
	"selects household references without Clara and honors explicit empty entities for %s",
	async (medium) => {
		for (const entities of [["Mary", "John"], ["Dog 3"], []]) {
			const scene = `Household subjects ${entities.join(" and ")} resting by the table`
			settingChoices.set(scene, ids["house-table"])
			try {
				const completed = await generateClara(
					{ prompt: scene, entities },
					"user-1",
					undefined,
					`generate-clara-${medium}`,
				)
				expect(completed.result.ok, completed.result.text).toBe(true)
				const plan = await savedReferencePlan(completed.child!.runId)
				expect(plan.reference_ids).toHaveLength(entities.length * 2 + 1)
				expect(plan.reference_ids.at(-1)).toBe(ids["house-table"])
				expect(plan.prompt).not.toContain("Clara")
				expect(plan.prompt).not.toContain("auburn")
				expect(latestSettingPrompt()).toContain("household")
			} finally {
				settingChoices.delete(scene)
			}
		}
		const empty = await generateClara(
			{ prompt: "A deserted beach", entities: [] },
			"user-1",
			undefined,
			`generate-clara-${medium}`,
		)
		expect(empty.result.ok, empty.result.text).toBe(true)
		expect((await savedReferencePlan(empty.child!.runId)).reference_ids).toEqual([])
	},
	30_000,
)

it.each(["video"])(
	"rejects unknown entities, missing catalogs and impossible %s allocations without generation",
	async (medium) => {
		const before = generations.length + videoGenerations.length
		for (const fixture of [
			{ entities: ["Unknown"], message: "Unknown reference entity: Unknown" },
			{ entities: ["Dog 10"], message: "Missing required references for Dog 10" },
			{ entities: [""], message: "entities must be an array of nonempty entity names" },
			{
				entities: ["Clara", ...Array.from({ length: 8 }, (_, i) => `Dog ${i + 1}`)],
				message: "Reference capacity exceeded",
			},
		]) {
			const failed = await generateClara(
				{ prompt: "Subjects at a beach", entities: fixture.entities },
				"user-1",
				undefined,
				`generate-clara-${medium}`,
			)
			expect(failed.result.ok).toBe(false)
			expect(failed.result.text).toContain(fixture.message)
		}
		expect(generations.length + videoGenerations.length).toBe(before)
	},
)

it("preserves native arrays through public queue storage, nested calls and subprocess environments", async () => {
	const folder = join(root, "playbooks/array-probe")
	mkdirSync(folder, { recursive: true })
	writeFileSync(join(folder, "playbook.json"), JSON.stringify({ name: "Array probe", runAs: "caller" }))
	writeFileSync(join(folder, "playbook.js"), 'await run("echo.mjs")')
	writeFileSync(
		join(folder, "echo.mjs"),
		"process.stdout.write(JSON.stringify({entities:JSON.parse(process.env.entities), empty:JSON.parse(process.env.empty), flag:process.env.flag, value:process.env.value}))",
	)
	const parent = join(root, "playbooks/array-parent")
	mkdirSync(parent, { recursive: true })
	writeFileSync(join(parent, "playbook.json"), JSON.stringify({ name: "Array parent", runAs: "caller" }))
	writeFileSync(
		join(parent, "playbook.js"),
		'await runPlaybook("array-probe", {entities: JSON.parse(process.env.entities), empty: [], flag: false, value: 7})',
	)
	const entities = [" Μαίρη ", 'Name "quoted"\nsecond line']
	const completed = await generateClara({ entities }, "user-1", undefined, "array-parent")
	expect(completed.result.ok, completed.result.text).toBe(true)
	const { getAppHandle } = await import("$lib/server/core/app-store")
	const output = getAppHandle()
		.listPlaybookRunEvents(completed.runId)
		.find((event) => event.eventType === "node:complete")!.payload as { output: string }
	expect(JSON.parse(output.output)).toEqual({ entities, empty: [], flag: "false", value: "7" })
	expect(
		getAppHandle()
			.listWorkItems()
			.find((item) => item.id === completed.runId)!.inputs.entities,
	).toEqual(entities)
})

it("maps a shared portrait to both subjects without duplicating backend inputs", async () => {
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { saveAssetBuffer } = await import("$lib/server/chat/assets")
	const { updateMedia } = await import("$lib/server/chat/media-library")
	const shared: string[] = []
	await runWithUserContext("user-1", async () => {
		for (let index = 0; index < 2; index++) {
			const image = await saveAssetBuffer(Buffer.concat([png, Buffer.from(`shared-${index}`)]), {
				filename: `shared-${index}.png`,
				mimeType: "image/png",
			})
			shared.push(image.id)
			await updateMedia(image.id, {
				people: ["Mary", "John"],
				tags: ["identity-seed"],
				description: "Mary and John with both faces visible.",
			})
		}
	})
	entitySelections.set("Mary", [shared[0], entityIds.Mary[0], shared[1]])
	entitySelections.set("John", [shared[1], entityIds.John[0], shared[0]])
	try {
		for (const medium of ["video"]) {
			const completed = await generateClara(
				{ prompt: "Mary and John at the beach", entities: ["Mary", "John"], count: 3 },
				"user-1",
				undefined,
				`generate-clara-${medium}`,
			)
			expect(completed.result.ok, completed.result.text).toBe(true)
			const plan = await savedReferencePlan(completed.child!.runId)
			expect(plan.reference_ids).toEqual([shared[0], entityIds.Mary[0], shared[1], entityIds.John[0]])
			expect(plan.entities.map((entity) => entity.count)).toEqual([3, 3])
			expect(plan.prompt).toContain(
				medium === "image" ? ": <image1>, <image2>, <image3>." : ": <Picture 1>, <Picture 2>, <Picture 3>.",
			)
			expect(plan.prompt).toContain(
				medium === "image" ? ": <image3>, <image4>, <image1>." : ": <Picture 3>, <Picture 4>, <Picture 1>.",
			)
		}
	} finally {
		entitySelections.clear()
		await runWithUserContext("user-1", async () => {
			for (const id of shared) await updateMedia(id, { tags: [] })
		})
	}
})

async function mediaShortcode(name: string, text: string) {
	const { validateRecipe, targetInvocation } = await import("$lib/server/shortcodes/recipes")
	const { ShortcodeParser } = await import("$lib/server/shortcodes/parser")
	const recipe = validateRecipe(
		name,
		JSON.parse(readFileSync(join(process.cwd(), `data/shortcodes/${name}.json`), "utf8")),
	)
	const calls: ReturnType<typeof targetInvocation>[] = []
	const parser = new ShortcodeParser(
		[{ recipe, revision: "fixture" }],
		() => undefined,
		(call) => {
			calls.push(targetInvocation(call.recipe, call.props, call.content))
		},
	)
	for (const char of text) parser.push(char)
	parser.finish()
	expect(calls).toHaveLength(1)
	return calls[0]
}

it("maps the image shortcode to shared text identity and recipe defaults without retired inputs", async () => {
	const target = await mediaShortcode("image", "<image>Clara reading by a window</image>")
	expect(target).toEqual({
		name: "run_playbook",
		args: { playbook_id: "generate-clara-image", inputs: { prompt: "Clara reading by a window" } },
	})
	const completed = await generateClara(target.args.inputs as Parameters<typeof generateClara>[0])
	expect(completed.result.ok, completed.result.text).toBe(true)
	expect(generations.at(-1)).toMatchObject({ model: "wild_krea2_turbo_q8_0.gguf", steps: 8, references: [] })
	expect(generations.at(-1)!.prompt).toContain("Clara, a 35-year-old woman.")
	const override = await mediaShortcode(
		"image",
		'<image entities=\'[]\' model="qwen-image-2.1" seed="0">A teapot</image>',
	)
	const qwen = await generateClara(override.args.inputs as Parameters<typeof generateClara>[0])
	expect(qwen.result.ok, qwen.result.text).toBe(true)
	expect(generations.at(-1)).toMatchObject({
		model: "qwen-image-2.1-UC-int8_convrot.safetensors",
		prompt: "A teapot",
		steps: 25,
		seed: 0,
	})
})
it("maps editing shortcodes to explicit references with automatic ReID and optional styles", async () => {
	const { callBuiltinTool } = await import("$lib/server/tools/registry")
	const { runWithUserContext } = await import("$lib/server/core/users")
	const target = await mediaShortcode(
		"edit_image",
		`<edit_image reference_image="${assetPaths.best}" style="retroanime" style_strength="0.7" reid_strength="0.8" seed="0">Change the blouse to blue.</edit_image>`,
	)
	expect(target.name).toBe("edit_image")
	const result = (await runWithUserContext("user-1", () => callBuiltinTool(target.name, target.args))) as ToolResult
	expect(result?.ok, result?.text).toBe(true)
	expect(result?.attachments).toHaveLength(1)
	expect(generations.at(-1)).toMatchObject({
		model: "wild_krea2_turbo_q8_0.gguf",
		prompt: "Change the blouse to blue.\n\nPurple retro anime style",
		seed: 0,
		style: { id: "retroanime", strength: 0.7 },
		reidStrength: 0.8,
		references: [readFileSync(assetPaths.best)],
	})
	const missing = await mediaShortcode("edit_image", "<edit_image>Change the blouse to blue.</edit_image>")
	const before = generations.length
	await expect(runWithUserContext("user-1", () => callBuiltinTool(missing.name, missing.args))).rejects.toThrow(
		"requires",
	)
	expect(generations).toHaveLength(before)
})

it("generates Clara from the shared text identity without querying seed or home images", async () => {
	const scene = "  Clara writes in a notebook.\nKeep this scene verbatim.  "
	const before = generations.length,
		agentBefore = requests.length
	const completed = await generateClara({ prompt: scene }, "user-1", "low")
	expect(completed.result.ok, completed.result.text).toBe(true)
	expect(completed.result.attachments).toEqual([
		{ assetId: expect.any(String) as unknown, alt: "Generated image of Clara" },
	])
	expect(requests).toHaveLength(agentBefore)
	const appearance = (
		JSON.parse(readFileSync(join(process.cwd(), "data/playbooks/visual-identity/recipe.json"), "utf8")) as {
			identities: { description: string }[]
		}
	).identities[0].description
	expect(generations[before]).toMatchObject({
		model: "wild_krea2_turbo_q8_0.gguf",
		prompt: appearance + "\n\n" + scene,
		references: [],
		steps: 8,
		guidance: 1,
	})
	expect(generations[before].style).toBeUndefined()
	const { getAppHandle } = await import("$lib/server/core/app-store")
	expect(getAppHandle().getPlaybookRun(completed.child!.runId)).toMatchObject({
		playbookId: "visual-identity",
		status: "succeeded",
		inputs: { subject: "Clara" },
	})
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { getAsset, getAssetPath, getAssetProvenance } = await import("$lib/server/chat/assets")
	const assetId = completed.result.attachments![0].assetId
	runWithUserContext("user-1", () => {
		expect(readFileSync(getAssetPath(assetId)!)).toEqual(png)
		const parameters = getAssetProvenance(assetId)!.parameters!
		expect(parameters).toMatchObject({
			identities: [{ subject: "Clara", description: appearance }],
			model_id: "krea",
			image_recipe_sha256: expect.any(String) as unknown,
			reid: null,
		})
	})
	runWithUserContext("user-2", () => expect(getAsset(assetId)).toBeNull())
})
it("forwards model and style overrides, explicit references and sampling options", async () => {
	const scene = "Keep the person, change the blouse to blue"
	const completed = await generateClara({
		prompt: scene,
		style: "retroanime",
		reference_image: assetPaths.best,
		style_strength: 0.7,
		reid_strength: 0.8,
		width: 768,
		height: 1024,
		steps: 9,
		seed: 123,
	})
	expect(completed.result.ok, completed.result.text).toBe(true)
	expect(generations.at(-1)).toMatchObject({
		model: "wild_krea2_turbo_q8_0.gguf",
		width: 768,
		height: 1024,
		steps: 9,
		seed: 123,
		reidStrength: 0.8,
		style: { id: "retroanime", filename: "krea2_retroanime.safetensors", strength: 0.7 },
		references: [readFileSync(assetPaths.best)],
	})
	expect(generations.at(-1)!.prompt.endsWith(scene + "\n\nPurple retro anime style")).toBe(true)
	const qwen = await generateClara({ prompt: "An empty beach", entities: [], model: "qwen-image-2.1" })
	expect(qwen.result.ok, qwen.result.text).toBe(true)
	expect(generations.at(-1)).toMatchObject({
		model: "qwen-image-2.1-UC-int8_convrot.safetensors",
		prompt: "An empty beach",
		steps: 25,
		references: [],
	})
})
it("uses edits to the identity and model recipes without changing Core", async () => {
	const { ensureUserFolderCopy } = await import("$lib/server/playbooks/folder-files")
	const identityFolder = ensureUserFolderCopy("visual-identity"),
		imageFolder = ensureUserFolderCopy("generate-clara-image")
	try {
		const identity = JSON.parse(readFileSync(join(identityFolder, "recipe.json"), "utf8")) as {
			identities: { description: string }[]
		}
		identity.identities[0].description = "  Clara’s edited appearance.\nExact text.  "
		writeFileSync(join(identityFolder, "recipe.json"), JSON.stringify(identity))
		const recipe = JSON.parse(readFileSync(join(imageFolder, "recipe.json"), "utf8")) as {
			default_model: string
			models: Record<string, { steps: number }>
		}
		recipe.default_model = "qwen-image-2.1"
		recipe.models["qwen-image-2.1"].steps = 31
		writeFileSync(join(imageFolder, "recipe.json"), JSON.stringify(recipe))
		const target = await mediaShortcode("image", "<image>Scene</image>")
		const completed = await generateClara(target.args.inputs as Parameters<typeof generateClara>[0])
		expect(completed.result.ok, completed.result.text).toBe(true)
		expect(generations.at(-1)).toMatchObject({
			model: "qwen-image-2.1-UC-int8_convrot.safetensors",
			steps: 31,
			prompt: identity.identities[0].description + "\n\nScene",
		})
	} finally {
		rmSync(identityFolder, { recursive: true, force: true })
		rmSync(imageFolder, { recursive: true, force: true })
	}
})
it.each(["watercolor", "../../video/clara-visual-profile"])(
	"rejects unknown style %s without model inference",
	async (style) => {
		const before = generations.length,
			agentBefore = requests.length
		const failed = await generateClara({ prompt: "Clara reads", style })
		expect(failed.result.ok).toBe(false)
		expect(failed.result.text).toContain("Unknown Krea style")
		expect(generations).toHaveLength(before)
		expect(requests).toHaveLength(agentBefore)
	},
)
it("rejects unconfigured text identities and retired seed counts without inference", async () => {
	const before = generations.length,
		agentBefore = requests.length
	const missing = await generateClara({ prompt: "Someone reads", entities: ["Unconfigured"] })
	expect(missing.result.ok).toBe(false)
	expect(missing.result.text).toContain("text identity")
	const count = await generateClara({ prompt: "Clara reads", count: 2 })
	expect(count.result.ok).toBe(false)
	expect(count.result.text).toContain("count is retired")
	expect(generations).toHaveLength(before)
	expect(requests).toHaveLength(agentBefore)
})

it("honors generation permissions and rejects missing input before creating work files", async () => {
	const before = generations.length
	selection = JSON.stringify([ids.best, ids.second])
	denyGeneration = true
	try {
		const denied = await generateClara({ prompt: "Clara reads" })
		expect(denied.result.ok).toBe(false)
		expect(denied.result.text).toContain('Tool "generate_image" is denied')
	} finally {
		denyGeneration = false
	}
	const missing = await generateClara({ prompt: "" })
	expect(missing.result.ok).toBe(false)
	expect(missing.result.text).toContain("nonempty inputs.prompt")
	expect(existsSync(join(root, "playbooks/artifacts/generate-clara-image", missing.runId))).toBe(false)
	expect(generations).toHaveLength(before)
})

it("recovers child and image results after workspace cleanup even when their parent call checkpoints are lost", async () => {
	selection = JSON.stringify([ids.best, ids.second])
	const scene = "Clara drinks coffee at her table"
	settingChoices.set(scene, ids["house-table"])
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { getAppHandle } = await import("$lib/server/core/app-store")
	const { getPlaybook } = await import("$lib/server/playbooks/definitions")
	const { loadSettings } = await import("$lib/server/core/settings")
	const { executePlaybook } = await import("$lib/server/playbooks/executor")
	await runWithUserContext("user-1", async () => {
		const runId = "image-recovery-probe",
			definition = getPlaybook("generate-clara-image")!,
			settings = await loadSettings()
		getAppHandle().createPlaybookRun({
			id: runId,
			playbookId: definition.id,
			mode: "manual",
			runAsUserId: "user-1",
			inputs: { prompt: scene, entities: JSON.stringify(["Clara"]) },
		})
		const invokeEngine = () =>
			executePlaybook(
				definition,
				settings,
				undefined,
				undefined,
				{ prompt: scene, entities: JSON.stringify(["Clara"]) },
				"medium",
				undefined,
				{
					runId,
				},
			)
		const first = invokeEngine()
		let event = await first.next()
		while (!event.done && event.value.type !== "node:complete") event = await first.next()
		if (event.done || event.value.type !== "node:complete") throw new Error("Image pipeline did not complete")
		const output = event.value.output
		expect(generations.at(-1)!.references).toEqual([])
		await first.return(undefined)
		const checkpoint = join(root, "playbooks/artifacts/generate-clara-image/.work", `orchestrator.${runId}.json`)
		const cache = JSON.parse(readFileSync(checkpoint, "utf8")) as Record<string, string>
		for (const key of Object.keys(cache)) if (key !== "call:0") delete cache[key]
		writeFileSync(checkpoint, JSON.stringify(cache))
		const before = generations.length,
			agentBefore = requests.length
		const registryPath = join(root, "users/user-1/reference-entities.json")
		const oldRegistry = readFileSync(registryPath, "utf8")
		writeFileSync(
			registryPath,
			JSON.stringify({
				version: 1,
				entities: [{ id: "dog-1", name: "Changed dog", person: "Changed", aliases: ["Pup"], kind: "dog" }],
			}),
		)
		let replayed: string | undefined
		for await (const item of invokeEngine()) if (item.type === "node:complete") replayed = item.output
		writeFileSync(registryPath, oldRegistry)
		expect(replayed).toBe(output)
		expect(generations).toHaveLength(before)
		expect(requests).toHaveLength(agentBefore)
		expect(existsSync(checkpoint)).toBe(false)
		expect(existsSync(join(root, "playbooks/artifacts/generate-clara-image", runId))).toBe(false)
	})
	settingChoices.delete(scene)
})

it("retains an uncertain generation receipt instead of submitting a duplicate on recovery", async () => {
	selection = JSON.stringify([ids.best, ids.second])
	unknownGeneration = true
	let failed: Awaited<ReturnType<typeof generateClara>>
	try {
		failed = await generateClara({ prompt: "Clara walks", entities: ["Clara"] })
	} finally {
		unknownGeneration = false
	}
	expect(failed.result.ok).toBe(false)
	expect(failed.result.text).toContain("uncertain")
	const { runWithUserContext } = await import("$lib/server/core/users")
	await runWithUserContext("user-1", async () => {
		const { getToolJobExecutor } = await import("$lib/server/tools/jobs/service")
		const job = getToolJobExecutor()
			.store.list()
			.find((item) => item.name === "generate_image" && item.owner.runId === failed.runId)!
		expect(job.status).toBe("unknown")
		expect(job.result?.data).toMatchObject({ image_job_id: "uncertain-image-job", outcomeUnknown: true })
		const checkpoint = join(
			root,
			"playbooks/artifacts/generate-clara-image/.work",
			`orchestrator.${failed.runId}.json`,
		)
		const cache = JSON.parse(readFileSync(checkpoint, "utf8")) as Record<string, string>
		delete cache[job.callId.split("/").at(-1)!]
		writeFileSync(checkpoint, JSON.stringify(cache))
		const before = generations.length
		const { executePlaybook } = await import("$lib/server/playbooks/executor")
		const { getPlaybook } = await import("$lib/server/playbooks/definitions")
		const { loadSettings } = await import("$lib/server/core/settings")
		const errors: string[] = []
		for await (const item of executePlaybook(
			getPlaybook("generate-clara-image")!,
			await loadSettings(),
			undefined,
			undefined,
			serializePlaybookInputs(failed.run.inputs),
			"medium",
			undefined,
			{ runId: failed.runId },
		))
			if (item.type === "node:error") errors.push(item.error)
		expect(errors.join(" ")).toContain("uncertain")
		expect(generations).toHaveLength(before)
	})
})

async function generateClaraVideo(inputs: Record<string, string | number | boolean | string[]>) {
	return generateClara(inputs, "user-1", "low", "generate-clara-video")
}

it("generates a caller-owned video with shared style, Clara-specific identity and no image generation", async () => {
	selection = JSON.stringify([ids.third, ids.zero])
	const scene = "  Clara slowly writes in her notebook.\nA quiet, wistful evening.  "
	const before = videoGenerations.length,
		imageBefore = generations.length,
		agentBefore = requests.length
	const completed = await generateClaraVideo({ prompt: scene })
	expect(completed.result).toMatchObject({
		ok: true,
		data: { status: "succeeded", final: true },
		attachments: [{ assetId: expect.any(String) as unknown, alt: "Generated video of Clara" }],
	})
	expect(videoGenerations).toHaveLength(before + 1)
	expect(generations).toHaveLength(imageBefore)
	const generated = videoGenerations[before]
	expect(generated).toMatchObject({
		width: 1024,
		height: 608,
		duration_seconds: 4,
		steps: 5,
		include_audio: true,
		guidance: 1,
		reference_image_size: "match",
	})
	expect(generated.reference).toBeUndefined()
	expect(generated.reference_images?.map((image) => Buffer.from(image.base64, "base64"))).toEqual(
		[assetPaths.third, assetPaths.zero].map((path) => readFileSync(path)),
	)
	const { appRoot } = await import("$lib/server/core/app-root")
	const style = JSON.parse(readFileSync(join(appRoot(), "data/image-styles/clara-anime.json"), "utf8")) as {
		instructions: string
	}
	expect(generated.prompt.startsWith(`Action and setting: ${scene}\n\n`)).toBe(true)
	expect(generated.prompt).toContain(style.instructions)
	expect(style.instructions).not.toContain("auburn")
	expect(generated.prompt).toContain(
		'Identity reference for Clara, the person requested as "Clara": <Picture 1>, <Picture 2>',
	)
	expect(generated.prompt).toContain("long auburn hair")
	expect(generated.prompt).toContain("Human anatomy for Clara")
	expect(generated.prompt).toContain("coherent temporal motion")

	expect(requests.length - agentBefore).toBe(2)
	for (const request of requests.slice(agentBefore)) expect(request.thinking).toBe(false)
	const { runWithUserContext } = await import("$lib/server/core/users")
	await runWithUserContext("user-1", async () => {
		const { getAsset, getAssetLocalPath } = await import("$lib/server/chat/assets")
		const { getToolJobExecutor } = await import("$lib/server/tools/jobs/service")
		const assetId = completed.result.attachments![0].assetId
		const asset = getAsset(assetId)!
		expect(asset.mimeType).toBe("video/mp4")
		expect(readFileSync(getAssetLocalPath(assetId))).toEqual(mp4)
		expect(completed.result.data?.output).toMatchObject({
			asset_id: assetId,
			url: asset.url,
			video_job_id: generated.id,
			width: 1024,
			height: 608,
			duration_seconds: 4,
			include_audio: true,
			thumbnail_asset_id: expect.any(String) as unknown,
		})
		const job = getToolJobExecutor()
			.store.list()
			.find((job) => job.name === "generate_video" && job.owner.runId === completed.runId)!
		expect(job.status).toBe("succeeded")
		expect(job.mode).toBe("wait")
		expect(job.owner).toMatchObject({ userId: "user-1", profile: "playbooks" })
		expect(job.resources).toContain("host:gpu-b60")
	})
	const { getAppHandle } = await import("$lib/server/core/app-store")
	expect(getAppHandle().getPlaybookRun(completed.child!.runId)).toMatchObject({
		playbookId: "generation-references",
		reasoningEffort: "low",
		runAsUserId: "user-1",
	})
	expect(existsSync(join(root, "playbooks/artifacts/generate-clara-video", completed.runId))).toBe(false)
	await runWithUserContext("user-2", async () => {
		const { callBuiltinTool } = await import("$lib/server/tools/registry")
		const other = await callBuiltinTool("read_playbook_run", { run_id: completed.runId })
		expect(other).toMatchObject({ ok: false })
	})
})

it("forwards numeric duration and resolution, explicit silent audio, and existing sampler settings", async () => {
	selection = "default"
	const completed = await generateClaraVideo({
		prompt: "Clara waves",
		duration_seconds: 6,
		width: 768,
		height: 768,
		include_audio: false,
		steps: 8,
		guidance: 1.5,
		seed: 42,
		sampler: "euler",
		scheduler: "simple",
		negative_prompt: "blurry",
		reference_image_size: "max",
	})
	expect(completed.result.ok).toBe(true)
	expect(videoGenerations.at(-1)).toMatchObject({
		duration_seconds: 6,
		width: 768,
		height: 768,
		include_audio: false,
		steps: 8,
		guidance: 1.5,
		seed: 42,
		sampler: "euler",
		scheduler: "simple",
		negative_prompt: "blurry",
		reference_image_size: "max",
	})
	expect(completed.result.data?.output).toMatchObject({
		width: 768,
		height: 768,
		duration_seconds: 6,
		include_audio: false,
	})
})

const invalidVideoInputs: Record<string, string | number | boolean | string[]>[] = [
	{ duration_seconds: 0 },
	{ duration_seconds: 1.1 },
	{ width: 1000 },
	{ height: "broken" },
	{ include_audio: "no" },
	{ width: 16416 },
]
it.each(invalidVideoInputs)("rejects invalid video inputs before selection and video submission %j", async (inputs) => {
	const before = videoGenerations.length,
		agentBefore = requests.length
	const failed = await generateClaraVideo({ prompt: "Clara waves", ...inputs })
	expect(failed.result.ok).toBe(false)
	expect(failed.child).toBeUndefined()
	expect(videoGenerations).toHaveLength(before)
	expect(requests).toHaveLength(agentBefore)
})

it("rejects missing prompts, invalid seeds, and denied video permissions without starting a video", async () => {
	const before = videoGenerations.length
	const missing = await generateClaraVideo({ prompt: "" })
	expect(missing.result.ok).toBe(false)
	expect(existsSync(join(root, "playbooks/artifacts/generate-clara-video", missing.runId))).toBe(false)
	selection = JSON.stringify(["invented", ids.best])
	expect((await generateClaraVideo({ prompt: "Clara waves" })).result.ok).toBe(false)
	selection = "default"
	denyVideo = true
	try {
		const denied = await generateClaraVideo({ prompt: "Clara waves" })
		expect(denied.result.text).toContain('Tool "generate_video" is denied')
	} finally {
		denyVideo = false
	}
	expect(videoGenerations).toHaveLength(before)
})

it("recovers video and seed results after cleanup even when parent checkpoints are missing", async () => {
	selection = "default"
	const scene = "Clara drinks coffee at her table"
	settingChoices.set(scene, ids["house-table"])
	const { runWithUserContext } = await import("$lib/server/core/users")
	await runWithUserContext("user-1", async () => {
		const { getAppHandle } = await import("$lib/server/core/app-store")
		const { getPlaybook } = await import("$lib/server/playbooks/definitions")
		const { executePlaybook } = await import("$lib/server/playbooks/executor")
		const { loadSettings } = await import("$lib/server/core/settings")
		const runId = "video-recovery-probe",
			definition = getPlaybook("generate-clara-video")!,
			settings = await loadSettings()
		getAppHandle().createPlaybookRun({
			id: runId,
			playbookId: definition.id,
			mode: "manual",
			runAsUserId: "user-1",
			inputs: { prompt: scene, entities: JSON.stringify(["Mary", "Clara", "Pup"]) },
		})
		const invoke = () =>
			executePlaybook(
				definition,
				settings,
				undefined,
				undefined,
				{ prompt: scene, entities: JSON.stringify(["Mary", "Clara", "Pup"]) },
				"medium",
				undefined,
				{
					runId,
				},
			)
		const first = invoke()
		let event = await first.next()
		while (!event.done && event.value.type !== "node:complete") event = await first.next()
		if (event.done || event.value.type !== "node:complete") throw new Error("Video playbook did not complete")
		const output = event.value.output
		expect(videoGenerations.at(-1)!.reference_images).toHaveLength(7)
		await first.return(undefined)
		const checkpoint = join(root, "playbooks/artifacts/generate-clara-video/.work", `orchestrator.${runId}.json`)
		const cache = JSON.parse(readFileSync(checkpoint, "utf8")) as Record<string, string>
		for (const key of Object.keys(cache)) if (key !== "call:0") delete cache[key]
		writeFileSync(checkpoint, JSON.stringify(cache))
		const before = videoGenerations.length,
			agentBefore = requests.length
		const registryPath = join(root, "users/user-1/reference-entities.json")
		const oldRegistry = readFileSync(registryPath, "utf8")
		writeFileSync(
			registryPath,
			JSON.stringify({
				version: 1,
				entities: [{ id: "dog-1", name: "Changed dog", person: "Changed", aliases: ["Pup"], kind: "dog" }],
			}),
		)
		let replayed: string | undefined
		for await (const item of invoke()) if (item.type === "node:complete") replayed = item.output
		writeFileSync(registryPath, oldRegistry)
		expect(replayed).toBe(output)
		expect(videoGenerations).toHaveLength(before)
		expect(requests).toHaveLength(agentBefore)
		expect(existsSync(checkpoint)).toBe(false)
		expect(existsSync(join(root, "playbooks/artifacts/generate-clara-video", runId))).toBe(false)
	})
	settingChoices.delete(scene)
})

it("retains an uncertain video receipt and does not resubmit on recovery", async () => {
	selection = "default"
	unknownVideo = true
	let failed: Awaited<ReturnType<typeof generateClaraVideo>>
	try {
		failed = await generateClaraVideo({ prompt: "Mary walks with Dog 3", entities: ["Mary", "Dog 3"] })
	} finally {
		unknownVideo = false
	}
	expect(failed.result.ok).toBe(false)
	expect(failed.result.text).toContain("uncertain")
	const { runWithUserContext } = await import("$lib/server/core/users")
	await runWithUserContext("user-1", async () => {
		const { getToolJobExecutor } = await import("$lib/server/tools/jobs/service")
		const job = getToolJobExecutor()
			.store.list()
			.find((job) => job.name === "generate_video" && job.owner.runId === failed.runId)!
		expect(job.status).toBe("unknown")
		const checkpoint = join(
			root,
			"playbooks/artifacts/generate-clara-video/.work",
			`orchestrator.${failed.runId}.json`,
		)
		const cache = JSON.parse(readFileSync(checkpoint, "utf8")) as Record<string, string>
		delete cache[job.callId.split("/").at(-1)!]
		writeFileSync(checkpoint, JSON.stringify(cache))
		const before = videoGenerations.length
		const { executePlaybook } = await import("$lib/server/playbooks/executor")
		const { getPlaybook } = await import("$lib/server/playbooks/definitions")
		const { loadSettings } = await import("$lib/server/core/settings")
		const errors: string[] = []
		for await (const item of executePlaybook(
			getPlaybook("generate-clara-video")!,
			await loadSettings(),
			undefined,
			undefined,
			serializePlaybookInputs(failed.run.inputs),
			"low",
			undefined,
			{ runId: failed.runId },
		))
			if (item.type === "node:error") errors.push(item.error)
		expect(errors.join(" ")).toContain("uncertain")
		expect(videoGenerations).toHaveLength(before)
	})
})

it("retries transient video observations without resubmitting the generation", async () => {
	selection = "default"
	const before = videoGenerations.length
	videoPollFailures = 1
	const completed = await generateClaraVideo({ prompt: "Clara waves" })
	expect(completed.result.ok).toBe(true)
	expect(videoGenerations).toHaveLength(before + 1)
})

it("cancels the pending backend job when the video playbook is stopped", async () => {
	selection = "default"
	const scene = "Clara drinks coffee at her table"
	settingChoices.set(scene, ids["house-table"])
	holdVideo = true
	const { runWithUserContext } = await import("$lib/server/core/users")
	try {
		await runWithUserContext("user-1", async () => {
			const { callBuiltinTool } = await import("$lib/server/tools/registry")
			const { getToolJobExecutor } = await import("$lib/server/tools/jobs/service")
			const { cancelManualPlaybookRun, startManualPlaybookRun } =
				await import("$lib/server/playbooks/manual-runs")
			const { playbookRunId: runId } = await startManualPlaybookRun({
				playbookId: "generate-clara-video",
				triggeringUserId: "user-1",
				body: { inputs: { prompt: scene, entities: ["Clara", "Dog 3"] } },
			})
			const executor = getToolJobExecutor()
			let job: import("$lib/server/tools/jobs/store").ToolJob | undefined
			for (let attempt = 0; attempt < 500; attempt++) {
				job = executor.store.list().find((item) => item.name === "generate_video" && item.owner.runId === runId)
				if (job?.status === "pending") break
				await new Promise((resolve) => setTimeout(resolve, 10))
			}
			expect(job?.status).toBe("pending")
			expect(videoGenerations.at(-1)!.reference_images).toHaveLength(5)
			expect(cancelManualPlaybookRun("generate-clara-video")).toBe(true)
			const result = (await callBuiltinTool("read_playbook_run", {
				run_id: runId,
				wait_seconds: 10,
			})) as ToolResult
			expect(result.data?.status).toBe("cancelled")
			expect(videoCancellations).toContain(job!.id)
			expect(videoReceipts.get(job!.id)?.status).toBe("cancelled")
		})
	} finally {
		holdVideo = false
		settingChoices.delete(scene)
	}
})

const homeScenes = [
	{ scene: "  Clara drinking coffee at the table.\nA quiet morning.  ", image: "house-table" },
	{ scene: "Clara washing dishes in her kitchen", image: "house-sink" },
	{ scene: "Clara drinking coffee, not at a cafe, at her own table", image: "house-table" },
	{ scene: "Clara relaxing in her garden chair", image: "house-garden" },
	{ scene: "Clara arranging a telescope on her balcony at home", image: "house-garden" },
]
const homeGenerations = ["generate-clara-video"].flatMap((playbookId) =>
	homeScenes.map((scene) => ({ playbookId, ...scene })),
)
it.each(homeGenerations)(
	"$playbookId selects separate Clara and house references for $scene",
	async ({ playbookId, scene, image }) => {
		selection = "default"
		settingChoices.set(scene, ids[image])
		const imageBefore = generations.length,
			videoBefore = videoGenerations.length,
			agentBefore = requests.length
		try {
			const completed = await generateClara({ prompt: scene }, "user-1", "low", playbookId)
			expect(completed.result).toMatchObject({
				ok: true,
				data: { status: "succeeded", final: true },
				attachments: [{ assetId: expect.any(String) as unknown }],
			})
			const expectedBytes = [assetPaths.third, assetPaths.zero, assetPaths[image]].map((path) =>
				readFileSync(path),
			)
			if (playbookId === "generate-clara-image") {
				expect(generations).toHaveLength(imageBefore + 1)
				expect(videoGenerations).toHaveLength(videoBefore)
				const generated = generations.at(-1)!
				expect(generated.references).toEqual(expectedBytes)
				expect(generated.prompt.startsWith(scene + "\n\nStyle instructions:\n")).toBe(true)
				expect(generated.prompt).toContain(
					'Identity reference for Clara, the person requested as "Clara": <image1>, <image2>',
				)
				expect(generated.prompt).toContain("<image3>: Environment reference for the household's home.")
				expect(generated.prompt).not.toContain("<image3>: Identity reference")
				expect(generated.prompt).not.toContain("<image5>")
			} else {
				expect(videoGenerations).toHaveLength(videoBefore + 1)
				expect(generations).toHaveLength(imageBefore)
				const generated = videoGenerations.at(-1)!
				expect(generated.reference_images?.map((image) => Buffer.from(image.base64, "base64"))).toEqual(
					expectedBytes,
				)
				expect(generated.prompt).toContain(`Action and setting: ${scene}`)
				expect(generated.prompt).toContain(
					'Identity reference for Clara, the person requested as "Clara": <Picture 1>, <Picture 2>',
				)
				expect(generated.prompt).toContain("<Picture 3>: Environment reference for the household's home.")
				expect(generated.prompt).not.toContain("<Picture 5>")
				expect(generated.prompt).toContain("mandatory opening frame")
			}
			expect(requests).toHaveLength(agentBefore + 2)
			for (const request of requests.slice(agentBefore)) expect(request.thinking).toBe(false)
			const characterCatalog = catalogues.at(-1)!,
				houseCatalog = catalogues.at(-2)!
			expect(characterCatalog.map((item) => item.id).sort()).toEqual(
				[ids.best, ids.second, ids.third, ids.fourth, ids.zero].sort(),
			)
			expect(houseCatalog.map((item) => item.id).sort()).toEqual(
				[ids["house-table"], ids["house-sink"], ids["house-garden"]].sort(),
			)
			const settingPrompt = latestSettingPrompt()
			expect(settingPrompt).toContain(JSON.stringify(scene))
			expect(settingPrompt).toContain(
				JSON.stringify(
					houseCatalog.map(({ description }, index) => ({ reference: `REF${index + 1}`, description })),
				),
			)
			expect(settingPrompt).toContain("A weak match is never a reason to decide against home")
			const { getAppHandle } = await import("$lib/server/core/app-store")
			const children = getAppHandle()
				.listPlaybookRunEvents(completed.child!.runId)
				.filter((event) => event.eventType === "child_run")
				.map((event) => event.payload as { runId: string })
			expect(children).toHaveLength(2)
			for (const [index, child] of children.entries()) {
				const run = getAppHandle().getPlaybookRun(child.runId)!
				expect(run).toMatchObject({
					status: "succeeded",
					runAsUserId: "user-1",
					reasoningEffort: "low",
					inputs: {
						prompt: scene,
						person: index ? "Clara" : "house",
						purpose: index ? "character" : "home-setting",
					},
				})
				expect(
					directTools.find((call) => call.runId === child.runId && call.name === "media_list")!.args,
				).toMatchObject({
					tags: ["identity-seed"],
					people: [index ? "Clara" : "house"],
					fields: ["id", "description"],
				})
				expect(existsSync(join(root, "playbooks/artifacts/identity-seeds", child.runId))).toBe(false)
			}
			expect(existsSync(join(root, `playbooks/artifacts/${playbookId}`, completed.runId))).toBe(false)
		} finally {
			settingChoices.delete(scene)
		}
	},
)

const outsideScenes = [
	"Clara drinking coffee at a cafe table",
	"Clara washing dishes in a hotel kitchen",
	"Clara relaxing on a chair at the beach",
	"Clara drinking coffee at a friend's dining table",
	"Clara not at home, drinking coffee at a cafe",
	"Clara holding a mug in a portrait with an abstract background",
	"Clara reading; keep the setting ambiguous",
]
it.each(["generate-clara-video"].flatMap((playbookId) => outsideScenes.map((scene) => ({ playbookId, scene }))))(
	"$playbookId respects external or deliberately ambiguous setting: $scene",
	async ({ playbookId, scene }) => {
		selection = "default"
		const completed = await generateClara({ prompt: scene }, "user-1", "low", playbookId)
		expect(completed.result.ok).toBe(true)
		if (playbookId === "generate-clara-image") {
			expect(generations.at(-1)!.references).toHaveLength(2)
			expect(generations.at(-1)!.prompt).not.toContain("Home setting reference")
			expect(generations.at(-1)!.prompt).not.toContain("<image4>")
			expect(generations.at(-1)!.prompt.startsWith(scene)).toBe(true)
		} else {
			expect(videoGenerations.at(-1)!.reference_images).toHaveLength(2)
			expect(videoGenerations.at(-1)!.prompt).not.toContain("<Picture 4>")
			expect(videoGenerations.at(-1)!.prompt).toContain(`Action and setting: ${scene}`)
		}
		const settingPrompt = latestSettingPrompt()
		expect(settingPrompt).toContain("An explicitly different setting takes precedence over the activity")
		expect(settingPrompt).toContain("Do not infer home merely from a mug, chair, plant")
		expect(settingPrompt).toContain("Handle negation and contrasts by the actual requested location")
	},
)

it.each([
	{ person: "other", stored: "Other", extra: true },
	{ person: "οδυσσεύσ", stored: "Οδυσσεύς", extra: false },
])(
	"uses the same selector for person $person with the library's normalized matching",
	async ({ person, stored, extra }) => {
		const { runWithUserContext } = await import("$lib/server/core/users")
		const { updateMedia } = await import("$lib/server/chat/media-library")
		await runWithUserContext("user-1", async () => {
			for (const name of ["best", "second", "third"]) await updateMedia(ids[name], { people: [stored] })
		})
		selection = JSON.stringify([ids.third, ids.best])
		try {
			const result = await invoke(`${person} writing at a table`, "user-1", "low", { person, purpose: "character" })
			expect(result.result.ok).toBe(true)
			expect(JSON.parse(result.output!)).toMatchObject([{ id: ids.third }, { id: ids.best }])
			expect(catalogues.at(-1)!.map((item) => item.id)).toEqual(
				expect.arrayContaining([ids.best, ids.second, ids.third]),
			)
			expect(catalogues.at(-1)!).toHaveLength(extra ? 4 : 3)
			expect(requests.at(-1)!.prompt).toContain(`identity of ${JSON.stringify(person)}`)
		} finally {
			await runWithUserContext("user-1", async () => {
				for (const name of ["best", "second", "third"]) await updateMedia(ids[name], { people: ["Clara"] })
			})
		}
	},
)

it.each([
	{ name: "missing decision", value: "[]" },
	{ name: "nonboolean decision", value: '{"use_home":"true","image_ids":[]}' },
	{ name: "empty home selection", value: '{"use_home":true,"image_ids":[]}' },
	{
		name: "two home IDs",
		value: () => JSON.stringify({ use_home: true, image_ids: [ids["house-table"], ids["house-sink"]] }),
	},
	{ name: "non-home with an ID", value: () => JSON.stringify({ use_home: false, image_ids: [ids["house-table"]] }) },
	{ name: "character ID as house", value: () => JSON.stringify({ use_home: true, image_ids: [ids.best] }) },
	{ name: "private house ID", value: () => JSON.stringify({ use_home: true, image_ids: [ids.privateHouse] }) },
	{ name: "untagged house ID", value: () => JSON.stringify({ use_home: true, image_ids: [ids["house-untagged"]] }) },
])("rejects invalid environment selection: $name", async ({ value }) => {
	selection = "default"
	settingSelection = typeof value === "function" ? value() : value
	const before = videoGenerations.length
	try {
		const failed = await generateClaraVideo({ prompt: "Clara drinking coffee at the table" })
		expect(failed.result).toMatchObject({ ok: false, data: { status: "failed" } })
		expect(videoGenerations).toHaveLength(before)
	} finally {
		settingSelection = undefined
	}
})

it("generates images without any house or identity-image catalog", async () => {
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { updateMedia } = await import("$lib/server/chat/media-library")
	await runWithUserContext("user-1", async () => {
		for (const name of ["house-table", "house-sink", "house-garden"]) await updateMedia(ids[name], { tags: [] })
	})
	try {
		selection = "default"
		const before = requests.length
		const completed = await generateClara({ prompt: "Clara drinking coffee at the table" })
		expect(completed.result.ok).toBe(true)
		expect(generations.at(-1)!.references).toEqual([])
		expect(requests).toHaveLength(before)
	} finally {
		await runWithUserContext("user-1", async () => {
			for (const name of ["house-table", "house-sink", "house-garden"])
				await updateMedia(ids[name], { tags: ["identity-seed"] })
		})
	}
})

it("reports an empty identity-image catalog before invoking the agent", async () => {
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { updateMedia } = await import("$lib/server/chat/media-library")
	await runWithUserContext("user-1", async () => {
		for (const [name, id] of Object.entries(ids))
			if (!name.startsWith("private")) await updateMedia(id, { tags: [] })
	})
	const before = requests.length
	const failed = await invoke()
	expect(failed.result).toMatchObject({ ok: false, data: { status: "failed" } })
	expect(failed.result.text).toContain("No identity-seed images are available")
	expect(requests).toHaveLength(before)
	expect(
		JSON.parse(
			readFileSync(
				join(root, "playbooks/artifacts/identity-seeds", failed.runId, "available-images.json"),
				"utf8",
			),
		),
	).toEqual([])
	expect(directTools.filter((call) => call.runId === failed.runId && call.name === "media_get")).toEqual([])
})

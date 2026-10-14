import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import type { ToolResult } from "$lib/server/tools/types"

let root: string
let selection = "default"
let reasoningLevels = ["low", "medium", "xhigh"]
let defaultReasoningEffort = "medium"
const requests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
const workspaces: string[] = []
const catalogues: { id: string; description: string }[][] = []
const ids: Record<string, string> = {}
const assetPaths: Record<string, string> = {}
const directTools: { runId: string; name: string; args: Record<string, unknown> }[] = []
const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
	"base64",
)
const generations: import("$lib/server/integrations/imagegen").ImageGenerationInput[] = []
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
							tools: denyGeneration ? { generate_image: "deny" } : {},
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
					create: (request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
						requests.push(structuredClone(request))
						const written = request.messages.some((message) => message.role === "tool")
						if (written)
							return Promise.resolve({
								*[Symbol.asyncIterator]() {
									yield { choices: [{ delta: { content: "Saved the selected image IDs." } }] }
								},
							})
						const content = request.messages.find((message) => message.role === "user")?.content
						if (typeof content !== "string") throw new Error("Image-selection prompt missing")
						const match = /JSON-encoded\):\n("[^\n]+")/.exec(content)
						if (!match) throw new Error("Selected-image-IDs file path missing")
						const path = JSON.parse(match[1]) as string
						workspaces.push(dirname(path))
						catalogues.push(
							JSON.parse(readFileSync(join(dirname(path), "available-images.json"), "utf8")) as {
								id: string
								description: string
							}[],
						)
						return Promise.resolve({
							*[Symbol.asyncIterator]() {
								yield {
									choices: [
										{
											delta: {
												tool_calls: [
													{
														index: 0,
														id: `selection-${requests.length}`,
														function: {
															name: "write_file",
															arguments: JSON.stringify({
																path,
																content:
																	selection === "default"
																		? JSON.stringify([
																				ids.third,
																				ids.zero,
																				ids.best,
																			])
																		: selection,
																_execution: { mode: "wait" },
															}),
														},
													},
												],
											},
										},
									],
								}
							},
						})
					},
				},
			},
		}),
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
			generateQwenImage: (input: import("$lib/server/integrations/imagegen").ImageGenerationInput) => {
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
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { saveAssetBuffer, getAssetPath } = await import("$lib/server/chat/assets")
	const { updateMedia } = await import("$lib/server/chat/media-library")
	const { getUserStateHandle } = await import("$lib/server/core/user-db")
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
			getUserStateHandle().db.prepare("UPDATE assets SET created_at = ? WHERE id = ?").run(createdAt, asset.id)
		}
	})
	await runWithUserContext("user-2", async () => {
		const asset = await saveAssetBuffer(Buffer.from("private"), {
			filename: "private.png",
			mimeType: "image/png",
			source: "upload",
		})
		ids.private = asset.id
		await updateMedia(asset.id, { tags: ["identity-seed", "writing", "seated", "side-braid", "private-only"] })
	})
})

afterAll(async () => {
	await (await import("$lib/server/playbooks/queue-worker")).stopPlaybookQueue()
	await (await import("$lib/server/tools/jobs/service")).stopToolJobs()
	await (await import("$lib/server/integrations/mcp-pool")).shutdownPool()
	for (const name of ["paths", "settings"]) vi.doUnmock(`$lib/server/core/${name}`)
	vi.doUnmock("$lib/server/integrations/llm")
	vi.doUnmock("$lib/server/observability/run-logs")
	vi.doUnmock("$lib/server/integrations/imagegen")
	if (root) rmSync(root, { recursive: true, force: true })
})

async function invoke(
	prompt = "Clara writing in a notebook, seated, with a side braid",
	userId = "user-1",
	reasoningEffort?: string,
) {
	const { runWithUserContext } = await import("$lib/server/core/users")
	return runWithUserContext(userId, () => invokeAsCurrentUser(prompt, reasoningEffort))
}

async function invokeAsCurrentUser(prompt: string, reasoningEffort?: string) {
	const { callBuiltinTool } = await import("$lib/server/tools/registry")
	const { getAppHandle } = await import("$lib/server/core/app-db")
	const started = (await callBuiltinTool("run_playbook", {
		reasoning_effort: reasoningEffort,
		playbook_id: "identity-seeds",
		inputs: { prompt },
	})) as ToolResult
	const runId = String(started.data?.runId)
	const result = (await callBuiltinTool("read_playbook_run", { run_id: runId, wait_seconds: 10 })) as ToolResult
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
	expect(images.map((image) => image.id)).toEqual([ids.third, ids.zero, ids.best])
	expect(Object.keys(images[0]).sort()).toEqual(["description", "filename", "id", "tags", "url"])
	expect(completed.result.text).toContain(completed.output!.trim())
	expect(completed.run).toMatchObject({ triggeringUserId: "user-1", runAsUserId: "user-1" })
	expect(requests[before].reasoning_effort).toBe("medium")
	expect(requests.length - before).toBe(2) // One agent turn writes the file; the next acknowledges it.
	const promptInput = requests[before].messages.find((message) => message.role === "user")?.content
	expect(promptInput).toContain(JSON.stringify("Clara writing in a notebook, seated, with a side braid"))
	expect(promptInput).toContain(JSON.stringify(catalogues.at(-1)))
	expect(promptInput).toContain('_execution: {"mode":"wait"}')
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
		"media_get",
		"media_get",
		"media_get",
	])
	expect(
		directTools.find((call) => call.runId === completed.runId && call.name === "media_list")!.args,
	).not.toHaveProperty("keywords")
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

it.each(["low", "medium", "xhigh"])(
	"uses reasoning level %s on every model turn and stores it for recovery",
	async (effort) => {
		selection = "default"
		const before = requests.length
		const completed = await invoke("Clara writing", "user-1", effort)
		expect(completed.result.ok).toBe(true)
		expect(completed.run).toMatchObject({ reasoningEffort: effort })
		const { getAppHandle } = await import("$lib/server/core/app-db")
		expect(
			getAppHandle()
				.listWorkItems()
				.find((item) => item.id === completed.runId)?.reasoningEffort,
		).toBe(effort)
		for (const request of requests.slice(before)) {
			expect(request.reasoning_effort).toBe(effort)
			expect(JSON.stringify(request.messages)).not.toContain("Run mode:")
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
		for (const request of requests.slice(before)) expect(request.reasoning_effort).toBe("thorough")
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
	{ name: "unknown ID", content: () => JSON.stringify(["invented", ids.best, ids.second]) },
	{ name: "empty selection", content: () => "[]" },
	{ name: "one ID", content: () => JSON.stringify([ids.best]) },
	{ name: "two IDs", content: () => JSON.stringify([ids.best, ids.second]) },
	{ name: "other user ID", content: () => JSON.stringify([ids.private, ids.best, ids.second]) },
	{ name: "wrong shape", content: () => '{"ids":["invented"]}' },
	{ name: "broken JSON", content: () => "broken JSON" },
	{ name: "duplicate ID", content: () => JSON.stringify([ids.best, ids.best, ids.third]) },
	{ name: "more than three IDs", content: () => JSON.stringify([ids.best, ids.second, ids.third, ids.fourth]) },
	{ name: "audio ID", content: () => JSON.stringify([ids.audio, ids.best, ids.second]) },
	{ name: "unscoped ID", content: () => JSON.stringify([ids.unscoped, ids.best, ids.second]) },
])("rejects invalid selected image IDs: $name", async ({ content }) => {
	selection = content()
	const failed = await invoke()
	expect(failed.result).toMatchObject({ ok: false, data: { status: "failed", final: true } })
	expect(failed.output).toBeUndefined()
	expect(
		readFileSync(join(root, "playbooks/artifacts/identity-seeds", failed.runId, "selected-image-ids.json"), "utf8"),
	).toBe(selection)
	expect(directTools.filter((call) => call.runId === failed.runId && call.name === "media_get")).toEqual([])
	expect(existsSync(join(root, "playbooks/artifacts/identity-seeds", failed.runId, "available-images.json"))).toBe(
		true,
	)
})

it("returns exactly three closest references even when the scene has no matching tags or activity", async () => {
	selection = JSON.stringify([ids.zero, ids.third, ids.second])
	const completed = await invoke("Clara piloting a submarine through an underwater volcano")
	expect(completed.result.ok).toBe(true)
	expect(JSON.parse(completed.output!)).toMatchObject([{ id: ids.zero }, { id: ids.third }, { id: ids.second }])
	const promptInput = requests.at(-2)!.messages.find((message) => message.role === "user")?.content
	expect(promptInput).toContain("Select exactly three images, ordered by strongest match to the prompt")
	expect(promptInput).toContain("best match first, second-best next, third-best last")
	expect(promptInput).toContain("Always choose the three")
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
				description: `Clara portrait ${index}. Visible face and hairstyle.`,
			})
		}
	})
	try {
		selection = JSON.stringify([ids.zero, extra[100], ids.third])
		const completed = await invoke()
		expect(completed.result.ok).toBe(true)
		expect(JSON.parse(completed.output!)).toMatchObject([{ id: ids.zero }, { id: extra[100] }, { id: ids.third }])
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
	selection = JSON.stringify([ids.best, ids.second, ids.third])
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
		expect(JSON.parse(output)).toHaveLength(3)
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

async function generateClara(inputs: Record<string, string>, userId = "user-1", reasoningEffort?: string) {
	const { runWithUserContext } = await import("$lib/server/core/users")
	return runWithUserContext(userId, async () => {
		const { callBuiltinTool } = await import("$lib/server/tools/registry")
		const { getAppHandle } = await import("$lib/server/core/app-db")
		const started = (await callBuiltinTool("run_playbook", {
			playbook_id: "generate-clara-image",
			reasoning_effort: reasoningEffort,
			inputs,
		})) as ToolResult
		const runId = String(started.data?.runId)
		const result = (await callBuiltinTool("read_playbook_run", { run_id: runId, wait_seconds: 10 })) as ToolResult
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

it("generates Clara with the default preset, preserves the prompt byte for byte, and returns an owned attachment", async () => {
	selection = JSON.stringify([ids.best, ids.second, ids.third])
	const scene = "  Clara writes in a notebook. A quiet, wistful evening.\nKeep the setting ambiguous.  "
	const before = generations.length
	const agentBefore = requests.length
	const completed = await generateClara({ prompt: scene }, "user-1", "low")
	expect(completed.result).toMatchObject({
		ok: true,
		data: { status: "succeeded", final: true },
		attachments: [{ assetId: expect.any(String) as unknown, alt: "Generated image of Clara" }],
	})
	expect(completed.run).toMatchObject({ runAsUserId: "user-1", reasoningEffort: "low" })
	for (const request of requests.slice(agentBefore)) expect(request.reasoning_effort).toBe("low")
	expect(requests.length - agentBefore).toBe(2) // The identity-selection agent only; no scene rewrite agent.
	const generation = generations[before]
	expect(generation.prompt.startsWith(scene + "\n\nStyle instructions:\n")).toBe(true)
	const { appRoot } = await import("$lib/server/core/app-root")
	const style = JSON.parse(readFileSync(join(appRoot(), "data/image-styles/clara-anime.json"), "utf8")) as {
		instructions: string
	}
	expect(generation.prompt).toContain(style.instructions)
	expect(generation.prompt).toContain("<image1>: Identity reference")
	expect(generation.prompt).toContain("<image3>: Identity reference")
	expect(generation.references).toEqual(
		[assetPaths.best, assetPaths.second, assetPaths.third].map((path) => readFileSync(path)),
	)
	expect(generations.length - before).toBe(1)
	const { getAppHandle } = await import("$lib/server/core/app-db")
	expect(getAppHandle().getPlaybookRun(completed.child!.runId)).toMatchObject({
		playbookId: "identity-seeds",
		reasoningEffort: "low",
		status: "succeeded",
		runAsUserId: "user-1",
		inputs: { prompt: scene },
	})
	expect(existsSync(join(root, "playbooks/artifacts/identity-seeds", completed.child!.runId))).toBe(false)
	expect(existsSync(join(root, "playbooks/artifacts/generate-clara-image", completed.runId))).toBe(false)
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { getAsset, getAssetPath } = await import("$lib/server/chat/assets")
	const assetId = completed.result.attachments![0].assetId
	await runWithUserContext("user-1", async () => {
		expect(getAsset(assetId)?.mimeType).toBe("image/png")
		expect(readFileSync(getAssetPath(assetId)!)).toEqual(png)
		const { getToolJobExecutor } = await import("$lib/server/tools/jobs/service")
		const job = getToolJobExecutor()
			.store.list()
			.find((item) => item.name === "generate_image" && item.owner.runId === completed.runId)!
		expect(job.status).toBe("succeeded")
		expect(job.result?.attachments).toEqual(completed.result.attachments)
	})
	const { callBuiltinTool } = await import("$lib/server/tools/registry")
	await runWithUserContext("user-2", async () => {
		const foreign = (await callBuiltinTool("read_playbook_run", { run_id: completed.runId })) as ToolResult
		expect(foreign.ok).toBe(false)
		expect(foreign.attachments).toBeUndefined()
		expect(getAsset(assetId)).toBeNull()
	})
})

it("accepts an explicit preset with all three selected identity references", async () => {
	selection = JSON.stringify([ids.best, ids.second, ids.third])
	const completed = await generateClara({ prompt: "Clara reads", style: "clara-anime" })
	expect(completed.result.ok).toBe(true)
	expect(generations.at(-1)!.references).toHaveLength(3)
	expect(generations.at(-1)!.prompt).toContain("<image3>")
})

it.each(["watercolor", "../../video/clara-visual-profile"])(
	"rejects unknown style %s before agent work or generation",
	async (style) => {
		const before = generations.length,
			agentBefore = requests.length
		const failed = await generateClara({ prompt: "Clara reads", style })
		expect(failed.result.ok).toBe(false)
		expect(failed.result.text).toContain("Unknown image style preset")
		expect(failed.child).toBeUndefined()
		expect(generations).toHaveLength(before)
		expect(requests).toHaveLength(agentBefore)
	},
)

it("stops before generation when identity selection contains invalid IDs or the wrong number of references", async () => {
	const before = generations.length
	selection = JSON.stringify(["invented", ids.best, ids.second])
	const invalid = await generateClara({ prompt: "Clara reads" })
	expect(invalid.result.ok).toBe(false)
	expect(invalid.result.text).toContain("Selected image IDs must come from available-images.json")
	selection = "[]"
	const empty = await generateClara({ prompt: "Clara reads" })
	expect(empty.result.ok).toBe(false)
	expect(empty.result.text).toContain("exactly three nonempty strings")
	expect(generations).toHaveLength(before)
})

it("honors generation permissions and rejects missing input before creating work files", async () => {
	const before = generations.length
	selection = JSON.stringify([ids.best, ids.second, ids.third])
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
	selection = JSON.stringify([ids.best, ids.second, ids.third])
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { getAppHandle } = await import("$lib/server/core/app-db")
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
			inputs: { prompt: "Clara writes" },
		})
		const invokeEngine = () =>
			executePlaybook(
				definition,
				settings,
				undefined,
				undefined,
				{ prompt: "Clara writes" },
				"medium",
				undefined,
				{ runId },
			)
		const first = invokeEngine()
		let event = await first.next()
		while (!event.done && event.value.type !== "node:complete") event = await first.next()
		if (event.done || event.value.type !== "node:complete") throw new Error("Image pipeline did not complete")
		const output = event.value.output
		await first.return(undefined)
		const checkpoint = join(root, "playbooks/artifacts/generate-clara-image/.work", `orchestrator.${runId}.json`)
		const cache = JSON.parse(readFileSync(checkpoint, "utf8")) as Record<string, string>
		delete cache["call:1"] // Child run committed its result before the parent helper could checkpoint it.
		delete cache["call:6"] // Image job committed its result before the parent helper could checkpoint it.
		delete cache["call:7"]
		writeFileSync(checkpoint, JSON.stringify(cache))
		const before = generations.length,
			agentBefore = requests.length
		let replayed: string | undefined
		for await (const item of invokeEngine()) if (item.type === "node:complete") replayed = item.output
		expect(replayed).toBe(output)
		expect(generations).toHaveLength(before)
		expect(requests).toHaveLength(agentBefore)
		expect(existsSync(checkpoint)).toBe(false)
		expect(existsSync(join(root, "playbooks/artifacts/generate-clara-image", runId))).toBe(false)
	})
})

it("retains an uncertain generation receipt instead of submitting a duplicate on recovery", async () => {
	selection = JSON.stringify([ids.best, ids.second, ids.third])
	unknownGeneration = true
	let failed: Awaited<ReturnType<typeof generateClara>>
	try {
		failed = await generateClara({ prompt: "Clara reads" })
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
		delete cache["call:6"]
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
			{ prompt: "Clara reads" },
			"medium",
			undefined,
			{ runId: failed.runId },
		))
			if (item.type === "node:error") errors.push(item.error)
		expect(errors.join(" ")).toContain("uncertain")
		expect(generations).toHaveLength(before)
	})
})

it("reports an empty identity-image catalog before invoking the agent", async () => {
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { updateMedia } = await import("$lib/server/chat/media-library")
	await runWithUserContext("user-1", async () => {
		for (const [name, id] of Object.entries(ids)) if (name !== "private") await updateMedia(id, { tags: [] })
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

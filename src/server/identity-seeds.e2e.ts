import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import type { ToolResult } from "$lib/server/tools/types"

let root: string
let selection = '["writing","seated","side-braid","writing"]'
const requests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
const workspaces: string[] = []
const vocabularies: string[][] = []
const ids: Record<string, string> = {}
const assetPaths: Record<string, string> = {}
const directTools: { runId: string; name: string }[] = []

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
				contextSize: 250_000,
				workspace: root,
				mcpServers: [],
				toolPermissions: { profiles: { playbooks: { default: "allow", tools: {}, common: ["write_file"] } } },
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
									yield { choices: [{ delta: { content: "Saved the selected tags." } }] }
								},
							})
						const content = request.messages.find((message) => message.role === "user")?.content
						if (typeof content !== "string") throw new Error("Tag-selection prompt missing")
						const match = /JSON-encoded\):\n("[^\n]+")/.exec(content)
						if (!match) throw new Error("Selected-tags file path missing")
						const path = JSON.parse(match[1]) as string
						workspaces.push(dirname(path))
						vocabularies.push(
							JSON.parse(readFileSync(join(dirname(path), "available-tags.json"), "utf8")) as string[],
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
																content: selection,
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
			log: (event: { eventType: string; toolName?: string }) => {
				if (event.eventType === "orchestrator_tool" && event.toolName)
					directTools.push({ runId, name: event.toolName })
			},
			stepLogPath: () => "",
			flush: () => Promise.resolve(),
			finish: () => Promise.resolve(),
		}),
	}))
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
			const asset = await saveAssetBuffer(Buffer.from(name), {
				filename: `${name}.${mimeType === "image/png" ? "png" : "wav"}`,
				mimeType,
				source: "upload",
			})
			ids[name] = asset.id
			assetPaths[name] = getAssetPath(asset.id)!
			await updateMedia(asset.id, { tags: [...tags], description: `${name} reference` })
			getUserStateHandle().db.prepare("UPDATE assets SET created_at = ? WHERE id = ?").run(createdAt, asset.id)
		}
	})
	await runWithUserContext("user-2", async () => {
		const asset = await saveAssetBuffer(Buffer.from("private"), {
			filename: "private.png",
			mimeType: "image/png",
			source: "upload",
		})
		await updateMedia(asset.id, { tags: ["identity-seed", "writing", "seated", "side-braid", "private-only"] })
	})
})

afterAll(async () => {
	await (await import("$lib/server/playbooks/queue-worker")).stopPlaybookQueue()
	await (await import("$lib/server/integrations/mcp-pool")).shutdownPool()
	for (const name of ["paths", "settings"]) vi.doUnmock(`$lib/server/core/${name}`)
	vi.doUnmock("$lib/server/integrations/llm")
	vi.doUnmock("$lib/server/observability/run-logs")
	if (root) rmSync(root, { recursive: true, force: true })
})

async function invoke(prompt = "Clara writing in a notebook, seated, with a side braid", userId = "user-1") {
	const { runWithUserContext } = await import("$lib/server/core/users")
	return runWithUserContext(userId, () => invokeAsCurrentUser(prompt))
}

async function invokeAsCurrentUser(prompt: string) {
	const { callBuiltinTool } = await import("$lib/server/tools/registry")
	const { getAppHandle } = await import("$lib/server/core/app-db")
	const started = (await callBuiltinTool("run_playbook", {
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

it("runs the bundled playbook with an agent-written tag file and returns the three ranked images after cleanup", async () => {
	const { callBuiltinTool } = await import("$lib/server/tools/registry")
	expect(await callBuiltinTool("list_playbooks", {})).toMatchObject({
		data: { playbooks: expect.arrayContaining([expect.objectContaining({ id: "identity-seeds" })]) as unknown[] },
	})
	const before = requests.length
	const completed = await invoke()
	expect(completed.result).toMatchObject({ ok: true, data: { status: "succeeded", final: true } })
	const images = JSON.parse(completed.output!) as { id: string; match_count: number; tags: string[] }[]
	expect(images.map((image) => image.id)).toEqual([ids.best, ids.second, ids.third])
	expect(images.map((image) => image.match_count)).toEqual([3, 2, 1])
	expect(completed.result.text).toContain(completed.output!.trim())
	expect(completed.run).toMatchObject({ triggeringUserId: "user-1", runAsUserId: "user-1" })
	expect(requests.length - before).toBe(2) // One agent turn writes the file; the next acknowledges it.
	const promptInput = requests[before].messages.find((message) => message.role === "user")?.content
	expect(promptInput).toContain(JSON.stringify("Clara writing in a notebook, seated, with a side braid"))
	expect(promptInput).toContain(JSON.stringify(vocabularies.at(-1)))
	expect(promptInput).toContain('_execution: {"mode":"wait"}')
	expect(vocabularies.at(-1)).toEqual(expect.arrayContaining(["identity-seed", "writing", "seated", "side-braid"]))
	expect(vocabularies.at(-1)).not.toContain("unscoped-only")
	expect(vocabularies.at(-1)).not.toContain("private-only")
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

it("does not fall back to another user's identity seeds when the caller's library is empty", async () => {
	const before = requests.length
	const failed = await invoke("Writing while seated with a side braid", "clara")
	expect(failed.run).toMatchObject({ triggeringUserId: "clara", runAsUserId: "clara", status: "failed" })
	expect(failed.result.text).toContain("No selectable identity-seed tags are available")
	expect(requests).toHaveLength(before)
})

it.each(["[]", '["identity-seed"]', '["invented"]', '{"tags":["writing"]}', "broken JSON"])(
	"rejects invalid agent selection %s before the image search",
	async (content) => {
		selection = content
		const failed = await invoke()
		expect(failed.result).toMatchObject({ ok: false, data: { status: "failed", final: true } })
		expect(failed.output).toBeUndefined()
		expect(
			readFileSync(join(root, "playbooks/artifacts/identity-seeds", failed.runId, "selected-tags.json"), "utf8"),
		).toBe(content)
		expect(directTools.filter((call) => call.runId === failed.runId && call.name === "media_list")).toEqual([])
		expect(existsSync(join(root, "playbooks/artifacts/identity-seeds", failed.runId, "available-tags.json"))).toBe(
			true,
		)
	},
)

it("returns fewer images, including an empty array, without relaxing the selected-tag requirement", async () => {
	selection = '["side-braid"]'
	const one = await invoke()
	expect(one.result.ok).toBe(true)
	expect(JSON.parse(one.output!)).toMatchObject([{ id: ids.best, match_count: 1 }])
	selection = '["audio-only"]'
	const none = await invoke()
	expect(none.result.ok).toBe(true)
	expect(JSON.parse(none.output!)).toEqual([])
	expect(existsSync(join(root, "playbooks/artifacts/identity-seeds", none.runId))).toBe(false)
})

it("replays the actual bundled pipeline after cleanup without rereading deleted files or invoking the agent again", async () => {
	selection = '["writing","seated","side-braid"]'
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
				"balanced",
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

it("reports an empty identity-seed vocabulary before invoking the agent or searching for images", async () => {
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { updateMedia } = await import("$lib/server/chat/media-library")
	await runWithUserContext("user-1", async () => {
		for (const id of Object.values(ids)) await updateMedia(id, { tags: [] })
	})
	const before = requests.length
	const failed = await invoke()
	expect(failed.result).toMatchObject({ ok: false, data: { status: "failed" } })
	expect(failed.result.text).toContain("No selectable identity-seed tags are available")
	expect(requests).toHaveLength(before)
	expect(
		JSON.parse(
			readFileSync(join(root, "playbooks/artifacts/identity-seeds", failed.runId, "available-tags.json"), "utf8"),
		),
	).toEqual([])
	expect(directTools.filter((call) => call.runId === failed.runId && call.name === "media_list")).toEqual([])
})

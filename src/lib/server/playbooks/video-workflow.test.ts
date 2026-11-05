import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { runOrchestrator, type OrchestratorRuntime } from "./orchestrator-runner"
import { createStepControl } from "./step-control"
import { decodePlaybookResult } from "./result"
import type { ToolResult } from "../tools/types"

const mocks = vi.hoisted(() => ({
	render: vi.fn<
		(input: { name: string; args: Record<string, unknown>; resources: string[] }) => Promise<ToolResult>
	>(),
	nested: vi.fn(),
	source: vi.fn(),
	permission: vi.fn(),
}))
vi.mock("../tools/jobs/service", () => ({ dispatchToolJob: mocks.render }))
vi.mock("./nested-playbook", () => ({ runNestedPlaybook: mocks.nested }))
vi.mock("./video-render", () => ({ videoSource: mocks.source }))
vi.mock("../tools/permissions", () => ({ assertToolAllowed: mocks.permission }))
const folders: string[] = []
afterEach(() => {
	vi.resetAllMocks()
	for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true })
})
beforeEach(() => {
	mocks.render.mockResolvedValue({
		ok: true,
		text: "Saved video",
		attachments: [{ assetId: "video" }],
		data: { asset_id: "video" },
	})
	mocks.source.mockReturnValue({
		asset_id: "opening",
		tool: "generate_image",
		styles: [{ id: "saved", triggers: ["Frozen watercolor style"], strength: 1 }],
	})
	mocks.nested.mockImplementation(({ playbookId }: { playbookId: string }) =>
		Promise.resolve(
			JSON.stringify(
				playbookId === "visual-identity"
					? { subject: "Clara", description: "Saved appearance", recipe_sha256: "a".repeat(64) }
					: { result: { ok: true, attachments: [{ assetId: "opening" }] } },
			),
		),
	)
})
function setup(inputs: Record<string, unknown>) {
	const cwd = mkdtempSync(join(tmpdir(), "clara-video-orchestrator-"))
	folders.push(cwd)
	const cache = new Map<string, string>()
	const runtime: OrchestratorRuntime = {
		settings: { llmBaseUrl: "", llmApiKey: "", defaultModel: "", mcpServers: [], workspace: cwd },
		playbookDir: resolve("data/playbooks/generate-clara-video"),
		workDir: cwd,
		workspace: cwd,
		playbookId: "generate-clara-video",
		runId: "stable-run",
		toolPermissionScope: { profile: "chat", settings: {} },
		toolContext: {},
		mcpHandles: [],
		client: {} as never,
		model: "unused",
		stepControl: createStepControl({ timeout: 0 }),
		stepId: "orchestrator",
		stepLabel: "orchestrator",
		loopPath: "",
		initialOutputs: Object.fromEntries(
			Object.entries(inputs).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]),
		),
		checkpoint: {
			delete: (key) => {
				cache.delete(key)
				return Promise.resolve()
			},
			get: (key) => cache.get(key),
			set: (key, value) => {
				cache.set(key, value)
				return Promise.resolve()
			},
		},
	}
	return async () => {
		const gen = runOrchestrator(join(runtime.playbookDir, "playbook.js"), runtime)
		let next = await gen.next()
		while (!next.done) next = await gen.next()
		return decodePlaybookResult(next.value)
	}
}
it("runs its shell preparation, creates one opening image and replays checkpoints without repeating media work", async () => {
	const run = setup({
		prompt: "She waves",
		start_frame_prompt: "Standing by a window",
		start_frame_options: { adapters: [{ id: "retroanime" }, { id: "darkbrush", strength: 0.3 }] },
		frames: 17,
		fps: 12,
		nsfw: false,
	})
	expect(await run()).toMatchObject({ ok: true, attachments: [{ assetId: "video" }] })
	expect(mocks.nested).toHaveBeenCalledTimes(1)
	expect(mocks.nested.mock.calls[0][0]).toMatchObject({
		playbookId: "generate-clara-image",
		inputs: {
			prompt: "Standing by a window",
			adapters: [{ id: "retroanime" }, { id: "darkbrush", strength: 0.3 }],
			entities: '["Clara"]',
			nsfw: false,
		},
	})
	expect(mocks.render).toHaveBeenCalledTimes(1)
	expect(mocks.render.mock.calls[0][0]).toMatchObject({
		name: "video_render",
		resources: ["host:gpu-b60"],
		args: {
			start_frame: "opening",
			frames: 17,
			duration_seconds: 17 / 12,
			prompt: "She waves\n\nFrozen watercolor style",
			provenance: { identities: [] },
		},
	})
	const args = mocks.render.mock.calls[0][0].args
	expect(args).not.toHaveProperty("entities")
	expect(args.parameters).toMatchObject({ start_frame: "opening" })
	expect(await run()).toMatchObject({ ok: true })
	expect(mocks.nested).toHaveBeenCalledTimes(1)
	expect(mocks.render).toHaveBeenCalledTimes(1)
	expect(mocks.source).toHaveBeenCalledTimes(1)
})
it("animates an existing image without creating another or adding text identity", async () => {
	const run = setup({ prompt: "Still camera", start_frame: "owned", end_frame: "ending" })
	await run()
	expect(mocks.nested).not.toHaveBeenCalled()
	expect(mocks.render.mock.calls[0][0].args).toMatchObject({
		start_frame: "owned",
		end_frame: "ending",
		provenance: { identities: [] },
	})
})
it("adds configured identity only to text-only MiniMax, and honors an explicit empty subject list", async () => {
	await setup({ model: "minimax-h3", prompt: "She waves", seed: "42" })()
	expect(mocks.nested).toHaveBeenCalledWith(
		expect.objectContaining({ playbookId: "visual-identity", inputs: { subject: "Clara" } }),
	)
	expect(mocks.render.mock.calls[0][0].args).toMatchObject({
		prompt: "Saved appearance\n\nShe waves",
		seed: 42,
		include_audio: true,
	})
	mocks.nested.mockClear()
	mocks.render.mockClear()
	await setup({ model: "minimax-h3", prompt: "A boat", entities: [] })()
	expect(mocks.nested).not.toHaveBeenCalled()
	expect(mocks.render.mock.calls[0][0].args.prompt).toBe("A boat")
})
it.each([{ id: "none", trigger: "Ignored", strength: 1 }, { id: "paint", trigger: "Ignored", strength: 0 }, null])(
	"does not invent a style for an unstyled starting image: %j",
	async (style) => {
		mocks.source.mockReturnValue({ asset_id: "owned", tool: "generate_image", styles: style ? [style] : [] })
		await setup({ prompt: "Motion", start_frame: "owned" })()
		expect(mocks.render.mock.calls[0][0].args.prompt).toBe("Motion")
	},
)
it("preserves failed private-render outcomes for inspection", async () => {
	mocks.render.mockResolvedValue({
		ok: false,
		text: "Inspect existing job",
		data: { outcomeUnknown: true, video_job_id: "accepted" },
	})
	expect(await setup({ prompt: "Motion", start_frame: "owned" })()).toMatchObject({
		ok: false,
		data: { outcomeUnknown: true, video_job_id: "accepted" },
	})
})

it("retains an older cached single-style source when resuming video work", async () => {
	mocks.source.mockReturnValue({
		asset_id: "owned",
		tool: "generate_image",
		style: { id: "paint", trigger: "Saved old paint", strength: 0.7 },
	})
	await setup({ prompt: "Motion", start_frame: "owned" })()
	expect(mocks.render.mock.calls[0][0].args).toMatchObject({
		prompt: "Motion\n\nSaved old paint",
		provenance: {
			start_frame_styles: [{ asset_id: "owned", id: "paint", trigger: "Saved old paint", strength: 0.7 }],
		},
	})
})

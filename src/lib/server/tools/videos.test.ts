import { expect, it, vi } from "vitest"
import { testTool, testToolContext } from "./native-tool-test-support"
import { getBuiltinToolDefinitions } from "./registry"
const physical = vi.hoisted(() =>
	vi.fn<
		(
			...args: Parameters<typeof import("../../../server/tool-playbook-effect").manualPlaybookEffect>
		) => Promise<unknown>
	>(),
)
import { executionResources } from "./execution-policy"
vi.mock("../../../server/tool-playbook-effect", () => ({ manualPlaybookEffect: physical }))
it("forwards one public video tool to its editable playbook without reserving a GPU", async () => {
	expect(
		getBuiltinToolDefinitions().filter(
			(tool) => tool.type === "function" && tool.function.name === "generate_video",
		),
	).toHaveLength(1)
	const args = { prompt: "A boat", include_audio: false, start_frame_options: { style: "retroanime" } }
	const ctx = testToolContext({ parentJobId: "stable-job" })
	ctx.invocation!.owner.parentJobId = "stable-job"
	physical.mockResolvedValue({
		output: JSON.stringify({
			type: "playbook-result",
			result: { ok: true, text: "Saved", attachments: [{ assetId: "video" }] },
		}),
	})
	expect(await testTool("generate_video").execute(args, ctx)).toMatchObject({
		ok: true,
		attachments: [{ assetId: "video" }],
	})
	expect(physical).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ playbookId: "generate-clara-video", inputs: args }),
		expect.objectContaining({ owner: expect.objectContaining({ parentJobId: "stable-job" }) as unknown }),
		expect.any(AbortSignal),
	)
	expect(executionResources("generate_video", "user-1")).toEqual([])
	const definition = testTool("generate_video").definition
	if (definition.type !== "function") throw new Error("Missing video tool")
	expect(Object.keys(definition.function.parameters!.properties!)).toEqual(
		expect.arrayContaining([
			"prompt",
			"start_frame",
			"end_frame",
			"reference_images",
			"reference_videos",
			"reference_audios",
			"start_frame_options",
		]),
	)
})

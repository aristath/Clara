import { expect, it, vi } from "vitest"
import { videoTools } from "./videos"
import { executeToolPlaybook } from "./playbooks"
import { executionResources } from "./execution-policy"
vi.mock("./playbooks", () => ({ executeToolPlaybook: vi.fn() }))
it("forwards one public video tool to its editable playbook without reserving a GPU", async () => {
	expect(videoTools.map((tool) => tool.name)).toEqual(["generate_video"])
	const args = { prompt: "A boat", entities: [], include_audio: false, start_frame_options: { style: "retroanime" } }
	const ctx = { parentJobId: "stable-job" }
	vi.mocked(executeToolPlaybook).mockResolvedValue({ ok: true, text: "Saved", attachments: [{ assetId: "video" }] })
	expect(await videoTools[0].execute(args, ctx)).toMatchObject({ ok: true, attachments: [{ assetId: "video" }] })
	expect(executeToolPlaybook).toHaveBeenCalledExactlyOnceWith("generate-clara-video", args, ctx)
	expect(executionResources("generate_video", "user-1")).toEqual([])
	const definition = videoTools[0].definition
	if (definition.type !== "function") throw new Error("Missing video tool")
	expect(Object.keys(definition.function.parameters!.properties!)).toEqual(
		expect.arrayContaining([
			"prompt",
			"entities",
			"start_frame",
			"end_frame",
			"reference_images",
			"reference_videos",
			"reference_audios",
			"start_frame_options",
		]),
	)
})

import { expect, it } from "vitest"
import { testTool, testToolContext } from "./native-tool-test-support"
import { getBuiltinToolDefinitions } from "./registry"
import { settingsMutation } from "../core/settings-engine"
import { executionResources } from "./execution-policy"
import { ensureUserFolderCopy, writeFolderPlaybookFile } from "../playbooks/folder-files"
import { nativeRuntime } from "../../../server/native-playbook-test-support"
import { getToolJobStore } from "./jobs/runtime-store"
it("forwards one public video tool to its editable playbook without reserving a GPU", async () => {
	expect(
		getBuiltinToolDefinitions().filter(
			(tool) => tool.type === "function" && tool.function.name === "generate_video",
		),
	).toHaveLength(1)
	const args = { prompt: "A boat", include_audio: false, start_frame_options: { style: "retroanime" } }
	const ctx = testToolContext({ parentJobId: "stable-job" })
	ctx.invocation!.owner.parentJobId = "stable-job"
	await settingsMutation("save-device", {
		value: {
			defaultModel: "controlled-no-model",
			llmBaseUrl: "http://127.0.0.1:1/v1",
			mcpServers: [],
			memoryContext: { enabled: false },
		},
	})
	ensureUserFolderCopy("generate-clara-video")
	writeFolderPlaybookFile(
		"generate-clara-video",
		"playbook.js",
		'await finish({ok:true,text:"Saved",attachments:[{assetId:"video"}]});',
	)
	expect(await testTool("generate_video").execute(args, ctx)).toMatchObject({
		ok: true,
		attachments: [{ assetId: "video" }],
	})
	const jobs = getToolJobStore()
		.list()
		.filter((job) => job.callId === ctx.invocation!.callId)
	expect(jobs).toHaveLength(1)
	expect(jobs[0].owner.parentJobId).toBe("stable-job")
	expect(nativeRuntime.getPlaybookRun(jobs[0].id)).toMatchObject({
		playbookId: "generate-clara-video",
		inputs: args,
		status: "succeeded",
	})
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

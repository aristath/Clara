import { beforeEach, afterEach, expect, it } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getAsset, getAssetLocalPath, saveAssetBuffer } from "../chat/assets"
import { testTool as tool, testToolContext, settleTestTools } from "./native-tool-test-support"
import type { ToolResult } from "./types"
import { settingsMutation } from "../core/settings-engine"

import { ensureUserFolderCopy, writeFolderPlaybookFile } from "../playbooks/folder-files"
import { nativeRuntime } from "../../../server/native-playbook-test-support"
import { getToolJobStore } from "./jobs/runtime-store"

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
	"base64",
)
let directory: string
beforeEach(async () => {
	await settingsMutation("save-device", {
		value: {
			defaultModel: "controlled-no-model",
			llmBaseUrl: "http://127.0.0.1:1/v1",
			mcpServers: [],
			memoryContext: { enabled: false },
		},
	})
	directory = mkdtempSync(join(tmpdir(), "clara-native-images-"))
	ensureUserFolderCopy("generate-clara-image")
	writeFolderPlaybookFile(
		"generate-clara-image",
		"playbook.js",
		'await finish({ok:true,text:"Saved",attachments:[{assetId:"saved"}]});',
	)
})
afterEach(async () => {
	try {
		await settleTestTools()
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})

it.each(["generate_image", "edit_image"])(
	"delegates %s to the editable playbook without changing caller inputs",
	async (name) => {
		const args =
			name === "generate_image" ? { prompt: "Scene" } : { instruction: "Blue shirt", input_path: "owned-image" }
		const before = structuredClone(args)
		const ctx = testToolContext({ parentJobId: "accepted-job", signal: new AbortController().signal })
		ctx.invocation!.owner.parentJobId = "accepted-job"
		expect(await tool(name).execute(args, ctx)).toMatchObject({ ok: true, attachments: [{ assetId: "saved" }] })
		const jobs = getToolJobStore()
			.list()
			.filter((job) => job.callId === ctx.invocation!.callId)
		expect(jobs).toHaveLength(1)
		expect(jobs[0].owner.parentJobId).toBe("accepted-job")
		expect(nativeRuntime.getPlaybookRun(jobs[0].id)).toMatchObject({
			playbookId: "generate-clara-image",
			inputs: { ...args, operation: name === "edit_image" ? "edit" : "generate" },
			status: "succeeded",
		})
		expect(args).toEqual(before)
	},
)

it("loads image pixels without generation", async () => {
	const before = nativeRuntime.listWorkItems()
	const path = join(directory, "picture.png")
	writeFileSync(path, png)
	const result = (await tool("view_image").execute({ path })) as ToolResult
	expect(result).toMatchObject({ ok: true, attachments: [{ alt: "picture.png" }] })
	expect(getAsset(result.attachments![0].assetId)).toMatchObject({ filename: "picture.png", mimeType: "image/png" })
	expect(nativeRuntime.listWorkItems()).toEqual(before)
})

it("attaches an owned image without generation", async () => {
	const before = nativeRuntime.listWorkItems()
	const asset = await saveAssetBuffer(png, {
		id: "seen",
		filename: "picture.png",
		mimeType: "image/png",
		source: "tool",
	})
	expect(await tool("view_image").execute({ asset_id: asset.id })).toMatchObject({
		ok: true,
		attachments: [{ assetId: "seen" }],
	})
	expect(nativeRuntime.listWorkItems()).toEqual(before)
})

it("attaches a local image without generation", async () => {
	const before = nativeRuntime.listWorkItems()
	const asset = await saveAssetBuffer(png, {
		id: "attached",
		filename: "picture.png",
		mimeType: "image/png",
		source: "tool",
	})
	expect(await tool("attach_image").execute({ path: getAssetLocalPath(asset.id), alt: "Picture" })).toMatchObject({
		ok: true,
		attachments: [{ assetId: "attached", alt: "Picture" }],
	})
	expect(nativeRuntime.listWorkItems()).toEqual(before)
})

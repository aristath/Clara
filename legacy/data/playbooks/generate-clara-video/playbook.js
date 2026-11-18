/* global playbook, run, runPlaybook, videoSource, renderVideo, finish */
const { mkdirSync, rmSync } = require("node:fs")
const { join } = require("node:path")

if (!process.env.prompt?.trim()) throw new Error("Video generation requires a nonempty inputs.prompt")
if (!playbook.runId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(playbook.runId))
	throw new Error("Video generation requires a durable playbook run ID")
const runDir = join(playbook.cwd, playbook.runId)
mkdirSync(runDir, { recursive: true })
const request = JSON.parse(await run("native:video", { cwd: runDir, env: { OPERATION: "prepare" } }))
let startFrame = request.args.start_frame
if (request.model === "wan-remix" && !startFrame) {
	const receipt = JSON.parse(
		await runPlaybook("generate-clara-image", {
			...request.start_frame_options,
			prompt: request.start_frame_prompt,
		}),
	)
	const image = receipt.result
	if (!image?.ok || image.attachments?.length !== 1)
		throw new Error(image?.text ?? "Starting-frame generation returned no saved image; do not generate a duplicate")
	startFrame = image.attachments[0].assetId
}
const source = startFrame ? await videoSource(startFrame) : null
const args = JSON.parse(
	await run("native:video", {
		cwd: runDir,
		env: {
			OPERATION: "compose",
			REQUEST: JSON.stringify(request),
			VIDEO_SOURCE: JSON.stringify(source),
			...(startFrame ? { START_FRAME: startFrame } : {}),
		},
	}),
)
const generated = await renderVideo(args)
if (generated.ok && (generated.attachments?.length !== 1 || typeof generated.data?.asset_id !== "string"))
	throw new Error("Video generation returned no saved video attachment; do not submit a duplicate")
await finish(generated)
if (generated.ok) rmSync(runDir, { recursive: true, force: true })

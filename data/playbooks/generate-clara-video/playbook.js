/* global playbook, run, runPlaybook, toolResult, finish */
const { mkdirSync, rmSync } = require("node:fs")
const { join } = require("node:path")

if (!process.env.prompt?.trim()) throw new Error("Video generation requires a nonempty inputs.prompt")
if (!playbook.runId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(playbook.runId))
	throw new Error("Video generation requires a durable playbook run ID")
const runDir = join(playbook.cwd, playbook.runId)
mkdirSync(runDir, { recursive: true })
const request = JSON.parse(await run("files.mjs", { cwd: runDir, env: { OPERATION: "prepare" } }))
const identities = []
for (const subject of request.entities) {
	const identity = JSON.parse(await runPlaybook("visual-identity", { subject }))
	if (
		typeof identity.subject !== "string" ||
		typeof identity.description !== "string" ||
		!identity.description.trim()
	)
		throw new Error(`No text identity returned for ${subject}`)
	identities.push(identity)
}
let startFrame = request.args.start_frame
if (request.model === "wan-remix" && !startFrame) {
	const receipt = JSON.parse(
		await runPlaybook("generate-clara-image", {
			...request.start_frame_options,
			...(request.args.nsfw === undefined ? {} : { nsfw: request.args.nsfw }),
			prompt: request.start_frame_prompt,
			entities: JSON.stringify(request.entities),
		}),
	)
	const image = receipt.result
	if (!image?.ok || image.attachments?.length !== 1)
		throw new Error(image?.text ?? "Starting-frame generation returned no saved image; do not generate a duplicate")
	startFrame = image.attachments[0].assetId
}
const args = JSON.parse(
	await run("files.mjs", {
		cwd: runDir,
		env: {
			OPERATION: "compose",
			REQUEST: JSON.stringify(request),
			IDENTITIES: JSON.stringify(identities),
			...(startFrame ? { START_FRAME: startFrame } : {}),
		},
	}),
)
const generated = await toolResult("generate_video", args, { durable: true })
if (!generated.ok) throw new Error(generated.text)
if (generated.attachments?.length !== 1 || typeof generated.data?.asset_id !== "string")
	throw new Error("Video generation returned no saved video attachment; do not submit a duplicate")
await finish(generated)
rmSync(runDir, { recursive: true, force: true })

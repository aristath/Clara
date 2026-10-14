/* global playbook, run, runPlaybook, toolResult, finish */
const { mkdirSync, rmSync } = require("node:fs")
const { join } = require("node:path")

if (!process.env.prompt?.trim()) throw new Error("Generate Clara image requires a nonempty inputs.prompt")
if (!playbook.runId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(playbook.runId))
	throw new Error("Generate Clara image requires a durable playbook run ID")
const runDir = join(playbook.cwd, playbook.runId)
mkdirSync(runDir, { recursive: true })
const request = JSON.parse(
	await run("files.mjs", {
		cwd: runDir,
		env: { OPERATION: "prepare", SCENE: process.env.prompt, STYLE: process.env.style ?? "" },
	}),
)
const images = JSON.parse(
	await runPlaybook("identity-seeds", { prompt: request.prompt, person: "Clara", purpose: "character" }),
)
if (!Array.isArray(images) || images.length !== 3)
	throw new Error("Image generation requires exactly three Clara identity reference images")
const settingImages = JSON.parse(
	await runPlaybook("identity-seeds", { prompt: request.prompt, person: "house", purpose: "home-setting" }),
)
if (!Array.isArray(settingImages) || settingImages.length > 1)
	throw new Error("Image generation accepts at most one home setting reference image")
const references = [...images, ...settingImages]
if (
	references.some((image) => typeof image?.id !== "string" || !image.id) ||
	new Set(references.map((image) => image.id)).size !== references.length
)
	throw new Error("Image references must contain distinct image IDs")
const paths = []
for (const image of references) {
	const media = await toolResult("media_get", { id: image.id, fields: ["id", "path"] })
	if (!media.ok || media.data?.id !== image.id || typeof media.data.path !== "string" || !media.data.path)
		throw new Error(`Identity reference ${image.id} is not available`)
	paths.push(media.data.path)
}
const args = JSON.parse(
	await run("files.mjs", {
		cwd: runDir,
		env: {
			OPERATION: "compose",
			REQUEST: JSON.stringify(request),
			REFERENCE_PATHS: JSON.stringify(paths),
			RUN_ID: playbook.runId,
		},
	}),
)
const generated = await toolResult("generate_image", args, { durable: true })
if (!generated.ok) throw new Error(generated.text)
if (generated.attachments?.length !== 1)
	throw new Error("Image generation returned no saved image attachment; do not submit a duplicate")
await finish(generated)
rmSync(runDir, { recursive: true, force: true })

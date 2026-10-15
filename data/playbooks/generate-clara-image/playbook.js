/* global playbook, run, runPlaybook, toolResult, finish */
const { mkdirSync, rmSync } = require("node:fs")
const { join } = require("node:path")

if (!process.env.prompt?.trim()) throw new Error("Image generation requires a nonempty inputs.prompt")
if (!playbook.runId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(playbook.runId))
	throw new Error("Image generation requires a durable playbook run ID")
const runDir = join(playbook.cwd, playbook.runId)
mkdirSync(runDir, { recursive: true })
const request = JSON.parse(
	await run("files.mjs", {
		cwd: runDir,
		env: { OPERATION: "prepare", SCENE: process.env.prompt, STYLE: process.env.style ?? "" },
	}),
)
const referencePlan = JSON.parse(
	await runPlaybook("generation-references", {
		prompt: request.prompt,
		style: request.style,
		medium: "image",
		...(request.count === undefined ? {} : { count: request.count }),
		...(request.entities === undefined ? {} : { entities: request.entities }),
	}),
)
const references = referencePlan.reference_ids.map((id) => ({ id }))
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
			REFERENCE_PLAN: JSON.stringify(referencePlan),
		},
	}),
)
const generated = await toolResult("generate_image", args, { durable: true })
if (!generated.ok) throw new Error(generated.text)
if (generated.attachments?.length !== 1)
	throw new Error("Image generation returned no saved image attachment; do not submit a duplicate")
await finish(generated)
rmSync(runDir, { recursive: true, force: true })

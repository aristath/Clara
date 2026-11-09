/* global playbook, run, imageSource, renderImage, finish */
const { mkdirSync, rmSync } = require("node:fs")
const { join } = require("node:path")

if (!playbook.runId) throw new Error("Image generation requires a durable playbook run ID")
const runDir = join(playbook.cwd, playbook.runId)
mkdirSync(runDir, { recursive: true })
const request = JSON.parse(await run("native:image", { cwd: runDir, env: { OPERATION: "prepare" } }))
const source = request.operation === "edit" ? await imageSource(request.args.input_path) : null
const args = JSON.parse(
	await run("native:image", {
		cwd: runDir,
		env: {
			OPERATION: "compose",
			REQUEST: JSON.stringify(request),
			IMAGE_SOURCE: JSON.stringify(source),
			RUN_ID: playbook.runId,
		},
	}),
)
const result = await renderImage(args)
await finish(result)
if (result.ok) rmSync(runDir, { recursive: true, force: true })

/* global playbook, run, runPlaybook, imageSource, renderImage, finish */
const { mkdirSync, rmSync } = require("node:fs")
const { join } = require("node:path")

if (!playbook.runId) throw new Error("Image generation requires a durable playbook run ID")
const runDir = join(playbook.cwd, playbook.runId)
mkdirSync(runDir, { recursive: true })
if (process.env.operation === "catalog") {
	const text = await run("catalog.mjs", { cwd: runDir })
	await finish({ ok: true, text })
	rmSync(runDir, { recursive: true, force: true })
} else {
	const request = JSON.parse(await run("files.mjs", { cwd: runDir, env: { OPERATION: "prepare" } }))
	const identities = request.identities ?? []
	for (const subject of request.entities)
		identities.push(JSON.parse(await runPlaybook("visual-identity", { subject })))
	const source = request.operation === "edit" ? await imageSource(request.args.input_path) : null
	const args = JSON.parse(
		await run("files.mjs", {
			cwd: runDir,
			env: {
				OPERATION: "compose",
				REQUEST: JSON.stringify(request),
				IDENTITIES: JSON.stringify(identities),
				IMAGE_SOURCE: JSON.stringify(source),
				RUN_ID: playbook.runId,
			},
		}),
	)
	const result = await renderImage(args)
	await finish(result)
	if (result.ok) rmSync(runDir, { recursive: true, force: true })
}

/* global playbook, run, runPlaybook, toolResult, finish */
const { mkdirSync, rmSync } = require("node:fs")
const { join } = require("node:path")

if (!process.env.prompt?.trim()) throw new Error("Video generation requires a nonempty inputs.prompt")
if (!playbook.runId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(playbook.runId))
	throw new Error("Video generation requires a durable playbook run ID")
const runDir = join(playbook.cwd, playbook.runId)
mkdirSync(runDir, { recursive: true })
const request = JSON.parse(await run("files.mjs", { cwd: runDir, env: { OPERATION: "prepare" } }))
const referencePlan = JSON.parse(
	await runPlaybook("generation-references", {
		prompt: request.prompt,
		style: request.style,
		medium: "video",
		...(request.count === undefined ? {} : { count: request.count }),
		...(request.entities === undefined ? {} : { entities: request.entities }),
	}),
)
const args = JSON.parse(
	await run("files.mjs", {
		cwd: runDir,
		env: {
			OPERATION: "compose",
			REQUEST: JSON.stringify(request),
			REFERENCE_PLAN: JSON.stringify(referencePlan),
		},
	}),
)
const generated = await toolResult("generate_video", args, { durable: true })
if (!generated.ok) throw new Error(generated.text)
if (generated.attachments?.length !== 1 || typeof generated.data?.asset_id !== "string")
	throw new Error("Video generation returned no saved video attachment; do not submit a duplicate")
await finish({ ...generated, attachments: [{ ...generated.attachments[0], alt: referencePlan.alt }] })
rmSync(runDir, { recursive: true, force: true })

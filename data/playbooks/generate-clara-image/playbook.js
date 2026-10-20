/* global playbook, run, runPlaybook, toolResult, finish */
const { mkdirSync, rmSync } = require("node:fs")
const { join } = require("node:path")

if (!process.env.prompt?.trim()) throw new Error("Image generation requires a nonempty inputs.prompt")
if (!playbook.runId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(playbook.runId))
	throw new Error("Image generation requires a durable playbook run ID")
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
const args = JSON.parse(
	await run("files.mjs", {
		cwd: runDir,
		env: {
			OPERATION: "compose",
			REQUEST: JSON.stringify(request),
			IDENTITIES: JSON.stringify(identities),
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

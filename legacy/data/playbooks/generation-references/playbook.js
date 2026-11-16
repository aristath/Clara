/* global playbook, run, runPlaybook, toolResult */
const { mkdirSync, rmSync, writeFileSync } = require("node:fs")
const { join } = require("node:path")

if (!process.env.prompt?.trim()) throw new Error("Reference planning requires a nonempty inputs.prompt")
if (!playbook.runId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(playbook.runId))
	throw new Error("Reference planning requires a durable playbook run ID")
const runDir = join(playbook.cwd, playbook.runId)
mkdirSync(runDir, { recursive: true })
const request = JSON.parse(await run("native:references", { cwd: runDir, env: { OPERATION: "prepare" } }))
const counts = []
for (const entity of request.entities) {
	const result = await toolResult("media_list", {
		tags: ["identity-seed"],
		people: [entity.person],
		kind: "image",
		fields: ["id"],
		limit: 1,
	})
	if (!result.ok || !Number.isSafeInteger(result.data?.total))
		throw new Error(`Unable to count references for ${entity.name}`)
	counts.push(result.data.total)
}
const settingImages = JSON.parse(
	await runPlaybook("identity-seeds", { prompt: request.prompt, person: "house", purpose: "home-setting" }),
)
const allocation = JSON.parse(
	await run("native:references", {
		cwd: runDir,
		env: {
			OPERATION: "allocate",
			REQUEST: JSON.stringify(request),
			COUNTS: JSON.stringify(counts),
			SETTING_REFERENCES: JSON.stringify(settingImages),
		},
	}),
)
const selected = []
for (const entity of allocation.entities) {
	const images = JSON.parse(
		await runPlaybook("identity-seeds", {
			prompt: request.prompt,
			person: entity.person,
			purpose: "character",
			kind: entity.kind,
			count: entity.count,
		}),
	)
	selected.push({ ...entity, images })
}
writeFileSync(join(runDir, "selected-entities.json"), JSON.stringify(selected))
await run("native:references", {
	cwd: runDir,
	env: {
		OPERATION: "compose",
		REQUEST: JSON.stringify(request),
		SUBJECT_REFERENCES: JSON.stringify(selected),
		SETTING_REFERENCES: JSON.stringify(settingImages),
	},
})
rmSync(runDir, { recursive: true, force: true })

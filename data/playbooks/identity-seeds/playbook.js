/* global playbook, tool, prompt, run */
const { mkdirSync, rmSync } = require("node:fs")
const { join } = require("node:path")

const scene = process.env.prompt?.trim()
if (!scene) throw new Error("Identity images requires a nonempty inputs.prompt")
if (!playbook.runId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(playbook.runId))
	throw new Error("Identity images requires a durable playbook run ID")

const runDir = join(playbook.cwd, playbook.runId)
mkdirSync(runDir, { recursive: true })

const discovered = await tool("get_available_assets_tags", { existing_tag: "identity-seed" })
const availableTags = JSON.parse(
	await run("files.mjs", { cwd: runDir, env: { OPERATION: "save-tags", TOOL_RESULT: discovered } }),
)

await prompt("select-tags.md", {
	context: {
		available_tags_json: availableTags,
		selected_tags_path_json: JSON.stringify(join(runDir, "selected-tags.json")),
		scene_json: JSON.stringify(scene),
	},
})

const selectedTags = JSON.parse(await run("files.mjs", { cwd: runDir, env: { OPERATION: "validate-selection" } }))
const candidates = await tool("media_list", {
	tags: ["identity-seed"],
	keywords: selectedTags,
	kind: "image",
	fields: ["id", "filename", "description", "tags", "url", "matched_keywords", "match_count"],
	limit: 3,
})

// This last helper emits the final JSON, which the runtime checkpoints before
// returning here. Every earlier file read is also checkpointed, so a resumed
// run can replay its result even after this invocation's workspace is gone.
await run("files.mjs", { cwd: runDir, env: { OPERATION: "save-result", TOOL_RESULT: candidates } })
rmSync(runDir, { recursive: true, force: true })

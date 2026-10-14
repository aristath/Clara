/* global playbook, toolResult, prompt, run */
const { mkdirSync, rmSync, writeFileSync } = require("node:fs")
const { join } = require("node:path")

const scene = process.env.prompt
if (!scene?.trim()) throw new Error("Identity images requires a nonempty inputs.prompt")
const purpose = process.env.purpose?.trim() || "character"
if (!["character", "home-setting"].includes(purpose)) throw new Error(`Unknown reference purpose: ${purpose}`)
const person = process.env.person?.trim() || (purpose === "character" ? "Clara" : "house")
const selectionEnv = { PURPOSE: purpose, PERSON: person }
const count = Number(process.env.count?.trim() || 3)
if (!Number.isSafeInteger(count) || count < 1 || count > 10)
	throw new Error("Reference count must be an integer from 1 to 10")
const kind = process.env.kind?.trim() || "human"
if (!["human", "dog"].includes(kind)) throw new Error(`Unknown character kind: ${kind}`)
selectionEnv.COUNT = String(count)
const personKey = (value) => value.normalize("NFKC").trim().toLowerCase().replaceAll("ς", "σ")
if (!playbook.runId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(playbook.runId))
	throw new Error("Identity images requires a durable playbook run ID")
const runDir = join(playbook.cwd, playbook.runId)
mkdirSync(runDir, { recursive: true })

const available = []
let offset = 0
for (;;) {
	const page = await toolResult("media_list", {
		tags: ["identity-seed"],
		people: [person],
		kind: "image",
		fields: ["id", "description"],
		limit: 100,
		offset,
	})
	if (!page.ok || !Array.isArray(page.data?.items)) throw new Error("Unable to list identity-seed images")
	available.push(...page.data.items)
	const next = page.data.next_offset
	if (next === null) break
	if (!Number.isSafeInteger(next) || next <= offset) throw new Error("Invalid identity-image pagination")
	offset = next
}
// Cached tool pages reconstruct this file during recovery. Large catalogs stay
// in the run folder rather than being passed through subprocess environment vars.
writeFileSync(join(runDir, "available-images.json"), JSON.stringify(available))
const candidates = JSON.parse(await run("files.mjs", { cwd: runDir, env: { ...selectionEnv, OPERATION: "prepare" } }))
const selectionFile = purpose === "character" ? "selected-image-ids.json" : "setting-selection.json"
if (purpose === "home-setting" && candidates.length === 0) {
	// A caller without house assets can still generate Clara. Never borrow another user's setting.
	writeFileSync(join(runDir, selectionFile), JSON.stringify({ use_home: false, image_ids: [] }))
} else {
	await prompt(
		purpose === "home-setting" ? "select-setting.md" : kind === "dog" ? "select-dogs.md" : "select-images.md",
		{
			context: {
				count_label: ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"][count],
				order_instructions:
					count === 3
						? "best match first, second-best next, third-best last"
						: "best match first, then remaining matches in descending usefulness",
				example_ids_json: JSON.stringify(Array.from({ length: count }, (_, index) => `image-id-${index + 1}`)),
				person_json: JSON.stringify(person),
				candidates_json: candidates,
				selected_ids_path_json: JSON.stringify(join(runDir, selectionFile)),
				scene_json: JSON.stringify(scene),
			},
		},
	)
}
const selected = JSON.parse(
	await run("files.mjs", { cwd: runDir, env: { ...selectionEnv, OPERATION: "read-selection" } }),
)
const images = []
for (const id of selected) {
	const result = await toolResult("media_get", {
		id,
		fields: ["id", "filename", "description", "tags", "people", "url", "mimeType"],
	})
	const image = result.data
	if (
		!result.ok ||
		image?.id !== id ||
		typeof image.mimeType !== "string" ||
		!image.mimeType.startsWith("image/") ||
		!Array.isArray(image.tags) ||
		!image.tags.some(
			(tag) => typeof tag === "string" && tag.normalize("NFKC").trim().toLowerCase() === "identity-seed",
		) ||
		!Array.isArray(image.people) ||
		!image.people.some((name) => typeof name === "string" && personKey(name) === personKey(person))
	)
		throw new Error(`Selected identity image ${id} is no longer available as an identity-seed image`)
	images.push({
		id: image.id,
		filename: image.filename,
		description: image.description,
		tags: image.tags,
		url: image.url,
	})
}
writeFileSync(join(runDir, "resolved-images.json"), JSON.stringify(images))
// The final helper's result is checkpointed before this run folder is removed.
await run("files.mjs", { cwd: runDir, env: { ...selectionEnv, OPERATION: "save-result" } })
rmSync(runDir, { recursive: true, force: true })

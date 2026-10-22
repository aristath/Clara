import { existsSync, readFileSync, writeFileSync } from "node:fs"

function readJson(file) {
	return JSON.parse(readFileSync(file, "utf8"))
}
function candidates() {
	const images = readJson("available-images.json")
	if (
		!Array.isArray(images) ||
		!images.every(
			(image) => image && typeof image.id === "string" && image.id && typeof image.description === "string",
		) ||
		new Set(images.map((image) => image.id)).size !== images.length
	)
		throw new Error("Invalid identity-image catalog")
	return images
}
function selection() {
	const home = process.env.PURPOSE === "home-setting"
	const count = Number(process.env.COUNT)
	let selected
	if (home) {
		const decision = readJson("setting-selection.json")
		if (
			!decision ||
			typeof decision.use_home !== "boolean" ||
			!Array.isArray(decision.image_ids) ||
			decision.image_ids.length !== (decision.use_home ? 1 : 0)
		)
			throw new Error(
				"Home selection requires use_home boolean and exactly one image ID when true, none when false",
			)
		selected = decision.image_ids
	} else selected = readJson("selected-image-ids.json")
	if (
		!Array.isArray(selected) ||
		(!home && selected.length !== count) ||
		!selected.every((id) => typeof id === "string" && id.trim())
	)
		throw new Error(
			home
				? "Selected home image ID must be a nonempty string"
				: `Selected image IDs must be a JSON array of exactly ${count === 3 ? "three" : count} nonempty strings`,
		)
	if (new Set(selected).size !== selected.length) throw new Error("Selected image IDs must not contain duplicates")
	const available = new Set(candidates().map((image) => image.id))
	if (!selected.every((id) => available.has(id)))
		throw new Error("Selected image IDs must come from available-images.json")
	return selected
}
// The subconscious model returns ordinary text. Accept labels in prose, CSV or JSON; the
// orchestrator owns persistence and existing candidate/count validation.
function saveSelectionResponse() {
	if (!existsSync("selection-response.txt")) return
	const raw = readFileSync("selection-response.txt", "utf8")
	const images = candidates()
	const resolve = (value) => {
		const match = typeof value === "string" && /^REF[\s:_-]*(\d+)$/i.exec(value.trim())
		return match ? images[Number(match[1]) - 1]?.id || value : value
	}
	let parsed
	try {
		parsed = JSON.parse(raw.replace(/^\s*```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/, ""))
	} catch {
		// Plain text is the normal contract; JSON is just another accepted format.
	}
	const home = process.env.PURPOSE === "home-setting"
	let decision
	if (Array.isArray(parsed)) {
		decision = parsed.map(resolve)
		if (home) decision = { use_home: true, image_ids: decision }
	} else if (home && parsed && typeof parsed === "object") {
		decision = {
			...parsed,
			image_ids: Array.isArray(parsed.image_ids) ? parsed.image_ids.map(resolve) : parsed.image_ids,
		}
	} else {
		const labels = [...raw.matchAll(/\bREF[\s:_-]*(\d+)\b/gi)].map((match) => resolve(match[0]))
		const none = /\bNONE\b/i.test(raw)
		if (home && none && labels.length) throw new Error("Conflicting environment reference selection")
		decision = home ? { use_home: !none, image_ids: labels } : labels
	}
	writeFileSync(home ? "setting-selection.json" : "selected-image-ids.json", JSON.stringify(decision))
}

function selectionPrompt(images) {
	const home = process.env.PURPOSE === "home-setting"
	const count = Number(process.env.COUNT)
	const file = home ? "select-setting.md" : process.env.KIND === "dog" ? "select-dogs.md" : "select-images.md"
	const content = readFileSync(new URL(file, import.meta.url), "utf8")
	const context = {
		count_label: ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"][count],
		order_instructions: "best match first, then remaining matches in descending usefulness",
		example_labels: Array.from({ length: count }, (_, index) => `REF${index + 1}`).join(", "),
		person_json: JSON.stringify(process.env.PERSON),
		candidates_json: JSON.stringify(
			images.map(({ description }, index) => ({ reference: `REF${index + 1}`, description })),
		),
		scene_json: JSON.stringify(process.env.prompt),
	}
	return content.replace(/\{\{([a-z_]+)\}\}/g, (placeholder, key) => context[key] ?? placeholder)
}

switch (process.env.OPERATION) {
	case "prepare": {
		const images = candidates()
		if (!images.length && process.env.PURPOSE !== "home-setting")
			throw new Error(`No identity-seed images are available for person ${process.env.PERSON}`)
		if (process.env.PURPOSE !== "home-setting" && images.length < Number(process.env.COUNT))
			throw new Error(
				`Not enough distinct references for ${process.env.PERSON}: requested ${process.env.COUNT}, available ${images.length}`,
			)
		console.log(JSON.stringify({ candidates: images, prompt: selectionPrompt(images) }))
		break
	}
	case "read-selection":
		saveSelectionResponse()
		console.log(JSON.stringify(selection()))
		break
	case "save-result": {
		const ids = selection()
		const images = readJson("resolved-images.json")
		if (
			!Array.isArray(images) ||
			images.length !== ids.length ||
			images.some((image, index) => image?.id !== ids[index])
		)
			throw new Error("Resolved identity images do not match the selected IDs")
		writeFileSync("result.json", JSON.stringify(images))
		console.log(JSON.stringify(images))
		break
	}
	default:
		throw new Error("Unknown identity-image file operation")
}

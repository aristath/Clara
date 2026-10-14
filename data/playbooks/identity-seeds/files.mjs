import { readFileSync, writeFileSync } from "node:fs"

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
switch (process.env.OPERATION) {
	case "prepare": {
		const images = candidates()
		if (!images.length && process.env.PURPOSE !== "home-setting")
			throw new Error(`No identity-seed images are available for person ${process.env.PERSON}`)
		if (process.env.PURPOSE !== "home-setting" && images.length < Number(process.env.COUNT))
			throw new Error(
				`Not enough distinct references for ${process.env.PERSON}: requested ${process.env.COUNT}, available ${images.length}`,
			)
		console.log(JSON.stringify(images.map(({ id, description }) => ({ id, description }))))
		break
	}
	case "read-selection":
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

import { readFileSync, writeFileSync } from "node:fs"

/** Read the compact data object emitted by these built-in Clara tools. */
function toolData(text, key) {
	for (const line of text.split("\n")) {
		if (!line.startsWith("{")) continue
		try {
			const value = JSON.parse(line)
			if (value && Array.isArray(value[key])) return value
		} catch {
			// Skip explanatory text; only accept the expected structured payload.
		}
	}
	throw new Error(`Missing ${key} array in media tool result`)
}

function emit(value) {
	console.log(JSON.stringify(value))
}

switch (process.env.OPERATION) {
	case "save-tags": {
		const tags = toolData(process.env.TOOL_RESULT || "", "tags").tags
		if (!tags.every((tag) => typeof tag === "string" && tag.trim())) throw new Error("Invalid available tags")
		writeFileSync("available-tags.json", JSON.stringify(tags))
		if (!tags.some((tag) => tag !== "identity-seed"))
			throw new Error("No selectable identity-seed tags are available")
		emit(tags)
		break
	}
	case "validate-selection": {
		const available = JSON.parse(readFileSync("available-tags.json", "utf8"))
		const selected = JSON.parse(readFileSync("selected-tags.json", "utf8"))
		if (!Array.isArray(selected) || !selected.length) throw new Error("Selected tags must be a nonempty JSON array")
		if (!selected.every((tag) => typeof tag === "string" && tag !== "identity-seed" && available.includes(tag)))
			throw new Error("Selected tags must come from available-tags.json and exclude identity-seed")
		emit([...new Set(selected)])
		break
	}
	case "save-result": {
		const items = toolData(process.env.TOOL_RESULT || "", "items").items.slice(0, 3)
		if (!items.every((item) => item && typeof item.id === "string" && item.id))
			throw new Error("An identity-image result is missing its asset ID")
		writeFileSync("result.json", JSON.stringify(items))
		emit(items)
		break
	}
	default:
		throw new Error("Unknown identity-image file operation")
}

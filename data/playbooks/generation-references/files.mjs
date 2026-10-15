import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const key = (value) => value.normalize("NFKC").trim().toLowerCase().replaceAll("ς", "σ")
const json = (path) => JSON.parse(readFileSync(path, "utf8"))
function entityRegistry() {
	const core = json(join(process.env.CLARA_APP_ROOT, "data/reference-entities.json"))
	const localPath = join(process.env.CLARA_DATA_DIR, "users", process.env.CLARA_USER_ID, "reference-entities.json")
	const local = existsSync(localPath) ? json(localPath) : { version: 1, entities: [] }
	for (const registry of [core, local])
		if (registry.version !== 1 || !Array.isArray(registry.entities))
			throw new Error("Invalid reference entity registry")
	const entries = new Map()
	for (const raw of [...core.entities, ...local.entities]) {
		if (!raw || typeof raw.id !== "string" || !/^[a-z][a-z0-9-]*$/.test(raw.id))
			throw new Error("Invalid reference entity ID")
		entries.set(raw.id, {
			minimumReferences: 1,
			preferredReferences: 3,
			aliases: [],
			...entries.get(raw.id),
			...raw,
		})
	}
	const names = new Map()
	for (const entity of entries.values()) {
		if (
			!["human", "dog"].includes(entity.kind) ||
			![entity.name, entity.person].every((name) => typeof name === "string" && name.trim()) ||
			!Array.isArray(entity.aliases) ||
			!entity.aliases.every((name) => typeof name === "string" && name.trim()) ||
			(entity.instructions !== undefined && typeof entity.instructions !== "string") ||
			!Number.isSafeInteger(entity.minimumReferences) ||
			entity.minimumReferences < 1 ||
			!Number.isSafeInteger(entity.preferredReferences) ||
			entity.preferredReferences < entity.minimumReferences ||
			entity.preferredReferences > 10
		)
			throw new Error(`Invalid reference metadata for ${entity.id}`)
		for (const name of [entity.id, entity.name, entity.person, ...entity.aliases]) {
			const normalized = key(name)
			if (names.has(normalized) && names.get(normalized).id !== entity.id)
				throw new Error(`Ambiguous reference entity alias: ${name}`)
			names.set(normalized, entity)
		}
	}
	return names
}
function resolveEntities(raw) {
	const requested = raw === undefined ? ["Clara"] : JSON.parse(raw)
	if (!Array.isArray(requested) || !requested.every((name) => typeof name === "string" && name.trim()))
		throw new Error("entities must be an array of nonempty entity names")
	const registry = entityRegistry(),
		resolved = new Map()
	for (const name of requested) {
		const entity = registry.get(key(name))
		if (!entity)
			throw new Error(
				`Unknown reference entity: ${name}. Configure its person label and human/dog kind in reference-entities.json.`,
			)
		if (!resolved.has(entity.id)) resolved.set(entity.id, { ...entity, requestedNames: [] })
		resolved.get(entity.id).requestedNames.push(name)
	}
	return [...resolved.values()]
}
function validImages(images, count, label) {
	if (
		!Array.isArray(images) ||
		(count !== undefined ? images.length !== count : images.length > 1) ||
		images.some((image) => typeof image?.id !== "string" || !image.id.trim()) ||
		new Set(images.map((image) => image.id)).size !== images.length
	)
		throw new Error(`Invalid ${label} reference images`)
}
function output(file, value) {
	writeFileSync(file, JSON.stringify(value))
	process.stdout.write(JSON.stringify(value))
}
switch (process.env.OPERATION) {
	case "prepare": {
		const prompt = process.env.prompt
		if (!prompt?.trim()) throw new Error("Reference planning requires a nonempty inputs.prompt")
		const medium = process.env.medium
		if (!["image", "video"].includes(medium)) throw new Error("Reference medium must be image or video")
		const style = process.env.style?.trim() || "clara-anime"
		if (!/^[a-z][a-z0-9-]*$/.test(style)) throw new Error(`Unknown image style preset: ${style}`)
		let preset
		try {
			preset = json(join(process.env.CLARA_APP_ROOT, "data/image-styles", `${style}.json`))
		} catch (error) {
			if (error.code === "ENOENT") throw new Error(`Unknown image style preset: ${style}`, { cause: error })
			throw error
		}
		if (preset.id !== style || typeof preset.instructions !== "string" || !preset.instructions.trim())
			throw new Error("Invalid image style preset")
		const count = Number(process.env.count?.trim() || 2)
		if (!Number.isSafeInteger(count) || count < 1 || count > 10)
			throw new Error("Reference count must be an integer from 1 to 10")
		output("request.json", {
			prompt,
			medium,
			style,
			instructions: preset.instructions,
			entities: resolveEntities(process.env.entities).map((entity) => ({
				...entity,
				minimumReferences: count,
				preferredReferences: count,
			})),
			capacity: medium === "image" ? 10 : 9,
		})
		break
	}
	case "allocate": {
		const request = JSON.parse(process.env.REQUEST),
			counts = JSON.parse(process.env.COUNTS),
			setting = JSON.parse(process.env.SETTING_REFERENCES)
		validImages(setting, undefined, "home setting")
		if (
			!Array.isArray(counts) ||
			counts.length !== request.entities.length ||
			!counts.every((count) => Number.isSafeInteger(count) && count >= 0)
		)
			throw new Error("Invalid entity catalog counts")
		const entities = request.entities.map((entity, index) => {
			if (counts[index] < entity.minimumReferences)
				throw new Error(
					`Missing required references for ${entity.name}: need ${entity.minimumReferences}, available ${counts[index]}`,
				)
			return {
				...entity,
				count: entity.minimumReferences,
				desired: Math.min(entity.preferredReferences, counts[index]),
			}
		})
		let remaining = request.capacity - setting.length - entities.reduce((total, entity) => total + entity.count, 0)
		if (remaining < 0)
			throw new Error(
				`Reference capacity exceeded: ${request.medium} allows ${request.capacity} images; all requested entities and the selected home setting cannot fit. No entity was dropped.`,
			)
		for (;;) {
			let added = false
			for (const entity of entities)
				if (remaining > 0 && entity.count < entity.desired) {
					entity.count++
					remaining--
					added = true
				}
			if (!added) break
		}
		output("allocation.json", { entities, setting_images: setting, capacity: request.capacity })
		break
	}
	case "compose": {
		const request = JSON.parse(process.env.REQUEST),
			subjects = JSON.parse(process.env.SUBJECT_REFERENCES),
			setting = JSON.parse(process.env.SETTING_REFERENCES)
		validImages(setting, undefined, "home setting")
		if (
			!Array.isArray(subjects) ||
			subjects.length !== request.entities.length ||
			subjects.some((entity, index) => entity.id !== request.entities[index].id)
		)
			throw new Error("Entity order differs from the frozen request")
		for (const entity of subjects) validImages(entity.images, entity.count, entity.name)
		// Shared assets tagged for multiple subjects have one input slot, with roles mapped to that same label.
		const references = [
			...new Map(
				[...subjects.flatMap((entity) => entity.images), ...setting].map((image) => [image.id, image]),
			).values(),
		]
		if (references.length > request.capacity) throw new Error("Selected references exceed generation capacity")
		const label = (id) => {
			const index = references.findIndex((image) => image.id === id) + 1
			return request.medium === "image" ? `<image${index}>` : `<Picture ${index}>`
		}
		const sections = [
			request.medium === "image" ? request.prompt : `Action and setting: ${request.prompt}`,
			`Style instructions:\n${request.instructions}`,
		]
		for (const entity of subjects) {
			const labels = entity.images.map((image) => label(image.id)).join(", ")
			const requested = [...new Set(entity.requestedNames)].map((name) => JSON.stringify(name)).join(", ")
			const identity =
				entity.kind === "human"
					? `Identity reference for ${entity.name}, the person requested as ${requested}: ${labels}. Preserve this person's recognizable face, facial proportions, hair and defining appearance from their own references.`
					: `Identity reference for ${entity.name}, the dog requested as ${requested}: ${labels}. Preserve this dog's recognizable coat, markings, muzzle, ears and body proportions from their own references.`
			sections.push(
				`${identity} ${entity.instructions || ""} Follow the requested scene, pose and expression. Do not blend this identity with other subjects or turn its references into extra subjects, panels or a collage.`,
			)
			sections.push(
				entity.kind === "human"
					? `Human anatomy for ${entity.name}: natural posture, exactly two arms, proportioned hands with five fingers each and natural grips; no extra limbs or duplicated fingers.`
					: `Dog anatomy for ${entity.name}: natural canine proportions, four legs and paws, a muzzle and canine movement; no human hands, fingers or human body substituted for the dog.`,
			)
		}
		if (setting.length)
			sections.push(
				`${label(setting[0].id)}: Environment reference for the household's home. Use the relevant room or garden, furnishings, materials and spatial arrangement. Place the requested subjects naturally in this environment, following the scene's action and camera framing. This establishes the setting, not a subject's identity; do not add people or animals from a reference or turn references into collage panels. It does not prescribe the camera composition or a mandatory opening frame.`,
			)
		if (request.medium === "video")
			sections.push(
				"Choose a medium or wider shot that establishes the requested setting and clearly shows the action. Keep relevant hands, paws and held or interacted-with objects visible when the action requires them. Animate continuously with coherent temporal motion and subtle natural secondary movement. Preserve each requested subject's identity, appropriate anatomy, illustration style, clothing or coat, and environment consistently throughout the clip. Do not use a reference as a mandatory opening frame.",
			)
		const prompt = sections.join("\n\n")
		if (request.medium === "video" && prompt.length > 16000)
			throw new Error("Combined prompt must be at most 16000 characters")
		const names = subjects.map((entity) => entity.name)
		output("result.json", {
			entities: subjects,
			setting_images: setting,
			reference_ids: references.map((image) => image.id),
			prompt,
			style: request.style,
			alt: `Generated ${request.medium}${names.length ? " of " + names.join(" and ") : ""}`,
			filename_prefix: subjects.length === 1 ? subjects[0].id : request.medium,
		})
		break
	}
	default:
		throw new Error("Unknown reference planning operation")
}

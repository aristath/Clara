/** @param {import("../../browser/index.js").MediaGenerationCatalog} catalog
 * @returns {import("../../browser/index.js").MediaGenerationModel|undefined} */
export function defaultGenerationModel(catalog, kind) {
	const candidates = catalog.models.filter((model) => model.kind === kind)
	return (
		candidates.find((model) => model.id === catalog.defaults[kind] && model.available !== false) ??
		candidates.find((model) => model.available !== false) ??
		candidates[0]
	)
}
export function generationParameters(model) {
	return Object.fromEntries(
		model.fields.flatMap((field) =>
			model.defaults[field.key] === undefined ? [] : [[field.key, model.defaults[field.key]]],
		),
	)
}
export function updateGenerationParameter(previous, field, value, modelId) {
	const next = { ...previous }
	if (field.key === "presets") {
		delete next.adapters
	} else if (field.key === "adapters") {
		delete next.presets
	}
	if (value === "") delete next[field.key]
	else next[field.key] = value
	if (field.key === "steps" && modelId === "wan-remix" && Number(next.switch_step) >= Number(value))
		next.switch_step = Math.max(1, Math.floor(Number(value) / 2))
	return next
}
export function generationReferenceError(kind, model, refs) {
	return (
		kind === "video" &&
		!!model &&
		(model.references.startFrame
			? !refs.startFrame.length
			: refs.images.length > model.references.images ||
				refs.videos.length > model.references.videos ||
				refs.audios.length > model.references.audios ||
				refs.images.length + refs.videos.length + refs.audios.length > model.references.total)
	)
}
export function generationPayload(kind, model, prompt, parameters, refs) {
	return {
		kind,
		model: model.id,
		prompt,
		parameters,
		references:
			kind === "image"
				? undefined
				: model.references.startFrame
					? { startFrame: refs.startFrame[0], endFrame: refs.endFrame[0] }
					: { images: refs.images, videos: refs.videos, audios: refs.audios },
	}
}

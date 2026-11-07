import type {
	MediaGenerationCatalog,
	MediaGenerationField,
	MediaGenerationKind,
	MediaGenerationModel,
	MediaGenerationRequest,
	MediaGenerationValue,
} from "@clara/shared"
export interface GenerationReferences {
	images: string[]
	videos: string[]
	audios: string[]
	startFrame: string[]
	endFrame: string[]
}
export function defaultGenerationModel(catalog: MediaGenerationCatalog, kind: MediaGenerationKind) {
	const candidates = catalog.models.filter((model) => model.kind === kind)
	return (
		candidates.find((model) => model.id === catalog.defaults[kind] && model.available !== false) ??
		candidates.find((model) => model.available !== false) ??
		candidates[0]
	)
}
export function generationParameters(model: MediaGenerationModel): Record<string, MediaGenerationValue> {
	return Object.fromEntries(
		model.fields.flatMap((field) =>
			model.defaults[field.key] === undefined ? [] : [[field.key, model.defaults[field.key]]],
		),
	)
}
export function updateGenerationParameter(
	previous: Record<string, MediaGenerationValue>,
	field: MediaGenerationField,
	value: MediaGenerationValue,
	modelId: string,
) {
	const next = { ...previous }
	if (field.key === "preset") {
		delete next.adapters
		delete next.strength
	} else if (field.key === "adapters") {
		delete next.preset
		delete next.strength
	}
	if (value === "") delete next[field.key]
	else next[field.key] = value
	if (field.key === "steps" && modelId === "wan-remix" && Number(next.switch_step) >= Number(value))
		next.switch_step = Math.max(1, Math.floor(Number(value) / 2))
	return next
}
export function generationReferenceError(
	kind: MediaGenerationKind,
	model: MediaGenerationModel | undefined,
	refs: GenerationReferences,
) {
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
export function generationPayload(
	kind: MediaGenerationKind,
	model: MediaGenerationModel,
	prompt: string,
	parameters: Record<string, MediaGenerationValue>,
	identities: string[],
	refs: GenerationReferences,
): Omit<MediaGenerationRequest, "requestId"> {
	return {
		kind,
		model: model.id,
		prompt,
		parameters,
		identities,
		references:
			kind === "image"
				? undefined
				: model.references.startFrame
					? { startFrame: refs.startFrame[0], endFrame: refs.endFrame[0] }
					: { images: refs.images, videos: refs.videos, audios: refs.audios },
	}
}
